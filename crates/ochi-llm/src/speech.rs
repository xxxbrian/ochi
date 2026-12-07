//! Speech STT (`/audio/transcriptions`) and TTS (`/audio/speech`) clients.
//!
//! Includes magic-byte recording format sniffing, strict output audio verification
//! (MP3 ID3/frame sync, WAV RIFF/fmt/data integrity), and streamed WAV RIFF/data
//! length fixup when non-seekable TTS encoders emit `0xffffffff` placeholders.

use futures_util::StreamExt;
use ochi_protocol::domain::SpeechOutputFormat;
use ochi_protocol::i18n::{ErrorCode, ErrorParam, ErrorParams};
use reqwest::multipart;
use serde::Deserialize;
use serde_json::json;
use url::Url;

use crate::config::{ProviderConfig, USER_AGENT};

/// Maximum response bytes read from `/audio/transcriptions` (256 KiB).
pub const MAX_TRANSCRIPTION_RESPONSE_BYTES: usize = 256 << 10;

/// Maximum response bytes read from `/audio/speech` (16 MiB).
pub const MAX_SYNTHESIS_RESPONSE_BYTES: usize = 16 << 20;

/// Typed error returned by speech STT/TTS helpers.
#[derive(Debug, thiserror::Error)]
#[error("{message}")]
pub struct SpeechError {
    pub code: ErrorCode,
    pub params: Option<ErrorParams>,
    pub message: String,
    #[source]
    pub source: Option<Box<dyn std::error::Error + Send + Sync>>,
}

impl SpeechError {
    fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            params: None,
            message: message.into(),
            source: None,
        }
    }

    fn with_params(code: ErrorCode, params: ErrorParams, message: impl Into<String>) -> Self {
        Self {
            code,
            params: Some(params),
            message: message.into(),
            source: None,
        }
    }

    fn with_source(mut self, src: impl std::error::Error + Send + Sync + 'static) -> Self {
        self.source = Some(Box::new(src));
        self
    }
}

/// Returns the MIME media type for a [`SpeechOutputFormat`].
pub const fn speech_media_type(format: SpeechOutputFormat) -> &'static str {
    match format {
        SpeechOutputFormat::Mp3 => "audio/mpeg",
        SpeechOutputFormat::Wav => "audio/wav",
    }
}

/// Returns the wire `response_format` token for a [`SpeechOutputFormat`].
pub const fn speech_format_wire(format: SpeechOutputFormat) -> &'static str {
    match format {
        SpeechOutputFormat::Mp3 => "mp3",
        SpeechOutputFormat::Wav => "wav",
    }
}

/// Transcribes an audio recording via `/audio/transcriptions`.
pub async fn transcribe_speech(
    config: &ProviderConfig,
    recording: &[u8],
) -> Result<String, SpeechError> {
    if recording.is_empty() {
        return Err(SpeechError::new(
            ErrorCode::SpeechRecordingRequired,
            "audio recording is empty",
        ));
    }
    let Some((filename, mime_type)) = detect_recording_format(recording) else {
        return Err(SpeechError::new(
            ErrorCode::SpeechRecordingFormatInvalid,
            "unsupported audio recording format",
        ));
    };

    let url = build_speech_url(config, "audio/transcriptions")?;
    let file_part = multipart::Part::bytes(recording.to_vec())
        .file_name(filename.to_owned())
        .mime_str(mime_type)
        .map_err(|err| {
            SpeechError::new(
                ErrorCode::SpeechRecordingFormatInvalid,
                "invalid recording MIME type",
            )
            .with_source(err)
        })?;
    let form = multipart::Form::new()
        .text("model", config.remote_model.clone())
        .part("file", file_part);

    let client = build_speech_client(config)?;
    let mut req = client
        .post(url)
        .header(http::header::ACCEPT, "application/json")
        .multipart(form);
    req = apply_speech_headers(req, config)?;

    let data = send_speech_request(req, MAX_TRANSCRIPTION_RESPONSE_BYTES).await?;

    let parsed: TranscriptionResponse = serde_json::from_slice(&data).map_err(|err| {
        SpeechError::new(
            ErrorCode::ProviderRequestFailed,
            "speech provider returned invalid transcription JSON",
        )
        .with_source(err)
    })?;
    parsed.text.ok_or_else(|| {
        SpeechError::new(
            ErrorCode::ProviderRequestFailed,
            "speech provider response missing text field",
        )
    })
}

/// Synthesizes text to audio via `/audio/speech`, verifying output bytes and
/// fixing streamed WAV RIFF/data chunk sizes when necessary.
pub async fn synthesize_speech(
    config: &ProviderConfig,
    voice: &str,
    text: &str,
    format: SpeechOutputFormat,
) -> Result<Vec<u8>, SpeechError> {
    let url = build_speech_url(config, "audio/speech")?;
    let payload = serde_json::to_vec(&json!({
        "model": config.remote_model,
        "input": text,
        "voice": voice,
        "response_format": speech_format_wire(format),
    }))
    .map_err(|err| {
        SpeechError::new(
            ErrorCode::ProviderConfigurationInvalid,
            "failed to serialize synthesis payload",
        )
        .with_source(err)
    })?;

    let client = build_speech_client(config)?;
    let mut req = client
        .post(url)
        .header(http::header::CONTENT_TYPE, "application/json")
        .header(http::header::ACCEPT, speech_media_type(format))
        .body(payload);
    req = apply_speech_headers(req, config)?;

    let data = send_speech_request(req, MAX_SYNTHESIS_RESPONSE_BYTES).await?;
    let verified = match format {
        SpeechOutputFormat::Mp3 => is_mp3(&data).then_some(data),
        SpeechOutputFormat::Wav => normalize_wav(data),
    };
    verified.ok_or_else(|| {
        let mut params = ErrorParams::new();
        params.insert(
            "format".to_owned(),
            ErrorParam::from(speech_format_wire(format).to_ascii_uppercase()),
        );
        SpeechError::with_params(
            ErrorCode::SpeechSynthesisResponseInvalid,
            params,
            format!(
                "speech provider did not return valid {} audio",
                speech_format_wire(format).to_ascii_uppercase()
            ),
        )
    })
}

/// Sniffs common audio recording formats by magic bytes.
pub fn detect_recording_format(data: &[u8]) -> Option<(&'static str, &'static str)> {
    if is_riff_wave(data) {
        return Some(("recording.wav", "audio/wav"));
    }
    if data.starts_with(b"OggS") {
        return Some(("recording.ogg", "audio/ogg"));
    }
    if data.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) {
        return Some(("recording.webm", "audio/webm"));
    }
    if data.len() >= 12 && &data[4..8] == b"ftyp" {
        return Some(("recording.m4a", "audio/mp4"));
    }
    if data.starts_with(b"fLaC") {
        return Some(("recording.flac", "audio/flac"));
    }
    if is_mp3(data) {
        return Some(("recording.mp3", "audio/mpeg"));
    }
    None
}

/// Checks whether `data` starts with a valid ID3 tag or MPEG Layer III frame header.
pub fn is_mp3(data: &[u8]) -> bool {
    if data.len() >= 10 && data.starts_with(b"ID3") {
        return true;
    }
    data.len() >= 4
        && data[0] == 0xff
        && (data[1] & 0xe6) == 0xe2
        && (data[1] & 0x18) != 0x08
        && (data[2] & 0xf0) != 0xf0
        && (data[2] & 0x0c) != 0x0c
}

/// Validates a WAV buffer and patches RIFF + `data` chunk sizes when a
/// non-seekable streaming TTS encoder leaves both lengths as `0xffffffff`.
pub fn normalize_wav(mut data: Vec<u8>) -> Option<Vec<u8>> {
    const UNKNOWN_SIZE: u32 = 0xffff_ffff;
    if !is_riff_wave(&data) {
        return None;
    }
    let riff_size = u32::from_le_bytes([data[4], data[5], data[6], data[7]]);
    let mut block_align: usize = 0;
    let mut offset: usize = 12;

    while offset + 8 <= data.len() {
        let kind = &data[offset..offset + 4];
        let size = u32::from_le_bytes([
            data[offset + 4],
            data[offset + 5],
            data[offset + 6],
            data[offset + 7],
        ]);
        let payload_start = offset + 8;
        let payload_len = data.len() - payload_start;

        if kind == b"data" && riff_size == UNKNOWN_SIZE && size == UNKNOWN_SIZE {
            if block_align == 0 || payload_len == 0 || !payload_len.is_multiple_of(block_align) {
                return None;
            }
            let data_len_u32 = u32::try_from(payload_len).ok()?;
            data[offset + 4..offset + 8].copy_from_slice(&data_len_u32.to_le_bytes());
            if !payload_len.is_multiple_of(2) {
                data.push(0);
            }
            let total_riff_u32 = u32::try_from(data.len().checked_sub(8)?).ok()?;
            data[4..8].copy_from_slice(&total_riff_u32.to_le_bytes());
            return Some(data);
        }

        let size_usize = size as usize;
        if size_usize > payload_len {
            return None;
        }

        match kind {
            b"fmt " => {
                if size_usize < 16 {
                    return None;
                }
                let audio_format =
                    u16::from_le_bytes([data[payload_start], data[payload_start + 1]]);
                let channels =
                    u16::from_le_bytes([data[payload_start + 2], data[payload_start + 3]]);
                let sample_rate = u32::from_le_bytes([
                    data[payload_start + 4],
                    data[payload_start + 5],
                    data[payload_start + 6],
                    data[payload_start + 7],
                ]);
                if audio_format == 0 || channels == 0 || sample_rate == 0 {
                    return None;
                }
                block_align = usize::from(u16::from_le_bytes([
                    data[payload_start + 12],
                    data[payload_start + 13],
                ]));
                if block_align == 0 {
                    return None;
                }
            }
            b"data" => {
                if block_align > 0 && size_usize > 0 {
                    return Some(data);
                }
                return None;
            }
            _ => {}
        }

        let padded = size_usize.checked_add(size_usize % 2)?;
        if padded > payload_len {
            return None;
        }
        offset = payload_start.checked_add(padded)?;
    }

    None
}

fn is_riff_wave(data: &[u8]) -> bool {
    data.len() >= 12 && &data[0..4] == b"RIFF" && &data[8..12] == b"WAVE"
}

fn build_speech_url(config: &ProviderConfig, endpoint: &str) -> Result<Url, SpeechError> {
    let mut base = Url::parse(config.normalized_base_url()).map_err(|err| {
        SpeechError::new(
            ErrorCode::ProviderConfigurationInvalid,
            "invalid speech provider base URL",
        )
        .with_source(err)
    })?;
    if !matches!(base.scheme(), "http" | "https")
        || base.host_str().is_none()
        || !base.username().is_empty()
        || base.password().is_some()
    {
        return Err(SpeechError::new(
            ErrorCode::ProviderConfigurationInvalid,
            "speech provider URL must be http(s) without embedded credentials",
        ));
    }
    let path = base.path().trim_end_matches('/');
    base.set_path(&format!("{path}/{endpoint}"));
    Ok(base)
}

fn build_speech_client(config: &ProviderConfig) -> Result<reqwest::Client, SpeechError> {
    // Do not follow redirects on billable audio POSTs.
    reqwest::Client::builder()
        .timeout(config.timeout())
        .user_agent(USER_AGENT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|err| {
            SpeechError::new(
                ErrorCode::ProviderConfigurationInvalid,
                "failed to initialize speech HTTP client",
            )
            .with_source(err)
        })
}

fn apply_speech_headers(
    mut req: reqwest::RequestBuilder,
    config: &ProviderConfig,
) -> Result<reqwest::RequestBuilder, SpeechError> {
    if !config.api_key.is_empty() {
        req = req.header(
            http::header::AUTHORIZATION,
            format!("Bearer {}", config.api_key),
        );
    }
    for (k, v) in &config.headers {
        let name = http::header::HeaderName::from_bytes(k.as_bytes()).map_err(|err| {
            SpeechError::new(
                ErrorCode::ProviderConfigurationInvalid,
                "invalid provider header name",
            )
            .with_source(err)
        })?;
        req = req.header(name, v.as_str());
    }
    Ok(req)
}

async fn send_speech_request(
    req: reqwest::RequestBuilder,
    max_bytes: usize,
) -> Result<Vec<u8>, SpeechError> {
    let resp = req.send().await.map_err(|err| {
        let code = if err.is_timeout() {
            ErrorCode::RunTimeout
        } else {
            ErrorCode::ProviderConnectionFailed
        };
        SpeechError::new(code, "speech provider request failed").with_source(err)
    })?;

    let status = resp.status().as_u16();
    if !(200..300).contains(&status) {
        let mut params = ErrorParams::new();
        params.insert("status".to_owned(), ErrorParam::from(status));
        return Err(SpeechError::with_params(
            ErrorCode::SpeechProviderHttpError,
            params,
            format!("speech provider returned HTTP {status}"),
        ));
    }
    if let Some(len) = resp.content_length()
        && len > max_bytes as u64
    {
        return Err(SpeechError::new(
            ErrorCode::ProviderRequestFailed,
            "speech provider response exceeds size limit",
        ));
    }

    let mut buf = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk_res) = stream.next().await {
        let chunk = chunk_res.map_err(|err| {
            let code = if err.is_timeout() {
                ErrorCode::RunTimeout
            } else {
                ErrorCode::ProviderConnectionFailed
            };
            SpeechError::new(code, "failed reading speech response body").with_source(err)
        })?;
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(SpeechError::new(
                ErrorCode::ProviderRequestFailed,
                "speech provider response exceeds size limit",
            ));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

#[derive(Deserialize)]
struct TranscriptionResponse {
    text: Option<String>,
}
