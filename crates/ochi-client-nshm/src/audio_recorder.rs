//! Bounded 90-second PCM->WAV microphone recorder (`AudioRecorder`) for Ochi's
//! server speech-to-text endpoint (`/api/v1/speech/transcribe`).
//!
//! - On native targets (`#[cfg(not(target_arch = "wasm32"))]`), captures from
//!   the default `cpal` input device, downmixes to 16 kHz mono 16-bit PCM, caps
//!   capture at 90 seconds, and encodes a valid RIFF/WAVE `Uint8Array` on
//!   `stop()`.
//! - On `wasm32-unknown-unknown`, reports `backend() == "browser_media_recorder"`
//!   and `nativeCaptureAvailable() == false` so the TSX layer cleanly delegates
//!   recording to the browser's `MediaRecorder` API when server STT is chosen.

use nsh_core::prelude::*;

/// Maximum dictation capture length in seconds (matches Ochi server STT cap).
pub const MAX_RECORDING_SECONDS: u32 = 90;
/// Target mono sample rate encoded in output WAV files (Whisper / STT optimal).
#[cfg(any(not(target_arch = "wasm32"), test))]
pub const TARGET_SAMPLE_RATE: u32 = 16_000;

/// Encodes signed 16-bit mono PCM samples into a canonical RIFF/WAVE payload.
#[cfg(any(not(target_arch = "wasm32"), test))]
pub fn encode_wav_mono_i16(samples: &[i16], sample_rate: u32) -> Vec<u8> {
    let data_bytes = u32::try_from(samples.len().saturating_mul(2)).unwrap_or(u32::MAX);
    let riff_size = data_bytes.saturating_add(36);
    let byte_rate = sample_rate.saturating_mul(2);
    let mut out = Vec::with_capacity(44 + samples.len().saturating_mul(2));
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&riff_size.to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16_u32.to_le_bytes()); // PCM chunk size
    out.extend_from_slice(&1_u16.to_le_bytes()); // PCM format
    out.extend_from_slice(&1_u16.to_le_bytes()); // mono
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&byte_rate.to_le_bytes());
    out.extend_from_slice(&2_u16.to_le_bytes()); // block align
    out.extend_from_slice(&16_u16.to_le_bytes()); // bits per sample
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_bytes.to_le_bytes());
    for &sample in samples {
        out.extend_from_slice(&sample.to_le_bytes());
    }
    out
}

/// Resamples interleaved multi-channel f32 audio into 16 kHz mono `i16` samples
/// using linear interpolation, clamped to `max_samples`.
#[cfg(any(not(target_arch = "wasm32"), test))]
pub fn downmix_and_resample_f32(
    interleaved: &[f32],
    channels: usize,
    src_rate: u32,
    dst_rate: u32,
    out: &mut Vec<i16>,
    max_samples: usize,
) {
    if channels == 0 || src_rate == 0 || dst_rate == 0 || out.len() >= max_samples {
        return;
    }
    let frames = interleaved.len() / channels;
    if frames == 0 {
        return;
    }

    let mut mono = Vec::with_capacity(frames);
    #[allow(clippy::cast_precision_loss)]
    let inv_channels = 1.0_f32 / (channels as f32);
    for frame in interleaved.chunks_exact(channels) {
        let sum: f32 = frame.iter().copied().sum();
        mono.push((sum * inv_channels).clamp(-1.0, 1.0));
    }

    let ratio = f64::from(src_rate) / f64::from(dst_rate);
    #[allow(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        clippy::cast_precision_loss
    )]
    let out_frames = ((frames as f64) / ratio).floor().max(1.0) as usize;
    let remaining = max_samples.saturating_sub(out.len());
    let count = out_frames.min(remaining);

    for i in 0..count {
        #[allow(clippy::cast_precision_loss)]
        let src_pos = (i as f64) * ratio;
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        let idx = (src_pos.floor() as usize).min(frames.saturating_sub(1));
        let next_idx = (idx + 1).min(frames.saturating_sub(1));
        #[allow(clippy::cast_possible_truncation)]
        let frac = (src_pos - src_pos.floor()) as f32;
        let a = mono[idx];
        let b = mono[next_idx];
        let interpolated = a + (b - a) * frac;
        #[allow(clippy::cast_possible_truncation)]
        let pcm = (interpolated.clamp(-1.0, 1.0) * f32::from(i16::MAX)) as i16;
        out.push(pcm);
    }
}

#[cfg(not(target_arch = "wasm32"))]
mod native {
    use std::sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicBool, AtomicU32, Ordering},
    };
    use std::time::Instant;

    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use cpal::{SampleFormat, Stream};

    use super::{
        MAX_RECORDING_SECONDS, TARGET_SAMPLE_RATE, downmix_and_resample_f32, encode_wav_mono_i16,
    };

    #[cfg(target_os = "ios")]
    mod ios_audio_session {
        use std::ptr;

        use objc2::{
            msg_send,
            rc::Retained,
            runtime::{AnyClass, AnyObject},
        };
        use objc2_foundation::NSString;

        pub struct IosAudioSessionGuard {
            activated: bool,
        }

        impl std::fmt::Debug for IosAudioSessionGuard {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.debug_struct("IosAudioSessionGuard")
                    .field("activated", &self.activated)
                    .finish()
            }
        }

        unsafe fn ns_error_message(error: *mut AnyObject, fallback: &str) -> String {
            if error.is_null() {
                return fallback.to_owned();
            }
            let desc: Option<Retained<NSString>> =
                unsafe { msg_send![error, localizedDescription] };
            desc.map_or_else(|| fallback.to_owned(), |s| s.to_string())
        }

        pub fn check_microphone_permission() -> Result<(), String> {
            let Some(device_class) = AnyClass::get(c"AVCaptureDevice") else {
                return Ok(());
            };
            let media_type = NSString::from_str("soun");
            // AVAuthorizationStatus: 0 = NotDetermined, 1 = Restricted, 2 = Denied, 3 = Authorized.
            let status: isize =
                unsafe { msg_send![device_class, authorizationStatusForMediaType: &*media_type] };
            if status == 1 || status == 2 {
                return Err("Microphone permission denied".to_owned());
            }
            Ok(())
        }

        impl IosAudioSessionGuard {
            pub fn activate() -> Result<Self, String> {
                let Some(session_class) = AnyClass::get(c"AVAudioSession") else {
                    return Err("AVAudioSession unavailable".to_owned());
                };
                unsafe {
                    let session: Retained<AnyObject> = msg_send![session_class, sharedInstance];
                    let mut error: *mut AnyObject = ptr::null_mut();

                    // Prefer PlayAndRecord (DefaultToSpeaker 0x08 | AllowBluetooth 0x04 = 12) so
                    // recording does not leave AVPlayer output muted, falling back to Record.
                    let play_and_record = NSString::from_str("AVAudioSessionCategoryPlayAndRecord");
                    let default_mode = NSString::from_str("AVAudioSessionModeDefault");
                    let mut ok: bool = msg_send![
                        &session,
                        setCategory: &*play_and_record,
                        mode: &*default_mode,
                        options: 12usize,
                        error: &mut error
                    ];
                    if !ok {
                        error = ptr::null_mut();
                        let record_cat = NSString::from_str("AVAudioSessionCategoryRecord");
                        let measurement_mode = NSString::from_str("AVAudioSessionModeMeasurement");
                        ok = msg_send![
                            &session,
                            setCategory: &*record_cat,
                            mode: &*measurement_mode,
                            options: 0usize,
                            error: &mut error
                        ];
                    }
                    if !ok {
                        return Err(ns_error_message(
                            error,
                            "Failed to configure iOS audio session for recording",
                        ));
                    }

                    error = ptr::null_mut();
                    let active_ok: bool = msg_send![
                        &session,
                        setActive: true,
                        withOptions: 0usize,
                        error: &mut error
                    ];
                    if !active_ok {
                        return Err(ns_error_message(
                            error,
                            "Failed to activate iOS audio session for recording",
                        ));
                    }
                }
                Ok(Self { activated: true })
            }
        }

        impl Drop for IosAudioSessionGuard {
            fn drop(&mut self) {
                if !self.activated {
                    return;
                }
                let Some(session_class) = AnyClass::get(c"AVAudioSession") else {
                    return;
                };
                unsafe {
                    let session: Retained<AnyObject> = msg_send![session_class, sharedInstance];
                    let mut error: *mut AnyObject = ptr::null_mut();
                    // AVAudioSessionSetActiveOptionNotifyOthersOnDeactivation = 1.
                    let _: bool = msg_send![
                        &session,
                        setActive: false,
                        withOptions: 1usize,
                        error: &mut error
                    ];
                }
            }
        }
    }

    #[cfg(not(target_os = "ios"))]
    #[allow(clippy::unnecessary_wraps, reason = "mirrors the fallible iOS session")]
    mod ios_audio_session {
        #[derive(Debug)]
        pub struct IosAudioSessionGuard;

        pub fn check_microphone_permission() -> Result<(), String> {
            Ok(())
        }

        impl IosAudioSessionGuard {
            pub fn activate() -> Result<Self, String> {
                Ok(Self)
            }
        }
    }

    use ios_audio_session::IosAudioSessionGuard;

    /// The capture state is plain data, whole even if a holder panicked.
    fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
        mutex.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub struct NativeRecorder {
        stream: Option<Stream>,
        ios_session: Option<IosAudioSessionGuard>,
        samples: Arc<Mutex<Vec<i16>>>,
        level_milli: Arc<AtomicU32>,
        limit_reached: Arc<AtomicBool>,
        stream_error: Arc<Mutex<Option<String>>>,
        started_at: Option<Instant>,
        last_error: Option<String>,
        permission_denied: bool,
        max_seconds: u32,
    }

    impl std::fmt::Debug for NativeRecorder {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.debug_struct("NativeRecorder")
                .field("recording", &self.stream.is_some())
                .field("max_seconds", &self.max_seconds)
                .field("last_error", &self.last_error)
                .finish_non_exhaustive()
        }
    }

    impl Default for NativeRecorder {
        fn default() -> Self {
            Self {
                stream: None,
                ios_session: None,
                samples: Arc::new(Mutex::new(Vec::new())),
                level_milli: Arc::new(AtomicU32::new(0)),
                limit_reached: Arc::new(AtomicBool::new(false)),
                stream_error: Arc::new(Mutex::new(None)),
                started_at: None,
                last_error: None,
                permission_denied: false,
                max_seconds: MAX_RECORDING_SECONDS,
            }
        }
    }

    impl Drop for NativeRecorder {
        fn drop(&mut self) {
            self.discard();
        }
    }

    impl NativeRecorder {
        pub fn has_input_device() -> bool {
            let host = cpal::default_host();
            host.default_input_device().is_some()
        }

        pub fn start(&mut self, max_seconds: u32) -> Result<(), String> {
            self.discard();
            let capped = max_seconds.clamp(1, MAX_RECORDING_SECONDS);
            self.max_seconds = capped;
            self.last_error = None;
            self.permission_denied = false;
            *lock(&self.stream_error) = None;

            if let Err(err) = ios_audio_session::check_microphone_permission() {
                self.permission_denied = true;
                self.last_error = Some(err.clone());
                return Err(err);
            }

            let ios_session = IosAudioSessionGuard::activate()
                .inspect_err(|err| self.last_error = Some(err.clone()))?;

            let host = cpal::default_host();
            let Some(device) = host.default_input_device() else {
                let err = "No microphone input device available".to_owned();
                self.last_error = Some(err.clone());
                return Err(err);
            };
            let config = device.default_input_config().map_err(|err| {
                let msg = format!("Could not read microphone configuration: {err}");
                self.last_error = Some(msg.clone());
                msg
            })?;

            let channels = usize::from(config.channels());
            let src_rate = config.sample_rate();
            if channels == 0 || src_rate == 0 {
                let msg = "No active microphone input channels available".to_owned();
                self.last_error = Some(msg.clone());
                return Err(msg);
            }
            let max_samples =
                usize::try_from(capped.saturating_mul(TARGET_SAMPLE_RATE)).unwrap_or(1_440_000);

            {
                let mut buf = lock(&self.samples);
                buf.clear();
                buf.reserve(
                    usize::try_from(TARGET_SAMPLE_RATE.saturating_mul(4)).unwrap_or(64_000),
                );
            }
            self.limit_reached.store(false, Ordering::Relaxed);
            self.level_milli.store(0, Ordering::Relaxed);

            let samples_arc = Arc::clone(&self.samples);
            let level_arc = Arc::clone(&self.level_milli);
            let limit_arc = Arc::clone(&self.limit_reached);

            let push_f32 = move |data: &[f32]| {
                if limit_arc.load(Ordering::Relaxed) {
                    return;
                }
                let peak = data
                    .iter()
                    .fold(0.0_f32, |acc, &sample| acc.max(sample.abs()));
                #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
                let milli = (peak.clamp(0.0, 1.0) * 1000.0) as u32;
                level_arc.store(milli, Ordering::Relaxed);

                {
                    let mut guard = lock(&samples_arc);
                    downmix_and_resample_f32(
                        data,
                        channels,
                        src_rate,
                        TARGET_SAMPLE_RATE,
                        &mut guard,
                        max_samples,
                    );
                    if guard.len() >= max_samples {
                        limit_arc.store(true, Ordering::Relaxed);
                    }
                }
            };

            let stream_config: cpal::StreamConfig = config.into();
            let stream_err_arc = Arc::clone(&self.stream_error);
            let err_fn = move |err: cpal::Error| {
                *lock(&stream_err_arc) = Some(format!("Microphone stream error: {err}"));
            };

            let stream = match config.sample_format() {
                SampleFormat::F32 => device.build_input_stream(
                    stream_config,
                    move |data: &[f32], _| push_f32(data),
                    err_fn,
                    None,
                ),
                SampleFormat::I16 => device.build_input_stream(
                    stream_config,
                    move |data: &[i16], _| {
                        let converted: Vec<f32> = data
                            .iter()
                            .map(|&s| f32::from(s) / f32::from(i16::MAX))
                            .collect();
                        push_f32(&converted);
                    },
                    err_fn,
                    None,
                ),
                SampleFormat::U16 => device.build_input_stream(
                    stream_config,
                    move |data: &[u16], _| {
                        let converted: Vec<f32> = data
                            .iter()
                            .map(|&s| (f32::from(s) / 32768.0) - 1.0)
                            .collect();
                        push_f32(&converted);
                    },
                    err_fn,
                    None,
                ),
                other => {
                    let msg = format!("Unsupported audio sample format: {other:?}");
                    self.last_error = Some(msg.clone());
                    return Err(msg);
                }
            }
            .map_err(|err| {
                let msg = format!("Failed to open microphone stream: {err}");
                self.last_error = Some(msg.clone());
                msg
            })?;

            stream.play().map_err(|err| {
                let msg = format!("Failed to start microphone capture: {err}");
                self.last_error = Some(msg.clone());
                msg
            })?;

            self.stream = Some(stream);
            self.ios_session = Some(ios_session);
            self.started_at = Some(Instant::now());
            Ok(())
        }

        pub fn stop_and_encode_wav(&mut self) -> Vec<u8> {
            self.stream = None;
            self.ios_session = None;
            self.started_at = None;
            self.level_milli.store(0, Ordering::Relaxed);
            let captured = std::mem::take(&mut *lock(&self.samples));
            if captured.is_empty() {
                return Vec::new();
            }
            encode_wav_mono_i16(&captured, TARGET_SAMPLE_RATE)
        }

        pub fn discard(&mut self) {
            self.stream = None;
            self.ios_session = None;
            self.started_at = None;
            self.level_milli.store(0, Ordering::Relaxed);
            self.limit_reached.store(false, Ordering::Relaxed);
            lock(&self.samples).clear();
        }

        pub fn is_recording(&self) -> bool {
            self.stream.is_some() && !self.limit_reached.load(Ordering::Relaxed)
        }

        pub fn limit_reached(&self) -> bool {
            self.limit_reached.load(Ordering::Relaxed)
        }

        pub fn elapsed_ms(&self) -> u32 {
            let max_ms = self.max_seconds.saturating_mul(1000);
            self.started_at.map_or(0, |start| {
                u32::try_from(start.elapsed().as_millis())
                    .unwrap_or(max_ms)
                    .min(max_ms)
            })
        }

        pub fn level(&self) -> f64 {
            f64::from(self.level_milli.load(Ordering::Relaxed)) / 1000.0
        }

        pub fn last_error(&self) -> Option<String> {
            if self.last_error.is_some() {
                return self.last_error.clone();
            }
            lock(&self.stream_error).clone()
        }

        pub const fn permission_denied(&self) -> bool {
            self.permission_denied
        }
    }
}

#[cfg(target_arch = "wasm32")]
#[allow(clippy::unused_self)]
mod wasm_stub {
    #[derive(Debug, Default)]
    pub struct NativeRecorder;

    impl NativeRecorder {
        pub const fn has_input_device() -> bool {
            false
        }

        pub fn start(&mut self, _max_seconds: u32) -> Result<(), String> {
            Err("Use browser MediaRecorder on web".to_owned())
        }

        pub fn stop_and_encode_wav(&mut self) -> Vec<u8> {
            Vec::new()
        }

        pub fn discard(&mut self) {}

        pub const fn is_recording(&self) -> bool {
            false
        }

        pub const fn limit_reached(&self) -> bool {
            false
        }

        pub const fn elapsed_ms(&self) -> u32 {
            0
        }

        pub const fn level(&self) -> f64 {
            0.0
        }

        pub const fn last_error(&self) -> Option<String> {
            None
        }

        pub const fn permission_denied(&self) -> bool {
            false
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
use native::NativeRecorder;
#[cfg(target_arch = "wasm32")]
use wasm_stub::NativeRecorder;

/// Bounded 90-second microphone recorder returning 16 kHz mono WAV bytes.
#[class]
#[derive(Debug, Default)]
pub struct AudioRecorder {
    inner: NativeRecorder,
}

#[class]
impl AudioRecorder {
    /// Creates a new idle `AudioRecorder`.
    pub fn new() -> Self {
        Self::default()
    }

    /// Maximum supported capture duration in seconds (90).
    #[getter]
    pub fn max_seconds(&self) -> u32 {
        MAX_RECORDING_SECONDS
    }

    /// Capture backend identifier (`"native_cpal"` on native targets, `"browser_media_recorder"` on web).
    #[getter]
    pub fn backend(&self) -> String {
        if cfg!(target_arch = "wasm32") {
            "browser_media_recorder".to_owned()
        } else {
            "native_cpal".to_owned()
        }
    }

    /// `true` when native Rust microphone capture is available on this host.
    #[getter]
    pub fn native_capture_available(&self) -> bool {
        NativeRecorder::has_input_device()
    }

    /// `true` when running on web where TSX should use `MediaRecorder` for server STT.
    #[getter]
    pub fn use_browser_media_recorder(&self) -> bool {
        cfg!(target_arch = "wasm32")
    }

    /// `true` while actively capturing audio.
    #[getter]
    pub fn is_recording(&self) -> bool {
        self.inner.is_recording()
    }

    /// `true` once the bounded duration cap has been reached.
    #[getter]
    pub fn limit_reached(&self) -> bool {
        self.inner.limit_reached()
    }

    /// Elapsed capture time in milliseconds.
    #[getter]
    pub fn elapsed_ms(&self) -> u32 {
        self.inner.elapsed_ms()
    }

    /// Normalized instantaneous input peak level in `0.0..=1.0`.
    #[getter]
    pub fn level(&self) -> f64 {
        self.inner.level()
    }

    /// Last capture error message, if any.
    #[getter]
    pub fn last_error(&self) -> Option<String> {
        self.inner.last_error()
    }

    /// `true` when the last `start()` failed due to denied/restricted microphone permission.
    #[getter]
    pub fn permission_denied(&self) -> bool {
        self.inner.permission_denied()
    }

    /// Starts microphone capture capped at `max_seconds` (default 90).
    /// Returns `true` on success; inspect `lastError` on `false`.
    pub fn start(&mut self, max_seconds: Option<u32>) -> bool {
        self.inner
            .start(max_seconds.unwrap_or(MAX_RECORDING_SECONDS))
            .is_ok()
    }

    /// Stops capture and returns the encoded 16 kHz mono WAV payload as a `Uint8Array`.
    pub fn stop(&mut self) -> Vec<u8> {
        self.inner.stop_and_encode_wav()
    }

    /// Aborts capture and drops all buffered audio samples.
    pub fn discard(&mut self) {
        self.inner.discard();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wav_encoder_emits_valid_riff_header() {
        let samples = vec![0_i16, 16000, -16000, 0];
        let wav = encode_wav_mono_i16(&samples, TARGET_SAMPLE_RATE);
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
        assert_eq!(&wav[12..16], b"fmt ");
        assert_eq!(&wav[36..40], b"data");
        assert_eq!(wav.len(), 44 + samples.len() * 2);
    }

    #[test]
    fn downmix_and_resample_bounds_length() {
        let stereo_48k = vec![0.5_f32; 48_000 * 2]; // 1 second stereo @ 48 kHz
        let mut out = Vec::new();
        downmix_and_resample_f32(&stereo_48k, 2, 48_000, 16_000, &mut out, 16_000);
        assert_eq!(out.len(), 16_000);
    }
}
