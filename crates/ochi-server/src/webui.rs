//! Embedded NSH Web static assets (`rust-embed` behind optional `embed-web` feature)
//! with precompressed `.br`/`.gz` negotiation and SPA `index.html` fallback.

#[cfg(feature = "embed-web")]
use axum::body::Body;
#[cfg(not(feature = "embed-web"))]
use axum::http::HeaderValue;
use axum::http::header::{
    ACCEPT_ENCODING, CACHE_CONTROL, CONTENT_ENCODING, CONTENT_TYPE, VARY, X_CONTENT_TYPE_OPTIONS,
};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};

/// `true` when the Web SPA bundle was compiled into this binary via `--features embed-web`.
pub const EMBEDDED_WEB: bool = cfg!(feature = "embed-web");

#[cfg(feature = "embed-web")]
#[derive(rust_embed::RustEmbed)]
#[folder = "../../web/dist"]
struct EmbeddedAssets;

/// Axum fallback handler serving embedded static assets when `embed-web` is enabled,
/// or a clean 404 development notice when disabled.
pub async fn web_fallback(method: Method, uri: Uri, headers: HeaderMap) -> Response {
    if method != Method::GET && method != Method::HEAD {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }

    let path = uri.path();
    if path == "/api" || path.starts_with("/api/") {
        return StatusCode::NOT_FOUND.into_response();
    }

    serve_embedded(path, &headers)
}

#[cfg(feature = "embed-web")]
fn serve_embedded(raw_path: &str, req_headers: &HeaderMap) -> Response {
    let trimmed = raw_path.trim_start_matches('/');
    let clean = normalize_asset_path(trimmed);

    if !clean.is_empty() && clean != "index.html" {
        if let Some(resp) = try_serve_asset(&clean, req_headers) {
            return resp;
        }
        // Never serve HTML for a missing hashed asset chunk or file with an extension.
        if clean.starts_with("assets/") || clean.rsplit('/').next().is_some_and(|s| s.contains('.'))
        {
            return StatusCode::NOT_FOUND.into_response();
        }
    }

    try_serve_asset("index.html", req_headers)
        .unwrap_or_else(|| StatusCode::NOT_FOUND.into_response())
}

#[cfg(feature = "embed-web")]
fn try_serve_asset(asset_path: &str, req_headers: &HeaderMap) -> Option<Response> {
    let accept_enc = req_headers
        .get(ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");

    let (bytes, encoding) = if accepts_encoding(accept_enc, "br")
        && let Some(file) = EmbeddedAssets::get(&format!("{asset_path}.br"))
    {
        (file.data.into_owned(), Some("br"))
    } else if accepts_encoding(accept_enc, "gzip")
        && let Some(file) = EmbeddedAssets::get(&format!("{asset_path}.gz"))
    {
        (file.data.into_owned(), Some("gzip"))
    } else if let Some(file) = EmbeddedAssets::get(asset_path) {
        (file.data.into_owned(), None)
    } else {
        return None;
    };

    let content_type = asset_content_type(asset_path);
    let cache_control = if asset_path.starts_with("assets/") {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    };

    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, content_type.as_ref())
        .header(CACHE_CONTROL, cache_control)
        .header(X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(VARY, "Accept-Encoding");

    if let Some(enc) = encoding {
        builder = builder.header(CONTENT_ENCODING, enc);
    }

    builder.body(Body::from(bytes)).ok()
}

#[cfg(not(feature = "embed-web"))]
fn serve_embedded(_raw_path: &str, _req_headers: &HeaderMap) -> Response {
    let mut resp = (
        StatusCode::NOT_FOUND,
        "Ochi Web UI is not embedded in this development build. Rebuild with --features embed-web or run the Vite/NSH dev server.",
    )
        .into_response();
    let headers = resp.headers_mut();
    headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    let _ = (ACCEPT_ENCODING, CONTENT_ENCODING, VARY);
    resp
}

#[cfg(feature = "embed-web")]
fn normalize_asset_path(raw: &str) -> String {
    let mut parts = Vec::new();
    for seg in raw.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                let _ = parts.pop();
            }
            other => parts.push(other),
        }
    }
    parts.join("/")
}

#[cfg(any(feature = "embed-web", test))]
fn asset_content_type(asset_path: &str) -> std::borrow::Cow<'static, str> {
    if asset_path
        .rsplit('.')
        .next()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("wasm"))
    {
        return std::borrow::Cow::Borrowed("application/wasm");
    }
    if asset_path
        .rsplit('.')
        .next()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("mjs") || ext.eq_ignore_ascii_case("js"))
    {
        return std::borrow::Cow::Borrowed("text/javascript; charset=utf-8");
    }
    if asset_path
        .rsplit('.')
        .next()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("css"))
    {
        return std::borrow::Cow::Borrowed("text/css; charset=utf-8");
    }
    let guessed = mime_guess::from_path(asset_path).first_or_octet_stream();
    std::borrow::Cow::Owned(guessed.essence_str().to_owned())
}

#[cfg(any(feature = "embed-web", test))]
fn accepts_encoding(header: &str, target: &str) -> bool {
    header.split(',').any(|entry| {
        let mut parts = entry.split(';');
        let name = parts.next().unwrap_or("").trim();
        if !name.eq_ignore_ascii_case(target) {
            return false;
        }
        // Reject explicit q=0.
        !parts.any(|p| p.trim().eq_ignore_ascii_case("q=0"))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn web_asset_mime_types_are_accurate() {
        assert_eq!(asset_content_type("app.wasm"), "application/wasm");
        assert_eq!(
            asset_content_type("assets/main.js"),
            "text/javascript; charset=utf-8"
        );
        assert_eq!(
            asset_content_type("assets/main.mjs"),
            "text/javascript; charset=utf-8"
        );
        assert_eq!(
            asset_content_type("assets/main.css"),
            "text/css; charset=utf-8"
        );
        assert_eq!(asset_content_type("index.html"), "text/html");
        assert!(accepts_encoding("gzip, deflate, br", "br"));
        assert!(!accepts_encoding("br;q=0, gzip", "br"));
        assert!(accepts_encoding("br;q=0, gzip", "gzip"));
    }
}
