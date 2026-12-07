//! Server-side web search adapters (`Exa`, `Brave`, `SearXNG`) with bounded timeouts,
//! redirect refusal, public URL sanitization, and normalized result formatting.

use std::collections::HashSet;
use std::fmt;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::LazyLock;
use std::time::Duration;

use futures_util::StreamExt;
use ochi_protocol::i18n::{ErrorCode, ErrorParams};
use regex::Regex;
use reqwest::redirect::Policy;
use serde::{Deserialize, Serialize};
use url::Url;

use crate::config::server_user_agent;

const MAX_SEARCH_BODY_BYTES: usize = 2 << 20;
const MAX_QUERY_CHARS: usize = 600;
const MAX_QUERY_WORDS: usize = 75;
const MAX_URL_LEN: usize = 4096;

#[allow(clippy::expect_used)]
static HTML_TAGS_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"<[^>]*>").unwrap_or_else(|_| unreachable!("static regex is valid"))
});

/// Supported server-side web search providers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SearchProvider {
    #[default]
    Exa,
    Brave,
    Searxng,
}

impl SearchProvider {
    /// Returns the default API base URL for this provider, if one exists.
    pub const fn default_base_url(self) -> &'static str {
        match self {
            Self::Exa => "https://api.exa.ai",
            Self::Brave => "https://api.search.brave.com/res/v1",
            Self::Searxng => "",
        }
    }

    /// Returns the wire/provider string identifier.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Exa => "exa",
            Self::Brave => "brave",
            Self::Searxng => "searxng",
        }
    }
}

/// Administrator-configured server-side web search settings.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchConfig {
    pub enabled: bool,
    pub provider: SearchProvider,
    pub base_url: String,
    /// Upstream API credential; omitted from serialization and redacted in `Debug`.
    #[serde(skip_serializing, default)]
    pub api_key: String,
    pub max_results: usize,
    pub timeout_seconds: u64,
}

impl Default for SearchConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            provider: SearchProvider::Exa,
            base_url: SearchProvider::Exa.default_base_url().to_owned(),
            api_key: String::new(),
            max_results: 6,
            timeout_seconds: 20,
        }
    }
}

impl fmt::Debug for SearchConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SearchConfig")
            .field("enabled", &self.enabled)
            .field("provider", &self.provider)
            .field("base_url", &self.base_url)
            .field(
                "api_key",
                &if self.api_key.is_empty() {
                    "<empty>"
                } else {
                    "<redacted>"
                },
            )
            .field("max_results", &self.max_results)
            .field("timeout_seconds", &self.timeout_seconds)
            .finish()
    }
}

/// Normalized public web search result returned to the model and clients.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchResult {
    pub title: String,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub published_at: Option<String>,
}

/// Normalized web search response envelope.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchResponse {
    pub query: String,
    pub provider: SearchProvider,
    pub count: usize,
    pub results: Vec<SearchResult>,
}

/// Structured, secret-safe error returned by [`search`] and [`validate_config`].
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SearchError {
    #[error("web search is not enabled")]
    Disabled,
    #[error("web search base URL is invalid")]
    InvalidUrl,
    #[error("web search base URL is required")]
    UrlRequired,
    #[error("web search API key is required")]
    ApiKeyRequired,
    #[error("web search API key is invalid")]
    ApiKeyInvalid,
    #[error("web search result limit must be between 1 and 20")]
    ResultLimitInvalid,
    #[error("web search timeout must be between 3 and 60 seconds")]
    TimeoutInvalid,
    #[error("web search query is invalid or too long")]
    QueryInvalid,
    #[error("requested result count cannot be negative")]
    ResultCountInvalid,
    #[error("web search upstream credentials were rejected")]
    AuthFailed,
    #[error("web search upstream quota is exhausted")]
    QuotaExhausted,
    #[error("web search upstream rate limit exceeded")]
    RateLimited,
    #[error("web search upstream returned HTTP {status}")]
    HttpStatus { status: u16 },
    #[error("web search upstream redirect refused")]
    RedirectRefused,
    #[error("web search response exceeded size limit")]
    ResponseTooLarge,
    #[error("web search upstream returned an invalid response")]
    ResponseInvalid,
    #[error("web search request timed out")]
    Timeout,
    #[error("web search request failed")]
    Transport,
}

impl SearchError {
    /// Maps this error onto a public [`ErrorCode`].
    pub const fn error_code(&self) -> ErrorCode {
        match self {
            Self::Disabled => ErrorCode::SearchDisabled,
            Self::InvalidUrl
            | Self::UrlRequired
            | Self::ApiKeyRequired
            | Self::ApiKeyInvalid
            | Self::ResultLimitInvalid
            | Self::TimeoutInvalid
            | Self::ResultCountInvalid => ErrorCode::BadRequest,
            Self::QueryInvalid => ErrorCode::SearchTooLong,
            Self::RateLimited => ErrorCode::RateLimited,
            Self::Timeout => ErrorCode::RunTimeout,
            Self::HttpStatus { .. } => ErrorCode::SearchHttpError,
            Self::ResponseInvalid => ErrorCode::SearchResponseInvalid,
            Self::Transport => ErrorCode::ProviderConnectionFailed,
            Self::AuthFailed
            | Self::QuotaExhausted
            | Self::RedirectRefused
            | Self::ResponseTooLarge => ErrorCode::ProviderRequestFailed,
        }
    }

    /// Supplies the status only for an error that came with an HTTP response.
    pub fn error_params(&self) -> Option<ErrorParams> {
        match self {
            Self::HttpStatus { status } => {
                Some(ErrorParams::from([("status".to_owned(), (*status).into())]))
            }
            _ => None,
        }
    }
}

/// Validates a [`SearchConfig`] without leaking secrets or making network requests.
pub fn validate_config(config: &SearchConfig) -> Result<(), SearchError> {
    if !(1..=20).contains(&config.max_results) {
        return Err(SearchError::ResultLimitInvalid);
    }
    if !(3..=60).contains(&config.timeout_seconds) {
        return Err(SearchError::TimeoutInvalid);
    }
    if !config.base_url.is_empty() {
        validate_base_url(&config.base_url)?;
    }
    if config.enabled && config.base_url.is_empty() {
        return Err(SearchError::UrlRequired);
    }
    if config.enabled
        && config.provider != SearchProvider::Searxng
        && config.api_key.trim().is_empty()
    {
        return Err(SearchError::ApiKeyRequired);
    }
    if config.api_key.contains(['\r', '\n']) || config.api_key.len() > 4096 {
        return Err(SearchError::ApiKeyInvalid);
    }
    Ok(())
}

fn validate_base_url(raw: &str) -> Result<(), SearchError> {
    if has_empty_port(raw) {
        return Err(SearchError::InvalidUrl);
    }
    let parsed = Url::parse(raw).map_err(|_| SearchError::InvalidUrl)?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str().is_none_or(str::is_empty)
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(SearchError::InvalidUrl);
    }
    Ok(())
}

/// Performs a single bounded web search request against the configured adapter without following redirects.
pub async fn search(
    config: &SearchConfig,
    raw_query: &str,
    limit: Option<usize>,
) -> Result<SearchResponse, SearchError> {
    let query = raw_query.trim().to_owned();
    validate_config(config)?;
    if !config.enabled {
        return Err(SearchError::Disabled);
    }
    if query.is_empty()
        || query.chars().count() > MAX_QUERY_CHARS
        || query.split_whitespace().count() > MAX_QUERY_WORDS
    {
        return Err(SearchError::QueryInvalid);
    }

    let effective_limit = match limit {
        None | Some(0) => config.max_results,
        Some(n) => n.min(config.max_results),
    };

    // Never follow redirects: API credentials must not be forwarded on redirect, even same-host.
    let client = reqwest::Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(config.timeout_seconds))
        .build()
        .map_err(|_| SearchError::Transport)?;

    let base = config.base_url.trim_end_matches('/');
    let mut request = match config.provider {
        SearchProvider::Exa => {
            let body = serde_json::json!({
                "query": query,
                "numResults": effective_limit,
                "type": "auto",
                "contents": { "highlights": true }
            });
            client
                .post(format!("{base}/search"))
                .header("x-api-key", &config.api_key)
                .json(&body)
        }
        SearchProvider::Brave => {
            let mut url =
                Url::parse(&format!("{base}/web/search")).map_err(|_| SearchError::InvalidUrl)?;
            url.query_pairs_mut()
                .append_pair("q", &query)
                .append_pair("count", &effective_limit.to_string());
            client
                .get(url)
                .header("X-Subscription-Token", &config.api_key)
        }
        SearchProvider::Searxng => {
            let mut url =
                Url::parse(&format!("{base}/search")).map_err(|_| SearchError::InvalidUrl)?;
            url.query_pairs_mut()
                .append_pair("q", &query)
                .append_pair("format", "json")
                .append_pair("categories", "general");
            let mut req = client.get(url);
            if !config.api_key.is_empty() {
                req = req.header("Authorization", format!("Bearer {}", config.api_key));
            }
            req
        }
    };

    request = request
        .header("Accept", "application/json")
        .header("User-Agent", server_user_agent());

    let res = request.send().await.map_err(|err| {
        if err.is_timeout() {
            SearchError::Timeout
        } else {
            SearchError::Transport
        }
    })?;

    let status = res.status();
    if status.is_redirection() {
        return Err(SearchError::RedirectRefused);
    }
    if status != reqwest::StatusCode::OK {
        return Err(match status.as_u16() {
            401 | 403 => SearchError::AuthFailed,
            402 => SearchError::QuotaExhausted,
            429 => SearchError::RateLimited,
            code => SearchError::HttpStatus { status: code },
        });
    }

    let mut body = Vec::new();
    let mut stream = res.bytes_stream();
    while let Some(chunk_res) = stream.next().await {
        let chunk = chunk_res.map_err(|err| {
            if err.is_timeout() {
                SearchError::Timeout
            } else {
                SearchError::Transport
            }
        })?;
        if body.len().saturating_add(chunk.len()) > MAX_SEARCH_BODY_BYTES {
            return Err(SearchError::ResponseTooLarge);
        }
        body.extend_from_slice(&chunk);
    }

    let decoded = decode_provider_response(config.provider, &body)
        .map_err(|()| SearchError::ResponseInvalid)?;

    let mut seen = HashSet::new();
    let mut results = Vec::new();
    for mut item in decoded {
        let Some(address) = sanitize_public_url(&item.url) else {
            continue;
        };
        if !seen.insert(address.clone()) {
            continue;
        }
        item.url.clone_from(&address);
        let mut title = plain_text(&item.title, 240);
        if title.is_empty()
            && let Ok(parsed) = Url::parse(&address)
        {
            parsed.host_str().unwrap_or_default().clone_into(&mut title);
        }
        item.title = title;
        item.description = item
            .description
            .as_deref()
            .map(|d| plain_text(d, 1600))
            .filter(|d| !d.is_empty());
        item.published_at = item
            .published_at
            .as_deref()
            .map(|p| plain_text(p, 64))
            .filter(|p| !p.is_empty());

        results.push(item);
        if results.len() == effective_limit {
            break;
        }
    }

    Ok(SearchResponse {
        query,
        provider: config.provider,
        count: results.len(),
        results,
    })
}

#[derive(Deserialize)]
struct ProviderEnvelope {
    #[serde(default)]
    error: Option<serde_json::Value>,
    #[serde(default)]
    results: Option<serde_json::Value>,
    #[serde(default)]
    web: Option<BraveWebSection>,
}

#[derive(Deserialize)]
struct BraveWebSection {
    #[serde(default)]
    results: Option<serde_json::Value>,
}

#[derive(Deserialize)]
struct RawProviderItem {
    #[serde(default)]
    title: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    content: String,
    #[serde(default)]
    highlights: Vec<String>,
    #[serde(default)]
    summary: String,
    #[serde(default, rename = "publishedDate")]
    published_date: String,
    #[serde(default)]
    age: String,
}

pub(crate) fn decode_provider_response(
    provider: SearchProvider,
    body: &[u8],
) -> Result<Vec<SearchResult>, ()> {
    let payload: ProviderEnvelope = serde_json::from_slice(body).map_err(|_| ())?;
    if payload.error.as_ref().is_some_and(|v| !v.is_null()) {
        return Err(());
    }

    let items_val = match provider {
        SearchProvider::Brave => {
            let Some(web) = payload.web else {
                // Brave may omit `web` when there are zero web results.
                return Ok(Vec::new());
            };
            web.results
        }
        SearchProvider::Exa | SearchProvider::Searxng => payload.results,
    };

    let Some(items_val) = items_val.filter(|v| !v.is_null()) else {
        return Err(());
    };
    let raw_items: Vec<RawProviderItem> = serde_json::from_value(items_val).map_err(|_| ())?;

    let mut out = Vec::with_capacity(raw_items.len());
    for item in raw_items {
        let snippet = match provider {
            SearchProvider::Exa => {
                let joined = item.highlights.join(" ");
                if joined.is_empty() {
                    item.summary
                } else {
                    joined
                }
            }
            SearchProvider::Searxng => item.content,
            SearchProvider::Brave => item.description,
        };
        let published = if item.published_date.is_empty() && provider == SearchProvider::Brave {
            item.age
        } else {
            item.published_date
        };
        out.push(SearchResult {
            title: item.title,
            url: item.url,
            description: (!snippet.is_empty()).then_some(snippet),
            published_at: (!published.is_empty()).then_some(published),
        });
    }
    Ok(out)
}

fn plain_text(input: &str, max_chars: usize) -> String {
    let without_tags = HTML_TAGS_RE.replace_all(input, " ");
    let unescaped = html_escape::decode_html_entities(&without_tags);
    let collapsed = unescaped.split_whitespace().collect::<Vec<_>>().join(" ");
    let count = collapsed.chars().count();
    if count > max_chars {
        let prefix: String = collapsed.chars().take(max_chars).collect();
        format!("{prefix}...")
    } else {
        collapsed
    }
}

fn has_empty_port(raw: &str) -> bool {
    let Some((_, rest)) = raw.split_once("://") else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host_port = authority.rsplit_once('@').map_or(authority, |(_, hp)| hp);
    if let Some(after_bracket) = host_port.strip_prefix('[') {
        after_bracket.ends_with("]:")
    } else {
        host_port.ends_with(':')
    }
}

fn raw_authority_host(raw: &str) -> Option<&str> {
    let (_, rest) = raw.split_once("://")?;
    let authority = rest.split(['/', '?', '#']).next()?;
    if authority.contains('@') {
        return None;
    }
    if let Some(after_bracket) = authority.strip_prefix('[') {
        let (ipv6_host, suffix) = after_bracket.split_once(']')?;
        if !suffix.is_empty() && !suffix.starts_with(':') {
            return None;
        }
        Some(ipv6_host)
    } else {
        let (host, port) = authority
            .rsplit_once(':')
            .map_or((authority, ""), |(h, p)| (h, p));
        if port.contains(':') {
            return None;
        }
        Some(host)
    }
}

fn is_disallowed_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_disallowed_ipv4(v4),
        IpAddr::V6(v6) => is_disallowed_ipv6(v6),
    }
}

fn is_disallowed_ipv4(v4: Ipv4Addr) -> bool {
    let octets = v4.octets();
    let is_cgnat = octets[0] == 100 && (64..=127).contains(&octets[1]);
    v4.is_loopback()
        || v4.is_private()
        || v4.is_link_local()
        || v4.is_unspecified()
        || v4.is_multicast()
        || v4.is_broadcast()
        || is_cgnat
}

fn is_disallowed_ipv6(v6: Ipv6Addr) -> bool {
    if let Some(mapped) = v6.to_ipv4_mapped() {
        return is_disallowed_ipv4(mapped);
    }
    let seg0 = v6.segments()[0];
    let is_ula = (seg0 & 0xfe00) == 0xfc00;
    let is_link_local = (seg0 & 0xffc0) == 0xfe80;
    v6.is_loopback() || v6.is_unspecified() || v6.is_multicast() || is_ula || is_link_local
}

/// Sanitizes an untrusted URL from search results, admitting only canonical public HTTP(S) URLs
/// without userinfo, loopback/private/link-local IPs, `.local`/`.localhost`, or abbreviated/hex IPs.
pub fn sanitize_public_url(address: &str) -> Option<String> {
    if address.len() > MAX_URL_LEN {
        return None;
    }
    let trimmed = address.trim();
    if has_empty_port(trimmed) {
        return None;
    }
    let raw_host = raw_authority_host(trimmed)?;
    let parsed = Url::parse(trimmed).ok()?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str().is_none_or(str::is_empty)
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return None;
    }

    let normalized_raw_host = raw_host.trim_end_matches('.').to_ascii_lowercase();
    #[allow(clippy::case_sensitive_file_extension_comparisons)]
    let is_local_domain = normalized_raw_host == "localhost"
        || normalized_raw_host.ends_with(".localhost")
        || normalized_raw_host.ends_with(".local");
    if normalized_raw_host.is_empty() || is_local_domain {
        return None;
    }

    if let Ok(ip) = normalized_raw_host.parse::<IpAddr>() {
        if is_disallowed_ip(ip) {
            return None;
        }
    } else {
        // Reject abbreviated/decimal/hex IPv4 literals (e.g. `127.1`, `2130706433`, `0x7f000001`)
        // which `url::Url` normalizes differently from strict canonical dotted-quad parsing.
        let labels: Vec<&str> = normalized_raw_host.split('.').collect();
        let last = labels.last().copied().unwrap_or("");
        if labels.len() < 2
            || labels.iter().any(|l| l.is_empty())
            || !last.chars().any(|c| c.is_ascii_alphabetic())
        {
            return None;
        }
    }

    Some(parsed.into())
}
