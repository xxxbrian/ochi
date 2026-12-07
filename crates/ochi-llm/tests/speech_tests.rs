//! Speech TTS/STT: streamed-WAV (`0xffffffff`) header repair, strict format
//! verification, magic-byte sniffing, size limits and no replay / no redirects.

mod common;

use std::time::{Duration, Instant};

use common::{MockResponse, MockServer, TestResult, chat_config};
use ochi_llm::{
    MAX_SYNTHESIS_RESPONSE_BYTES, MAX_TRANSCRIPTION_RESPONSE_BYTES, SpeechError,
    detect_recording_format, is_mp3, normalize_wav, speech_format_wire, speech_media_type,
    synthesize_speech, transcribe_speech,
};
use ochi_protocol::domain::SpeechOutputFormat;
use ochi_protocol::i18n::{ErrorCode, ErrorParam};
use serde_json::json;

const UNKNOWN: u32 = 0xffff_ffff;

/// `(label, bytes, expected (filename, media type))`.
type RecordingCase = (&'static str, Vec<u8>, Option<(&'static str, &'static str)>);

/// Builds a RIFF/WAVE file with a 16-byte PCM `fmt ` chunk followed by `data`.
fn wav(riff_size: u32, data_size: u32, payload: &[u8], channels: u16, block_align: u16) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&riff_size.to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16_u32.to_le_bytes());
    out.extend_from_slice(&1_u16.to_le_bytes()); // PCM
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&16_000_u32.to_le_bytes());
    out.extend_from_slice(&(16_000 * u32::from(block_align)).to_le_bytes());
    out.extend_from_slice(&block_align.to_le_bytes());
    out.extend_from_slice(&(block_align * 8 / channels.max(1)).to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_size.to_le_bytes());
    out.extend_from_slice(payload);
    out
}

fn known_wav(payload: &[u8]) -> Vec<u8> {
    let len = u32::try_from(payload.len()).unwrap_or(u32::MAX);
    wav(36 + len, len, payload, 1, 2)
}

fn streamed_wav(payload: &[u8]) -> Vec<u8> {
    wav(UNKNOWN, UNKNOWN, payload, 1, 2)
}

fn le32(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
}

fn mp3_bytes() -> Vec<u8> {
    let mut data = b"ID3\x04\x00\x00\x00\x00\x00\x00".to_vec();
    data.extend_from_slice(&[0xff, 0xfb, 0x90, 0x00, 1, 2, 3, 4]);
    data
}

// ── WAV normalisation ───────────────────────────────────────────────────────

#[test]
fn a_well_formed_wav_is_returned_unchanged() {
    let original = known_wav(&[1, 2, 3, 4]);
    assert_eq!(normalize_wav(original.clone()), Some(original));
}

#[test]
fn unknown_length_streamed_wav_gets_exact_riff_and_data_sizes() {
    let fixed = normalize_wav(streamed_wav(&[1, 2, 3, 4, 5, 6])).unwrap_or_default();
    assert_eq!(fixed.len(), 44 + 6);
    assert_eq!(le32(&fixed, 4), 36 + 6, "RIFF size = file length - 8");
    assert_eq!(le32(&fixed, 40), 6, "data size = payload length");
    assert_eq!(&fixed[44..], [1, 2, 3, 4, 5, 6]);
    // Re-normalising the repaired file is a no-op.
    assert_eq!(normalize_wav(fixed.clone()), Some(fixed));
}

#[test]
fn odd_length_streamed_wav_is_padded_to_an_even_chunk() {
    // 8-bit mono: a block is one byte, so three bytes is a valid payload.
    let input = wav(UNKNOWN, UNKNOWN, &[7, 8, 9], 1, 1);
    let fixed = normalize_wav(input).unwrap_or_default();
    assert_eq!(le32(&fixed, 40), 3, "data size excludes the pad byte");
    assert_eq!(fixed.len(), 44 + 3 + 1);
    assert_eq!(
        *fixed.last().unwrap_or(&1),
        0,
        "RIFF pads odd chunks with a zero"
    );
    assert_eq!(le32(&fixed, 4) as usize, fixed.len() - 8);
}

#[test]
fn streamed_wav_must_hold_whole_sample_blocks() {
    assert_eq!(
        normalize_wav(streamed_wav(&[1, 2, 3])),
        None,
        "3 bytes of 16-bit audio"
    );
    assert_eq!(normalize_wav(streamed_wav(&[])), None, "no audio at all");
    // Only one of the two sizes unknown is not a streaming placeholder.
    assert_eq!(normalize_wav(wav(100, UNKNOWN, &[1, 2], 1, 2)), None);
}

#[test]
fn malformed_wav_variants_are_rejected() {
    // Not a WAV / too short.
    assert_eq!(normalize_wav(Vec::new()), None);
    assert_eq!(normalize_wav(b"RIFF\0\0\0\0WAV".to_vec()), None);
    assert_eq!(normalize_wav(b"ID3\x04\0\0\0\0\0\0\0\0\0\0".to_vec()), None);

    // data chunk before any fmt chunk.
    let mut no_fmt = b"RIFF".to_vec();
    no_fmt.extend_from_slice(&20_u32.to_le_bytes());
    no_fmt.extend_from_slice(b"WAVEdata");
    no_fmt.extend_from_slice(&4_u32.to_le_bytes());
    no_fmt.extend_from_slice(&[1, 2, 3, 4]);
    assert_eq!(normalize_wav(no_fmt), None);

    // Declared data longer than the bytes present (truncated download).
    assert_eq!(normalize_wav(wav(100, 100, &[1, 2, 3, 4], 1, 2)), None);
    // Empty data chunk.
    assert_eq!(normalize_wav(known_wav(&[])), None);

    // fmt fields that make the stream unplayable.
    for (label, patch) in [
        ("format tag 0", (20, [0_u8, 0])),
        ("zero channels", (22, [0, 0])),
        ("zero block align", (32, [0, 0])),
    ] {
        let mut broken = known_wav(&[1, 2]);
        broken[patch.0..patch.0 + 2].copy_from_slice(&patch.1);
        assert_eq!(normalize_wav(broken), None, "{label}");
    }
    let mut no_rate = known_wav(&[1, 2]);
    no_rate[24..28].copy_from_slice(&0_u32.to_le_bytes());
    assert_eq!(normalize_wav(no_rate), None, "zero sample rate");

    // A fmt chunk shorter than the 16 mandatory bytes.
    let mut short_fmt = known_wav(&[1, 2]);
    short_fmt[16..20].copy_from_slice(&8_u32.to_le_bytes());
    assert_eq!(normalize_wav(short_fmt), None);
}

#[test]
fn unknown_chunks_between_fmt_and_data_are_skipped_with_padding() {
    let payload = [1_u8, 2, 3, 4];
    let mut input = Vec::new();
    input.extend_from_slice(b"RIFF");
    input.extend_from_slice(&0_u32.to_le_bytes());
    input.extend_from_slice(b"WAVE");
    input.extend_from_slice(&known_wav(&[])[12..36]); // fmt chunk
    input.extend_from_slice(b"LIST");
    input.extend_from_slice(&3_u32.to_le_bytes()); // odd size => one pad byte
    input.extend_from_slice(&[b'a', b'b', b'c', 0]);
    input.extend_from_slice(b"data");
    input.extend_from_slice(&4_u32.to_le_bytes());
    input.extend_from_slice(&payload);
    assert_eq!(normalize_wav(input.clone()), Some(input));
}

// ── Format sniffing ─────────────────────────────────────────────────────────

#[test]
fn mp3_detection_requires_an_id3_tag_or_a_plausible_frame_header() {
    assert!(is_mp3(&mp3_bytes()));
    assert!(is_mp3(b"ID3\x03\0\0\0\0\0\0"));
    assert!(!is_mp3(b"ID3\x03"), "ID3 magic alone is too short");
    assert!(is_mp3(&[0xff, 0xfb, 0x90, 0x00]));
    assert!(is_mp3(&[0xff, 0xf3, 0x90, 0x00]), "MPEG-2 layer III");

    for (label, header) in [
        ("reserved version", [0xff, 0xeb, 0x90, 0x00]),
        ("not layer III sync", [0xff, 0x1b, 0x90, 0x00]),
        ("invalid bitrate", [0xff, 0xfb, 0xf0, 0x00]),
        ("invalid sample rate", [0xff, 0xfb, 0x9c, 0x00]),
        ("no sync byte", [0x00, 0xfb, 0x90, 0x00]),
    ] {
        assert!(!is_mp3(&header), "{label}");
    }
    assert!(!is_mp3(&[]) && !is_mp3(&[0xff, 0xfb]));
    assert!(!is_mp3(&known_wav(&[1, 2])));
}

#[test]
fn recordings_are_identified_by_magic_bytes_not_by_name() {
    let cases: Vec<RecordingCase> = vec![
        (
            "wav",
            known_wav(&[1, 2]),
            Some(("recording.wav", "audio/wav")),
        ),
        (
            "ogg",
            b"OggS\0\x02rest".to_vec(),
            Some(("recording.ogg", "audio/ogg")),
        ),
        (
            "webm",
            vec![0x1a, 0x45, 0xdf, 0xa3, 0x01],
            Some(("recording.webm", "audio/webm")),
        ),
        (
            "m4a",
            b"\0\0\0\x20ftypM4A \0\0\0\0".to_vec(),
            Some(("recording.m4a", "audio/mp4")),
        ),
        (
            "flac",
            b"fLaC\0\0\0\"".to_vec(),
            Some(("recording.flac", "audio/flac")),
        ),
        ("mp3", mp3_bytes(), Some(("recording.mp3", "audio/mpeg"))),
        ("text", b"hello world, definitely not audio".to_vec(), None),
        ("png", b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec(), None),
        ("short ftyp", b"\0\0\0\x20ftyp".to_vec(), None),
        ("empty", Vec::new(), None),
    ];
    for (label, data, expected) in cases {
        assert_eq!(detect_recording_format(&data), expected, "{label}");
    }
    // RIFF that is not WAVE (e.g. WebP) is not audio.
    assert_eq!(detect_recording_format(b"RIFF\0\0\0\0WEBPVP8 "), None);
}

#[test]
fn format_helpers_map_to_wire_tokens_and_media_types() {
    assert_eq!(speech_format_wire(SpeechOutputFormat::Mp3), "mp3");
    assert_eq!(speech_format_wire(SpeechOutputFormat::Wav), "wav");
    assert_eq!(speech_media_type(SpeechOutputFormat::Mp3), "audio/mpeg");
    assert_eq!(speech_media_type(SpeechOutputFormat::Wav), "audio/wav");
    assert_eq!(MAX_TRANSCRIPTION_RESPONSE_BYTES, 256 << 10);
    assert_eq!(MAX_SYNTHESIS_RESPONSE_BYTES, 16 << 20);
}

// ── Text to speech over the wire ────────────────────────────────────────────

fn speech_config(server: &MockServer) -> ochi_llm::ProviderConfig {
    let mut config = chat_config(&server.base_url());
    "tts-fixture".clone_into(&mut config.remote_model);
    config
}

fn code_of(result: Result<impl std::fmt::Debug, SpeechError>) -> Result<SpeechError, String> {
    match result {
        Err(e) => Ok(e),
        Ok(v) => Err(format!("expected an error, got {v:?}")),
    }
}

#[tokio::test]
async fn synthesis_posts_the_documented_request_and_repairs_streamed_wav() -> TestResult {
    let server = MockServer::always(MockResponse::bytes(
        200,
        "audio/wav",
        streamed_wav(&[1, 2, 3, 4]),
    ))
    .await?;
    let mut config = speech_config(&server);
    config.headers.insert("X-Relay".to_owned(), "r1".to_owned());

    let audio = synthesize_speech(&config, "alloy", "Hello there", SpeechOutputFormat::Wav).await?;
    assert_eq!(le32(&audio, 4), 36 + 4);
    assert_eq!(le32(&audio, 40), 4);

    let req = &server.requests()[0];
    assert_eq!(
        (req.method.as_str(), req.path.as_str()),
        ("POST", "/audio/speech")
    );
    assert_eq!(
        req.header("authorization"),
        Some("Bearer sk-test-key-123456")
    );
    assert_eq!(req.header("accept"), Some("audio/wav"));
    assert_eq!(req.header("content-type"), Some("application/json"));
    assert_eq!(req.header("x-relay"), Some("r1"));
    assert_eq!(
        req.json()?,
        json!({"model": "tts-fixture", "input": "Hello there", "voice": "alloy", "response_format": "wav"})
    );
    Ok(())
}

#[tokio::test]
async fn synthesis_accepts_real_mp3_and_rejects_the_wrong_container() -> TestResult {
    let mp3 = MockServer::always(MockResponse::bytes(200, "audio/mpeg", mp3_bytes())).await?;
    let audio = synthesize_speech(&speech_config(&mp3), "v", "hi", SpeechOutputFormat::Mp3).await?;
    assert_eq!(audio, mp3_bytes());
    assert_eq!(mp3.requests()[0].header("accept"), Some("audio/mpeg"));
    assert_eq!(mp3.requests()[0].json()?["response_format"], "mp3");

    // Asked for MP3, got WAV: a format mismatch must not be passed through.
    let wav_server =
        MockServer::always(MockResponse::bytes(200, "audio/wav", known_wav(&[1, 2]))).await?;
    let err = code_of(
        synthesize_speech(
            &speech_config(&wav_server),
            "v",
            "hi",
            SpeechOutputFormat::Mp3,
        )
        .await,
    )?;
    assert_eq!(err.code, ErrorCode::SpeechSynthesisResponseInvalid);
    assert_eq!(
        err.params.as_ref().and_then(|p| p.get("format")),
        Some(&ErrorParam::from("MP3"))
    );

    // Asked for WAV, got MP3.
    let mp3_server =
        MockServer::always(MockResponse::bytes(200, "audio/mpeg", mp3_bytes())).await?;
    let err = code_of(
        synthesize_speech(
            &speech_config(&mp3_server),
            "v",
            "hi",
            SpeechOutputFormat::Wav,
        )
        .await,
    )?;
    assert_eq!(err.code, ErrorCode::SpeechSynthesisResponseInvalid);
    assert_eq!(
        err.params.as_ref().and_then(|p| p.get("format")),
        Some(&ErrorParam::from("WAV"))
    );

    // An HTML error page with a 200 status is not audio either.
    let html = MockServer::always(MockResponse::bytes(
        200,
        "text/html",
        b"<html>oops</html>".to_vec(),
    ))
    .await?;
    for format in [SpeechOutputFormat::Mp3, SpeechOutputFormat::Wav] {
        let err = code_of(synthesize_speech(&speech_config(&html), "v", "hi", format).await)?;
        assert_eq!(err.code, ErrorCode::SpeechSynthesisResponseInvalid);
    }
    Ok(())
}

#[tokio::test]
async fn billable_speech_requests_are_never_replayed_or_redirected() -> TestResult {
    // A 5xx is reported once.
    let failing = MockServer::always(MockResponse::json(500, &json!({"error": "boom"}))).await?;
    let err = code_of(
        synthesize_speech(&speech_config(&failing), "v", "hi", SpeechOutputFormat::Mp3).await,
    )?;
    assert_eq!(err.code, ErrorCode::SpeechProviderHttpError);
    assert_eq!(
        err.params.as_ref().and_then(|p| p.get("status")),
        Some(&ErrorParam::from(500_u16))
    );
    assert_eq!(failing.request_count(), 1);

    // A redirect is surfaced as an HTTP error, never followed (the body would be re-POSTed).
    let target = MockServer::always(MockResponse::bytes(200, "audio/mpeg", mp3_bytes())).await?;
    let redirect = MockServer::always(
        MockResponse::status(302)
            .with_header("Location", &format!("{}/audio/speech", target.base_url())),
    )
    .await?;
    let err = code_of(
        synthesize_speech(
            &speech_config(&redirect),
            "v",
            "hi",
            SpeechOutputFormat::Mp3,
        )
        .await,
    )?;
    assert_eq!(err.code, ErrorCode::SpeechProviderHttpError);
    assert_eq!(
        err.params.as_ref().and_then(|p| p.get("status")),
        Some(&ErrorParam::from(302_u16))
    );
    assert_eq!(redirect.request_count(), 1);
    assert_eq!(
        target.request_count(),
        0,
        "the redirect target must never be contacted"
    );
    Ok(())
}

#[tokio::test]
async fn oversized_synthesis_responses_are_rejected_before_buffering() -> TestResult {
    // The declared length alone is enough to refuse it.
    let mut response = MockResponse::bytes(200, "audio/mpeg", mp3_bytes());
    response.content_length = Some(MAX_SYNTHESIS_RESPONSE_BYTES + 1);
    let server = MockServer::always(response).await?;
    let err = code_of(
        synthesize_speech(&speech_config(&server), "v", "hi", SpeechOutputFormat::Mp3).await,
    )?;
    assert_eq!(err.code, ErrorCode::ProviderRequestFailed);
    Ok(())
}

#[tokio::test]
async fn speech_urls_must_be_plain_http_without_credentials() -> TestResult {
    for base in [
        "http://user:pw@127.0.0.1:9",
        "ftp://127.0.0.1:9",
        "not a url",
    ] {
        let mut config = chat_config(base);
        "tts".clone_into(&mut config.remote_model);
        let err = code_of(synthesize_speech(&config, "v", "hi", SpeechOutputFormat::Mp3).await)?;
        assert_eq!(err.code, ErrorCode::ProviderConfigurationInvalid, "{base}");
    }

    // A base path is preserved and joined without doubling slashes.
    let server = MockServer::always(MockResponse::bytes(200, "audio/mpeg", mp3_bytes())).await?;
    let mut config = speech_config(&server);
    config.base_url = format!("{}/v1/", server.base_url());
    synthesize_speech(&config, "v", "hi", SpeechOutputFormat::Mp3).await?;
    assert_eq!(server.requests()[0].path, "/v1/audio/speech");
    Ok(())
}

#[tokio::test]
async fn a_stalled_provider_times_out_with_a_run_timeout_code() -> TestResult {
    let mut response = MockResponse::bytes(200, "audio/mpeg", b"ID3".to_vec());
    response.content_length = Some(4_000); // promises more than it ever sends
    let server = MockServer::always(response.hold_open()).await?;
    let mut config = speech_config(&server);
    config.timeout_seconds = 1;

    let started = Instant::now();
    let err = code_of(synthesize_speech(&config, "v", "hi", SpeechOutputFormat::Mp3).await)?;
    assert_eq!(err.code, ErrorCode::RunTimeout);
    assert!(started.elapsed() < Duration::from_secs(8));
    assert_eq!(server.request_count(), 1);
    Ok(())
}

// ── Speech to text over the wire ────────────────────────────────────────────

#[tokio::test]
async fn transcription_uploads_the_recording_as_multipart_and_returns_the_text() -> TestResult {
    let server =
        MockServer::always(MockResponse::json(200, &json!({"text": "hello world"}))).await?;
    let mut config = speech_config(&server);
    "stt-fixture".clone_into(&mut config.remote_model);
    let recording = b"OggS\0\x02opus-payload-bytes".to_vec();

    let text = transcribe_speech(&config, &recording).await?;
    assert_eq!(text, "hello world");

    let req = &server.requests()[0];
    assert_eq!(req.path, "/audio/transcriptions");
    assert_eq!(req.header("accept"), Some("application/json"));
    assert_eq!(
        req.header("authorization"),
        Some("Bearer sk-test-key-123456")
    );
    assert!(
        req.header("content-type")
            .is_some_and(|c| c.starts_with("multipart/form-data; boundary="))
    );
    let body = req.body_text();
    assert!(
        body.contains("name=\"model\"") && body.contains("stt-fixture"),
        "{body}"
    );
    assert!(
        body.contains("name=\"file\"") && body.contains("filename=\"recording.ogg\""),
        "{body}"
    );
    assert!(body.contains("Content-Type: audio/ogg"), "{body}");
    assert!(body.contains("opus-payload-bytes"));
    Ok(())
}

#[tokio::test]
async fn unusable_recordings_are_rejected_before_any_request() -> TestResult {
    let server = MockServer::always(MockResponse::json(200, &json!({"text": "never"}))).await?;
    let config = speech_config(&server);

    let err = code_of(transcribe_speech(&config, &[]).await)?;
    assert_eq!(err.code, ErrorCode::SpeechRecordingRequired);
    let err = code_of(transcribe_speech(&config, b"this is plain text, not audio").await)?;
    assert_eq!(err.code, ErrorCode::SpeechRecordingFormatInvalid);
    assert_eq!(server.request_count(), 0);
    Ok(())
}

#[tokio::test]
async fn bad_transcription_responses_are_provider_failures() -> TestResult {
    let recording = known_wav(&[1, 2, 3, 4]);

    let missing = MockServer::always(MockResponse::json(200, &json!({"language": "en"}))).await?;
    let err = code_of(transcribe_speech(&speech_config(&missing), &recording).await)?;
    assert_eq!(err.code, ErrorCode::ProviderRequestFailed);

    let invalid =
        MockServer::always(MockResponse::bytes(200, "text/plain", b"not json".to_vec())).await?;
    let err = code_of(transcribe_speech(&speech_config(&invalid), &recording).await)?;
    assert_eq!(err.code, ErrorCode::ProviderRequestFailed);

    // An empty transcript is a valid answer (silence), not an error.
    let silent = MockServer::always(MockResponse::json(200, &json!({"text": ""}))).await?;
    assert_eq!(
        transcribe_speech(&speech_config(&silent), &recording).await?,
        ""
    );

    let limited = MockServer::always(MockResponse::json(429, &json!({"error": "slow"}))).await?;
    let err = code_of(transcribe_speech(&speech_config(&limited), &recording).await)?;
    assert_eq!(err.code, ErrorCode::SpeechProviderHttpError);
    assert_eq!(
        err.params.as_ref().and_then(|p| p.get("status")),
        Some(&ErrorParam::from(429_u16))
    );
    assert_eq!(limited.request_count(), 1, "uploads are not replayed");
    Ok(())
}

#[tokio::test]
async fn transcription_responses_are_capped_at_256_kib() -> TestResult {
    let huge = vec![b' '; MAX_TRANSCRIPTION_RESPONSE_BYTES + 1];
    let server = MockServer::always(MockResponse::bytes(200, "application/json", huge)).await?;
    let err = code_of(transcribe_speech(&speech_config(&server), &known_wav(&[1, 2])).await)?;
    assert_eq!(err.code, ErrorCode::ProviderRequestFailed);
    Ok(())
}
