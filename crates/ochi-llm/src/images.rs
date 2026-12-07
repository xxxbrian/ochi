//! Native OpenAI-compatible Images API (`/images/generations` & `/images/edits`).
//!
//! Validates model-specific size/quality/format constraints, supports reference
//! image edits (up to 8 images <= 32 MiB each), decodes `b64_json` or downloads
//! signed output URLs without forwarding provider credentials, and extracts
//! verified PNG/JPEG/WebP dimensions from header bytes.

use std::sync::OnceLock;

use base64::Engine;
use futures_util::StreamExt;
use ochi_protocol::domain::TokenUsage;
use ochi_protocol::i18n::{ErrorCode, ErrorParam, ErrorParams};
use regex::Regex;
use reqwest::multipart;
use serde::Deserialize;
use serde_json::{Map, Value};
use url::Url;

use crate::config::{ProviderConfig, USER_AGENT};
use crate::error::classify_transport_error;
use crate::protocol::build_json_headers;
use crate::protocol::read_bounded_body;
use crate::trace::{TraceContext, TraceRecorder};

/// Maximum generated image byte length (50 MiB).
pub const MAX_GENERATED_IMAGE_BYTES: usize = 50 << 20;

/// Maximum individual reference image byte length (32 MiB).
pub const MAX_REFERENCE_IMAGE_BYTES: usize = 32 << 20;

/// Maximum number of reference images accepted per `/images/edits` request.
pub const MAX_REFERENCE_IMAGES: usize = 8;

/// Input reference image for `/images/edits`.
#[derive(Debug, Clone)]
pub struct ImageInput {
    pub name: String,
    pub mime_type: String,
    pub data: Vec<u8>,
}

/// Request options for [`generate_image`].
#[derive(Debug, Clone, Default)]
pub struct ImageOptions {
    pub prompt: String,
    pub size: Option<String>,
    pub quality: Option<String>,
    pub output_format: Option<String>,
    pub background: Option<String>,
    pub images: Vec<ImageInput>,
}

/// Verified image output returned by [`generate_image`].
#[derive(Debug, Clone)]
pub struct GeneratedImage {
    pub data: Vec<u8>,
    pub mime_type: String,
    pub extension: String,
    pub width: u32,
    pub height: u32,
    pub revised_prompt: Option<String>,
    pub size: Option<String>,
    pub quality: Option<String>,
    pub usage: Option<TokenUsage>,
}

/// Typed error returned by [`generate_image`].
#[derive(Debug, thiserror::Error)]
#[error("{message}")]
pub struct ImageError {
    pub code: ErrorCode,
    pub params: Option<ErrorParams>,
    pub message: String,
    /// `true` for local request validation errors and known provider rejections.
    pub definite_failure: bool,
    #[source]
    pub source: Option<Box<dyn std::error::Error + Send + Sync>>,
}

impl ImageError {
    /// Formats a diagnostic without provider-controlled response text.
    pub fn display_message(&self) -> String {
        if self.code == ErrorCode::ImageProviderHttpError {
            self.code
                .format(ochi_protocol::i18n::Locale::En, self.params.as_ref())
        } else {
            self.message.clone()
        }
    }

    fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            params: None,
            message: message.into(),
            definite_failure: true,
            source: None,
        }
    }

    fn uncertain(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            params: None,
            message: message.into(),
            definite_failure: false,
            source: None,
        }
    }

    fn with_params(
        code: ErrorCode,
        params: ErrorParams,
        message: impl Into<String>,
        definite_failure: bool,
    ) -> Self {
        Self {
            code,
            params: Some(params),
            message: message.into(),
            definite_failure,
            source: None,
        }
    }

    fn with_source(mut self, src: impl std::error::Error + Send + Sync + 'static) -> Self {
        self.source = Some(Box::new(src));
        self
    }
}

/// Validates generic image generation options independent of model family.
pub fn validate_image_options(options: &ImageOptions) -> Result<(), ImageError> {
    if let Some(size) = options.size.as_deref()
        && !size.is_empty()
        && size != "auto"
    {
        let (w, h) = parse_dimensions(size).ok_or_else(|| {
            ImageError::new(
                ErrorCode::ProviderConfigurationInvalid,
                "invalid image size format (expected WxH or auto)",
            )
        })?;
        if w > 8192 || h > 8192 || u64::from(w) * u64::from(h) > 32 * 1024 * 1024 {
            return Err(ImageError::new(
                ErrorCode::ProviderConfigurationInvalid,
                "requested image dimensions exceed limit",
            ));
        }
    }

    if let Some(quality) = options.quality.as_deref()
        && !quality.is_empty()
        && !matches!(
            quality,
            "auto" | "low" | "medium" | "high" | "xhigh" | "max" | "standard" | "hd"
        )
    {
        return Err(ImageError::new(
            ErrorCode::ProviderConfigurationInvalid,
            "invalid image quality option",
        ));
    }

    if let Some(fmt) = options.output_format.as_deref()
        && !fmt.is_empty()
        && !matches!(fmt, "png" | "jpeg" | "webp")
    {
        return Err(ImageError::new(
            ErrorCode::ProviderConfigurationInvalid,
            "invalid image output_format option",
        ));
    }

    if let Some(bg) = options.background.as_deref()
        && !bg.is_empty()
        && !matches!(bg, "auto" | "opaque" | "transparent")
    {
        return Err(ImageError::new(
            ErrorCode::ProviderConfigurationInvalid,
            "invalid image background option",
        ));
    }

    if options.output_format.as_deref() == Some("jpeg")
        && options.background.as_deref() == Some("transparent")
    {
        return Err(ImageError::new(
            ErrorCode::ProviderConfigurationInvalid,
            "JPEG does not support transparent backgrounds",
        ));
    }

    Ok(())
}

/// Validates model-specific constraints (e.g. `gpt-image-2` & `dall-e-*`).
pub fn validate_image_model_options(model: &str, options: &ImageOptions) -> Result<(), ImageError> {
    validate_image_options(options)?;
    let id = image_model_id(model);

    if id == "gpt-image-2" {
        if let Some(q) = options.quality.as_deref()
            && matches!(q, "xhigh" | "max" | "standard" | "hd")
        {
            return Err(ImageError::new(
                ErrorCode::ProviderConfigurationInvalid,
                "gpt-image-2 supports only auto/low/medium/high quality",
            ));
        }
        if let Some(size) = options.size.as_deref()
            && let Some((w, h)) = parse_dimensions(size)
        {
            let area = u64::from(w) * u64::from(h);
            if !w.is_multiple_of(16)
                || !h.is_multiple_of(16)
                || w > 3840
                || h > 3840
                || w > h.saturating_mul(3)
                || h > w.saturating_mul(3)
                || !(655_360..=8_294_400).contains(&area)
            {
                return Err(ImageError::new(
                    ErrorCode::ProviderConfigurationInvalid,
                    "invalid dimensions for gpt-image-2",
                ));
            }
        }
    }

    if id.starts_with("dall-e-") {
        if options
            .output_format
            .as_deref()
            .is_some_and(|f| !f.is_empty() && f != "png")
            || options
                .background
                .as_deref()
                .is_some_and(|b| !b.is_empty() && b != "auto" && b != "opaque")
        {
            return Err(ImageError::new(
                ErrorCode::ProviderConfigurationInvalid,
                "DALL-E models support only opaque PNG output",
            ));
        }
        if id == "dall-e-3" && !options.images.is_empty() {
            return Err(ImageError::new(
                ErrorCode::ProviderConfigurationInvalid,
                "dall-e-3 does not support reference image edits",
            ));
        }
    }

    Ok(())
}

/// Calls `/images/generations` (or `/images/edits` when `options.images` is non-empty).
///
/// Never auto-retries billable image creation on timeout or 5xx responses.
pub async fn generate_image(
    config: &ProviderConfig,
    options: &ImageOptions,
    trace_ctx: TraceContext,
) -> Result<GeneratedImage, ImageError> {
    prepare_image_request(config, options)?
        .send(trace_ctx)
        .await
}

/// A validated image POST that has yet to cross the provider boundary.
pub struct PreparedImageRequest<'a> {
    config: &'a ProviderConfig,
    client: reqwest::Client,
    request: reqwest::Request,
}

impl std::fmt::Debug for PreparedImageRequest<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PreparedImageRequest")
            .finish_non_exhaustive()
    }
}

/// Validates options and builds the request without contacting the provider.
pub fn prepare_image_request<'a>(
    config: &'a ProviderConfig,
    options: &ImageOptions,
) -> Result<PreparedImageRequest<'a>, ImageError> {
    if config.normalized_base_url().is_empty()
        || config.remote_model.trim().is_empty()
        || (config.api_key.is_empty() && !config.allow_no_key)
    {
        return Err(ImageError::new(
            ErrorCode::ImageModelUnconfigured,
            "image provider URL, model, and API key are required",
        ));
    }
    let prompt = options.prompt.trim();
    if prompt.is_empty() || prompt.chars().count() > 32_000 {
        return Err(ImageError::new(
            ErrorCode::ProviderConfigurationInvalid,
            "image prompt must be between 1 and 32000 characters",
        ));
    }
    validate_image_model_options(&config.remote_model, options)?;

    let is_dalle = image_model_id(&config.remote_model).starts_with("dall-e-");
    let mut fields: Vec<(&str, String)> = vec![
        ("model", config.remote_model.clone()),
        ("prompt", prompt.to_owned()),
    ];
    if let Some(s) = options.size.as_deref().filter(|s| !s.is_empty()) {
        fields.push(("size", s.to_owned()));
    }
    if let Some(q) = options.quality.as_deref().filter(|s| !s.is_empty()) {
        fields.push(("quality", q.to_owned()));
    }
    if is_dalle {
        fields.push(("response_format", "b64_json".to_owned()));
    } else {
        if let Some(f) = options.output_format.as_deref().filter(|s| !s.is_empty()) {
            fields.push(("output_format", f.to_owned()));
        }
        if let Some(b) = options.background.as_deref().filter(|s| !s.is_empty()) {
            fields.push(("background", b.to_owned()));
        }
    }

    // Following a redirect or retrying a POST could submit another billable request.
    let client = reqwest::Client::builder()
        .timeout(config.timeout())
        .user_agent(USER_AGENT)
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .build()
        .map_err(|err| {
            ImageError::new(
                ErrorCode::ProviderConfigurationInvalid,
                "failed to build image HTTP client",
            )
            .with_source(err)
        })?;
    let mut headers = build_json_headers(config, "application/json").map_err(|err| {
        ImageError::new(
            ErrorCode::ProviderConfigurationInvalid,
            "invalid provider headers",
        )
        .with_source(err)
    })?;
    let base_url = config.normalized_base_url();
    let request = if options.images.is_empty() {
        let mut obj = Map::new();
        obj.insert("n".to_owned(), Value::from(1));
        for (k, v) in fields {
            obj.insert(k.to_owned(), Value::String(v));
        }
        let payload = serde_json::to_vec(&Value::Object(obj)).map_err(|err| {
            ImageError::new(
                ErrorCode::ProviderConfigurationInvalid,
                "failed to serialize image generation request",
            )
            .with_source(err)
        })?;
        client
            .post(format!("{base_url}/images/generations"))
            .headers(headers)
            .body(payload)
    } else {
        if options.images.len() > MAX_REFERENCE_IMAGES {
            return Err(ImageError::new(
                ErrorCode::ProviderConfigurationInvalid,
                "too many reference images (maximum 8)",
            ));
        }
        let mut form = multipart::Form::new().text("n", "1");
        for (k, v) in fields {
            form = form.text(k.to_owned(), v);
        }
        for (idx, input) in options.images.iter().enumerate() {
            if input.data.len() > MAX_REFERENCE_IMAGE_BYTES {
                return Err(ImageError::new(
                    ErrorCode::ProviderConfigurationInvalid,
                    "reference image exceeds 32 MiB limit",
                ));
            }
            let (mime, ext, _, _) = inspect_image_bytes(&input.data)?;
            let field_name = if is_dalle { "image" } else { "image[]" };
            let part = multipart::Part::bytes(input.data.clone())
                .file_name(format!("reference-{}.{ext}", idx + 1))
                .mime_str(mime)
                .map_err(|err| {
                    ImageError::new(
                        ErrorCode::ProviderConfigurationInvalid,
                        "invalid reference image MIME type",
                    )
                    .with_source(err)
                })?;
            form = form.part(field_name, part);
        }

        // Let reqwest set the multipart boundary Content-Type.
        headers.remove(http::header::CONTENT_TYPE);
        client
            .post(format!("{base_url}/images/edits"))
            .headers(headers)
            .multipart(form)
    };
    let request = request.build().map_err(|err| {
        ImageError::new(
            ErrorCode::ProviderConfigurationInvalid,
            "failed to build image request",
        )
        .with_source(err)
    })?;
    if !matches!(request.url().scheme(), "http" | "https") || request.url().host_str().is_none() {
        return Err(ImageError::new(
            ErrorCode::ProviderConfigurationInvalid,
            "image provider URL must use HTTP or HTTPS",
        ));
    }
    Ok(PreparedImageRequest {
        config,
        client,
        request,
    })
}

impl PreparedImageRequest<'_> {
    /// Sends the prepared POST once and reads its result.
    pub async fn send(self, mut trace_ctx: TraceContext) -> Result<GeneratedImage, ImageError> {
        let Self {
            config,
            client,
            request,
        } = self;
        if trace_ctx.purpose.is_empty() {
            "image".clone_into(&mut trace_ctx.purpose);
        }
        let mut trace = TraceRecorder::start(
            config,
            &trace_ctx,
            "POST",
            request.url().as_str(),
            request.headers(),
            request.body().and_then(reqwest::Body::as_bytes),
        );
        let resp = match client.execute(request).await {
            Ok(resp) => resp,
            Err(err) => {
                let model_err = classify_transport_error(err);
                if let Some(t) = trace.take() {
                    t.finish(None, Some(&model_err));
                }
                return Err(ImageError::uncertain(
                    ErrorCode::ProviderConnectionFailed,
                    "failed to connect to image provider",
                ));
            }
        };
        decode_image_response(config, resp, trace, &trace_ctx).await
    }
}

async fn decode_image_response(
    config: &ProviderConfig,
    resp: reqwest::Response,
    mut trace: Option<TraceRecorder>,
    trace_ctx: &TraceContext,
) -> Result<GeneratedImage, ImageError> {
    let status = resp.status().as_u16();
    let resp_headers = resp.headers().clone();
    let content_length = resp.content_length();
    if let Some(ref mut t) = trace {
        t.record_response_headers(status, &resp_headers, content_length);
    }

    if !(200..300).contains(&status) {
        // The status already decides the error; a cut-off body only loses its message.
        let (err_bytes, _) = read_bounded_body(resp, 8192, trace.as_mut()).await;
        if let Some(t) = trace.take() {
            t.finish(None, None);
        }
        let definite = matches!(status, 400 | 401 | 403 | 404 | 405 | 413 | 415 | 422 | 429);
        let mut params = ErrorParams::new();
        params.insert("status".to_owned(), ErrorParam::from(status));
        let upstream_msg = serde_json::from_slice::<Value>(&err_bytes)
            .ok()
            .and_then(|v| {
                v.get("error")
                    .and_then(|e| e.get("message"))
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
            })
            .unwrap_or_default();
        return Err(ImageError::with_params(
            ErrorCode::ImageProviderHttpError,
            params,
            format!("image provider returned HTTP {status}: {upstream_msg}"),
            definite,
        ));
    }

    let max_json_bytes = MAX_GENERATED_IMAGE_BYTES * 4 / 3 + (1 << 20);
    let (body_bytes, read_error) = read_bounded_body(resp, max_json_bytes, trace.as_mut()).await;
    if let Some(err) = read_error {
        if let Some(mut t) = trace {
            t.record_read_error(&err.to_string());
            t.finish(None, None);
        }
        return Err(ImageError::uncertain(
            ErrorCode::ProviderRequestFailed,
            "image provider response was interrupted",
        )
        .with_source(err));
    }
    if let Some(ref mut t) = trace {
        t.record_eof();
    }

    let parsed: ImageApiResponse = serde_json::from_slice(&body_bytes).map_err(|err| {
        if let Some(t) = trace.take() {
            t.finish(None, None);
        }
        ImageError::uncertain(
            ErrorCode::ProviderRequestFailed,
            "image provider returned invalid JSON response",
        )
        .with_source(err)
    })?;

    let usage = parsed.usage.map(|u| TokenUsage {
        input_tokens: u.input,
        output_tokens: u.output,
        total_tokens: u.total,
        cached_tokens: None,
        reasoning_tokens: None,
    });

    if let Some(t) = trace.take() {
        t.finish(usage.as_ref(), None);
    }

    let Some(first) = parsed.data.into_iter().next() else {
        return Err(ImageError::uncertain(
            ErrorCode::ProviderRequestFailed,
            "image provider response contained no image data",
        ));
    };

    let bytes = if let Some(b64) = first.b64_json.as_deref().filter(|s| !s.is_empty()) {
        if b64.len() / 4 * 3 > MAX_GENERATED_IMAGE_BYTES + 4 {
            return Err(ImageError::uncertain(
                ErrorCode::ProviderRequestFailed,
                "generated image exceeds 50 MiB limit",
            ));
        }
        base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|err| {
                ImageError::uncertain(
                    ErrorCode::ProviderRequestFailed,
                    "failed to decode base64 image payload",
                )
                .with_source(err)
            })?
    } else if let Some(location) = first.url.as_deref().filter(|s| !s.is_empty()) {
        let client = config.build_http_client().map_err(|err| {
            ImageError::uncertain(
                ErrorCode::ProviderConfigurationInvalid,
                "failed to build image download HTTP client",
            )
            .with_source(err)
        })?;
        download_generated_image(&client, location, config, trace_ctx).await?
    } else {
        return Err(ImageError::uncertain(
            ErrorCode::ProviderRequestFailed,
            "image response missing both b64_json and url",
        ));
    };

    let (mime, ext, width, height) = inspect_image_bytes(&bytes).map_err(|mut err| {
        err.definite_failure = false;
        err
    })?;
    Ok(GeneratedImage {
        data: bytes,
        mime_type: mime.to_owned(),
        extension: ext.to_owned(),
        width,
        height,
        revised_prompt: first.revised_prompt,
        size: parsed.size,
        quality: parsed.quality,
        usage,
    })
}

async fn download_generated_image(
    client: &reqwest::Client,
    location: &str,
    config: &ProviderConfig,
    parent_trace: &TraceContext,
) -> Result<Vec<u8>, ImageError> {
    let parsed = Url::parse(location).map_err(|err| {
        ImageError::uncertain(
            ErrorCode::ProviderRequestFailed,
            "invalid image download URL",
        )
        .with_source(err)
    })?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err(ImageError::uncertain(
            ErrorCode::ProviderRequestFailed,
            "image download URL must be http(s) without embedded credentials",
        ));
    }

    let mut dl_trace_ctx = parent_trace.clone();
    "image_download".clone_into(&mut dl_trace_ctx.purpose);
    let mut headers = http::HeaderMap::new();
    headers.insert(
        http::header::USER_AGENT,
        http::HeaderValue::from_static(USER_AGENT),
    );
    // Image download host receives NO provider API key or custom auth headers.
    let mut trace = TraceRecorder::start(config, &dl_trace_ctx, "GET", location, &headers, None);

    let resp = client
        .get(location)
        .headers(headers)
        .send()
        .await
        .map_err(|err| {
            let model_err = classify_transport_error(err);
            if let Some(t) = trace.take() {
                t.finish(None, Some(&model_err));
            }
            ImageError::uncertain(ErrorCode::ProviderConnectionFailed, "image download failed")
        })?;

    let status = resp.status().as_u16();
    if let Some(ref mut t) = trace {
        t.record_response_headers(status, resp.headers(), resp.content_length());
    }
    if status != 200 {
        if let Some(t) = trace.take() {
            t.finish(None, None);
        }
        return Err(ImageError::uncertain(
            ErrorCode::ProviderRequestFailed,
            format!("image download returned HTTP {status}"),
        ));
    }

    let mut out = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk_res) = stream.next().await {
        let chunk = chunk_res.map_err(|err| {
            if let Some(t) = trace.take() {
                t.finish(None, None);
            }
            ImageError::uncertain(
                ErrorCode::ProviderConnectionFailed,
                "image download interrupted",
            )
            .with_source(err)
        })?;
        if let Some(ref mut t) = trace {
            t.record_chunk(&chunk);
        }
        if out.len().saturating_add(chunk.len()) > MAX_GENERATED_IMAGE_BYTES {
            if let Some(t) = trace.take() {
                t.finish(None, None);
            }
            return Err(ImageError::uncertain(
                ErrorCode::ProviderRequestFailed,
                "downloaded image exceeds 50 MiB limit",
            ));
        }
        out.extend_from_slice(&chunk);
    }

    if let Some(mut t) = trace {
        t.record_eof();
        t.finish(None, None);
    }
    Ok(out)
}

/// Inspects PNG, JPEG, or WebP header bytes and returns `(mime, ext, width, height)`.
pub fn inspect_image_bytes(
    data: &[u8],
) -> Result<(&'static str, &'static str, u32, u32), ImageError> {
    if data.is_empty() || data.len() > MAX_GENERATED_IMAGE_BYTES {
        return Err(ImageError::new(
            ErrorCode::ProviderRequestFailed,
            "image data is empty or exceeds size limit",
        ));
    }

    // PNG: 8-byte signature + IHDR chunk (width at 16..20, height at 20..24)
    if data.len() >= 24 && &data[0..8] == b"\x89PNG\r\n\x1a\n" && &data[12..16] == b"IHDR" {
        let width = u32::from_be_bytes([data[16], data[17], data[18], data[19]]);
        let height = u32::from_be_bytes([data[20], data[21], data[22], data[23]]);
        if width > 0 && height > 0 {
            return Ok(("image/png", "png", width, height));
        }
    }

    // WebP: RIFF....WEBP + VP8X / VP8  / VP8L
    if data.len() >= 30 && &data[0..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        let dims = match &data[12..16] {
            b"VP8X" => {
                let w = 1
                    + u32::from(data[24])
                    + (u32::from(data[25]) << 8)
                    + (u32::from(data[26]) << 16);
                let h = 1
                    + u32::from(data[27])
                    + (u32::from(data[28]) << 8)
                    + (u32::from(data[29]) << 16);
                Some((w, h))
            }
            b"VP8 " if &data[23..26] == b"\x9d\x01\x2a" => {
                let w = u32::from(u16::from_le_bytes([data[26], data[27]]) & 0x3fff);
                let h = u32::from(u16::from_le_bytes([data[28], data[29]]) & 0x3fff);
                Some((w, h))
            }
            b"VP8L" if data[20] == 0x2f => {
                let bits = u32::from_le_bytes([data[21], data[22], data[23], data[24]]);
                let w = (bits & 0x3fff) + 1;
                let h = ((bits >> 14) & 0x3fff) + 1;
                Some((w, h))
            }
            _ => None,
        };
        if let Some((w, h)) = dims
            && w > 0
            && h > 0
        {
            return Ok(("image/webp", "webp", w, h));
        }
    }

    // JPEG: SOI (FF D8) + scan SOF0..SOF3/SOF5..SOF7/SOF9..SOF11/SOF13..SOF15 markers
    if data.len() >= 4
        && data[0] == 0xff
        && data[1] == 0xd8
        && let Some((w, h)) = parse_jpeg_dimensions(data)
    {
        return Ok(("image/jpeg", "jpeg", w, h));
    }

    Err(ImageError::new(
        ErrorCode::ProviderRequestFailed,
        "unsupported or corrupt image format (expected PNG, JPEG, or WebP)",
    ))
}

fn parse_jpeg_dimensions(data: &[u8]) -> Option<(u32, u32)> {
    let mut i = 2usize;
    while i + 4 <= data.len() {
        if data[i] != 0xff {
            i += 1;
            continue;
        }
        while i < data.len() && data[i] == 0xff {
            i += 1;
        }
        if i >= data.len() {
            break;
        }
        let marker = data[i];
        i += 1;
        // Standalone markers (TEM, RST0..RST7, SOI, EOI)
        if marker == 0x01 || (0xd0..=0xd9).contains(&marker) {
            if marker == 0xd9 {
                break;
            }
            continue;
        }
        if i + 2 > data.len() {
            break;
        }
        let seg_len = usize::from(u16::from_be_bytes([data[i], data[i + 1]]));
        if seg_len < 2 || i + seg_len > data.len() {
            break;
        }
        let is_sof = matches!(
            marker,
            0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf
        );
        if is_sof && seg_len >= 7 {
            let h = u32::from(u16::from_be_bytes([data[i + 3], data[i + 4]]));
            let w = u32::from(u16::from_be_bytes([data[i + 5], data[i + 6]]));
            if w > 0 && h > 0 {
                return Some((w, h));
            }
            return None;
        }
        i += seg_len;
    }
    None
}

fn image_model_id(name: &str) -> String {
    let lower = name.to_ascii_lowercase();
    lower.rsplit('/').next().unwrap_or(&lower).to_owned()
}

fn parse_dimensions(raw: &str) -> Option<(u32, u32)> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(
        || match Regex::new(r"^([1-9][0-9]{1,4})x([1-9][0-9]{1,4})$") {
            Ok(r) => r,
            Err(_) => Regex::new("$^").unwrap_or_else(|_| unreachable!()),
        },
    );
    let caps = re.captures(raw)?;
    let w = caps.get(1)?.as_str().parse::<u32>().ok()?;
    let h = caps.get(2)?.as_str().parse::<u32>().ok()?;
    Some((w, h))
}

#[derive(Deserialize)]
struct ImageApiResponse {
    #[serde(default)]
    data: Vec<ImageApiData>,
    #[serde(default)]
    size: Option<String>,
    #[serde(default)]
    quality: Option<String>,
    #[serde(default)]
    usage: Option<ImageApiUsage>,
}

#[derive(Deserialize)]
struct ImageApiData {
    #[serde(default)]
    b64_json: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    revised_prompt: Option<String>,
}

#[derive(Deserialize)]
struct ImageApiUsage {
    #[serde(default, rename = "input_tokens")]
    input: Option<u64>,
    #[serde(default, rename = "output_tokens")]
    output: Option<u64>,
    #[serde(default, rename = "total_tokens")]
    total: Option<u64>,
}
