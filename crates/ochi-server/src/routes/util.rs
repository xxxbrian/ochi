//! Small request/response helpers shared by the feature route modules.

use chrono::{DateTime, Utc};
use ochi_protocol::i18n::ErrorCode;
use serde::{Deserialize, Deserializer};

use crate::error::ApiError;

/// Deserializes a field where an explicit JSON `null` is distinct from an absent field:
/// `absent -> None` (via `#[serde(default)]`), `null -> Some(None)`, `value -> Some(Some(value))`.
pub fn double_option<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/// Treats an empty or whitespace-only query value as absent.
pub fn non_empty(raw: Option<&str>) -> Option<&str> {
    raw.map(str::trim).filter(|value| !value.is_empty())
}

/// Parses an optional RFC 3339 timestamp, mapping failures to `BadRequest`.
pub fn parse_timestamp(raw: Option<&str>) -> Result<Option<DateTime<Utc>>, ApiError> {
    match non_empty(raw) {
        None => Ok(None),
        Some(text) => DateTime::parse_from_rfc3339(text)
            .map(|value| Some(value.with_timezone(&Utc)))
            .map_err(|_| ApiError::new(ErrorCode::BadRequest)),
    }
}

/// Default `true` for `#[serde(default = "...")]` fields.
pub const fn default_true() -> bool {
    true
}

#[cfg(test)]
mod tests {
    use serde::Deserialize;

    use super::*;

    #[derive(Deserialize)]
    #[allow(clippy::option_option)]
    struct Patch {
        #[serde(default, deserialize_with = "double_option")]
        value: Option<Option<u32>>,
    }

    #[test]
    fn double_option_distinguishes_absent_null_and_value() {
        let absent: Result<Patch, _> = serde_json::from_str("{}");
        assert_eq!(absent.map(|p| p.value).ok(), Some(None));
        let null: Result<Patch, _> = serde_json::from_str(r#"{"value": null}"#);
        assert_eq!(null.map(|p| p.value).ok(), Some(Some(None)));
        let set: Result<Patch, _> = serde_json::from_str(r#"{"value": 7}"#);
        assert_eq!(set.map(|p| p.value).ok(), Some(Some(Some(7))));
    }

    #[test]
    fn non_empty_trims_and_drops_blank_values() {
        assert_eq!(non_empty(Some("  x ")), Some("x"));
        assert_eq!(non_empty(Some("   ")), None);
        assert_eq!(non_empty(None), None);
    }

    #[test]
    fn timestamps_parse_or_report_bad_requests() {
        assert!(matches!(
            parse_timestamp(Some("2026-01-02T03:04:05Z")),
            Ok(Some(_))
        ));
        assert!(matches!(parse_timestamp(Some("")), Ok(None)));
        assert!(parse_timestamp(Some("yesterday")).is_err());
    }
}
