//! Safe streaming Android APK release validator (`co.bojin.ochi`).
//!
//! Reads only `AndroidManifest.xml` (binary AXML) from a ZIP archive and validates
//! `package="co.bojin.ochi"`, absence of `split`, presence of `classes.dex`,
//! non-empty `versionName`, and monotonic `versionCode` without unsafe parsing
//! or unbounded allocations.

use std::collections::HashMap;
use std::io::Read;
use std::path::Path;

use ochi_protocol::APP_ID;

const ANDROID_XML_NAMESPACE: &str = "http://schemas.android.com/apk/res/android";
const MAX_MANIFEST_BYTES: u64 = 4 << 20; // 4 MiB
const MAX_VERSION_NAME_CHARS: usize = 1024;
const MAX_JS_SAFE_INT: u64 = (1_u64 << 53) - 1;

/// Validated metadata extracted from an uploaded Android APK release.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApkReleaseInfo {
    pub package_id: String,
    pub version_name: String,
    pub version_code: i64,
}

/// Errors produced when validating an APK archive or its binary Android manifest.
#[derive(Debug, thiserror::Error)]
pub enum ApkValidationError {
    #[error("failed to read APK archive: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid APK ZIP container: {0}")]
    Zip(#[from] zip::result::ZipError),
    #[error("invalid APK release manifest: {0}")]
    InvalidManifest(&'static str),
    #[error("APK versionCode {found} must be greater than current {current}")]
    NonMonotonicVersionCode { current: i64, found: i64 },
}

/// Inspects an APK file on disk, validates `co.bojin.ochi` and its AXML root
/// attributes, and optionally enforces monotonic `versionCode > previous_code`.
pub fn validate_apk_file(
    path: &Path,
    previous_version_code: Option<i64>,
) -> Result<ApkReleaseInfo, ApkValidationError> {
    let file = std::fs::File::open(path)?;
    let mut archive = zip::ZipArchive::new(file)?;

    let mut manifest_index: Option<usize> = None;
    let mut has_classes_dex = false;

    for i in 0..archive.len() {
        let entry = archive.by_index(i)?;
        let name = entry.name();
        if name == "AndroidManifest.xml" {
            if manifest_index.is_some() {
                return Err(ApkValidationError::InvalidManifest(
                    "duplicate AndroidManifest.xml entry",
                ));
            }
            if entry.size() > MAX_MANIFEST_BYTES {
                return Err(ApkValidationError::InvalidManifest(
                    "AndroidManifest.xml exceeds 4 MiB limit",
                ));
            }
            manifest_index = Some(i);
        } else if name == "classes.dex" {
            has_classes_dex = true;
        }
    }

    let Some(idx) = manifest_index else {
        return Err(ApkValidationError::InvalidManifest(
            "missing AndroidManifest.xml",
        ));
    };
    if !has_classes_dex {
        return Err(ApkValidationError::InvalidManifest("missing classes.dex"));
    }

    let entry = archive.by_index(idx)?;
    let mut manifest_bytes = Vec::new();
    entry
        .take(MAX_MANIFEST_BYTES + 1)
        .read_to_end(&mut manifest_bytes)?;
    if manifest_bytes.len() as u64 > MAX_MANIFEST_BYTES {
        return Err(ApkValidationError::InvalidManifest(
            "AndroidManifest.xml exceeds 4 MiB limit",
        ));
    }

    let info = parse_axml_manifest(&manifest_bytes)?;
    if let Some(prev) = previous_version_code
        && info.version_code <= prev
    {
        return Err(ApkValidationError::NonMonotonicVersionCode {
            current: prev,
            found: info.version_code,
        });
    }
    Ok(info)
}

/// Parses binary Android AXML bytes and extracts the `<manifest>` root attributes.
pub fn parse_axml_manifest(data: &[u8]) -> Result<ApkReleaseInfo, ApkValidationError> {
    if data.len() < 8 {
        return Err(ApkValidationError::InvalidManifest("manifest truncated"));
    }
    let root_type = read_u16_le(data, 0)?;
    let header_size = usize::from(read_u16_le(data, 2)?);
    let total_size = usize::try_from(read_u32_le(data, 4)?)
        .map_err(|_| ApkValidationError::InvalidManifest("manifest size overflow"))?;

    if root_type != 0x0003 || header_size < 8 || total_size != data.len() {
        return Err(ApkValidationError::InvalidManifest("invalid AXML header"));
    }

    let mut string_pool: Option<&[u8]> = None;
    let mut offset = header_size;

    while offset < data.len() {
        if data.len() - offset < 8 {
            return Err(ApkValidationError::InvalidManifest(
                "truncated chunk header",
            ));
        }
        let chunk = &data[offset..];
        let chunk_type = read_u16_le(chunk, 0)?;
        let chunk_header = usize::from(read_u16_le(chunk, 2)?);
        let chunk_size = usize::try_from(read_u32_le(chunk, 4)?)
            .map_err(|_| ApkValidationError::InvalidManifest("chunk size overflow"))?;

        if chunk_header < 8 || chunk_size < chunk_header || chunk_size > chunk.len() {
            return Err(ApkValidationError::InvalidManifest("invalid chunk bounds"));
        }
        let chunk_slice = &chunk[..chunk_size];

        match chunk_type {
            0x0001 => {
                // RES_STRING_POOL_TYPE
                if string_pool.is_some() || chunk_header < 28 {
                    return Err(ApkValidationError::InvalidManifest("invalid string pool"));
                }
                string_pool = Some(chunk_slice);
            }
            0x0102 => {
                // RES_XML_START_ELEMENT_TYPE
                let pool = string_pool.ok_or(ApkValidationError::InvalidManifest(
                    "missing string pool before root element",
                ))?;
                return parse_manifest_start_element(chunk_slice, chunk_header, pool);
            }
            _ => {}
        }

        offset = offset
            .checked_add(chunk_size)
            .ok_or(ApkValidationError::InvalidManifest("chunk offset overflow"))?;
    }

    Err(ApkValidationError::InvalidManifest(
        "manifest root element not found",
    ))
}

fn parse_manifest_start_element(
    chunk: &[u8],
    header: usize,
    pool: &[u8],
) -> Result<ApkReleaseInfo, ApkValidationError> {
    if header < 16 || chunk.len().saturating_sub(header) < 20 {
        return Err(ApkValidationError::InvalidManifest(
            "invalid start element header",
        ));
    }
    let ext = &chunk[header..];
    let tag_idx = read_u32_le(ext, 4)?;
    let tag = read_pool_string(pool, tag_idx, "manifest".len())?;
    if tag != "manifest" {
        return Err(ApkValidationError::InvalidManifest(
            "root element is not <manifest>",
        ));
    }

    let attr_start = header
        .checked_add(usize::from(read_u16_le(ext, 8)?))
        .ok_or(ApkValidationError::InvalidManifest(
            "attribute start overflow",
        ))?;
    let attr_size = usize::from(read_u16_le(ext, 10)?);
    let attr_count = usize::from(read_u16_le(ext, 12)?);

    if attr_start < header + 20
        || attr_size < 20
        || attr_start > chunk.len()
        || attr_count > (chunk.len() - attr_start) / attr_size
    {
        return Err(ApkValidationError::InvalidManifest(
            "invalid attribute table bounds",
        ));
    }

    let mut attrs: HashMap<String, String> = HashMap::new();
    for i in 0..attr_count {
        let base = attr_start + i * attr_size;
        let attr = &chunk[base..base + attr_size];

        let name_idx = read_u32_le(attr, 4)?;
        let name = read_pool_string(pool, name_idx, 128)?;
        if !matches!(
            name.as_str(),
            "package" | "split" | "versionName" | "versionCode" | "versionCodeMajor"
        ) {
            continue;
        }

        let ns_idx = read_u32_le(attr, 0)?;
        if name == "package" || name == "split" {
            if ns_idx != u32::MAX {
                continue;
            }
        } else {
            let ns = read_pool_string(pool, ns_idx, ANDROID_XML_NAMESPACE.len())?;
            if ns != ANDROID_XML_NAMESPACE {
                continue;
            }
        }

        if attrs.contains_key(&name) {
            return Err(ApkValidationError::InvalidManifest(
                "duplicate manifest attribute",
            ));
        }

        let value_type = attr[15];
        let raw_data = read_u32_le(attr, 16)?;
        let value = match value_type {
            0x03 => {
                let max_chars = match name.as_str() {
                    "package" => APP_ID.len(),
                    "versionName" => MAX_VERSION_NAME_CHARS,
                    "versionCode" => 10,
                    "versionCodeMajor" => 7,
                    _ => 0, // base APK cannot carry a non-empty split name
                };
                read_pool_string(pool, raw_data, max_chars)?
            }
            0x10 | 0x11 => raw_data.to_string(),
            _ => {
                return Err(ApkValidationError::InvalidManifest(
                    "unsupported manifest attribute type",
                ));
            }
        };
        attrs.insert(name, value);
    }

    let minor: u64 = attrs
        .get("versionCode")
        .ok_or(ApkValidationError::InvalidManifest("missing versionCode"))?
        .parse::<u32>()
        .map(u64::from)
        .map_err(|_| ApkValidationError::InvalidManifest("invalid versionCode"))?;

    let major: u64 = match attrs.get("versionCodeMajor") {
        Some(raw) if !raw.is_empty() => {
            let v: u64 = raw
                .parse()
                .map_err(|_| ApkValidationError::InvalidManifest("invalid versionCodeMajor"))?;
            if v >= (1_u64 << 21) {
                return Err(ApkValidationError::InvalidManifest(
                    "versionCodeMajor out of range",
                ));
            }
            v
        }
        _ => 0,
    };

    let code = (major << 32) | minor;
    let package_id = attrs.get("package").cloned().unwrap_or_default();
    let split = attrs.get("split").map_or("", String::as_str);
    let version_name = attrs.get("versionName").cloned().unwrap_or_default();

    if package_id != APP_ID
        || !split.is_empty()
        || code == 0
        || code > MAX_JS_SAFE_INT
        || version_name.trim().is_empty()
        || version_name.chars().count() > MAX_VERSION_NAME_CHARS
        || version_name.contains(['\0', '\r', '\n'])
    {
        return Err(ApkValidationError::InvalidManifest(
            "manifest package/version validation failed",
        ));
    }

    let version_code = i64::try_from(code)
        .map_err(|_| ApkValidationError::InvalidManifest("versionCode overflow"))?;

    Ok(ApkReleaseInfo {
        package_id,
        version_name,
        version_code,
    })
}

fn read_pool_string(
    pool: &[u8],
    index: u32,
    max_chars: usize,
) -> Result<String, ApkValidationError> {
    if pool.len() < 28 {
        return Err(ApkValidationError::InvalidManifest("string pool too small"));
    }
    let header = usize::from(read_u16_le(pool, 2)?);
    let count = usize::try_from(read_u32_le(pool, 8)?)
        .map_err(|_| ApkValidationError::InvalidManifest("string count overflow"))?;
    let flags = read_u32_le(pool, 16)?;
    let strings_start = usize::try_from(read_u32_le(pool, 20)?)
        .map_err(|_| ApkValidationError::InvalidManifest("stringsStart overflow"))?;

    let idx = usize::try_from(index)
        .map_err(|_| ApkValidationError::InvalidManifest("string index overflow"))?;
    let offsets_end = count
        .checked_mul(4)
        .and_then(|n| header.checked_add(n))
        .ok_or(ApkValidationError::InvalidManifest(
            "string offsets overflow",
        ))?;

    if idx >= count
        || offsets_end > pool.len()
        || strings_start < offsets_end
        || strings_start >= pool.len()
    {
        return Err(ApkValidationError::InvalidManifest(
            "string pool index out of bounds",
        ));
    }

    let rel_offset = usize::try_from(read_u32_le(pool, header + idx * 4)?)
        .map_err(|_| ApkValidationError::InvalidManifest("string offset overflow"))?;
    let offset =
        strings_start
            .checked_add(rel_offset)
            .ok_or(ApkValidationError::InvalidManifest(
                "string offset overflow",
            ))?;
    if offset >= pool.len() {
        return Err(ApkValidationError::InvalidManifest(
            "string data offset out of bounds",
        ));
    }

    let mut data = &pool[offset..];
    let is_utf8 = (flags & 0x0100) != 0;

    if is_utf8 {
        let char_len = read_utf8_len(&mut data)?;
        if char_len > max_chars.saturating_mul(2) {
            return Err(ApkValidationError::InvalidManifest(
                "UTF-8 string exceeds character bound",
            ));
        }
        let byte_len = read_utf8_len(&mut data)?;
        if byte_len > max_chars.saturating_mul(4) || byte_len >= data.len() || data[byte_len] != 0 {
            return Err(ApkValidationError::InvalidManifest(
                "UTF-8 string exceeds byte bound or missing NUL",
            ));
        }
        let text = std::str::from_utf8(&data[..byte_len])
            .map_err(|_| ApkValidationError::InvalidManifest("invalid UTF-8 string"))?;
        if text.chars().count() > max_chars {
            return Err(ApkValidationError::InvalidManifest(
                "UTF-8 string exceeds max chars",
            ));
        }
        Ok(text.to_owned())
    } else {
        let units_len = read_utf16_len(&mut data)?;
        if units_len > max_chars.saturating_mul(2) {
            return Err(ApkValidationError::InvalidManifest(
                "UTF-16 string exceeds unit bound",
            ));
        }
        let needed_bytes = units_len
            .checked_mul(2)
            .and_then(|n| n.checked_add(2))
            .ok_or(ApkValidationError::InvalidManifest(
                "UTF-16 length overflow",
            ))?;
        if needed_bytes > data.len() || read_u16_le(data, units_len * 2)? != 0 {
            return Err(ApkValidationError::InvalidManifest(
                "UTF-16 string truncated or missing NUL",
            ));
        }
        let mut units = Vec::with_capacity(units_len);
        for i in 0..units_len {
            units.push(read_u16_le(data, i * 2)?);
        }
        let text = String::from_utf16(&units)
            .map_err(|_| ApkValidationError::InvalidManifest("invalid UTF-16 string"))?;
        if text.chars().count() > max_chars {
            return Err(ApkValidationError::InvalidManifest(
                "UTF-16 string exceeds max chars",
            ));
        }
        Ok(text)
    }
}

fn read_utf8_len(data: &mut &[u8]) -> Result<usize, ApkValidationError> {
    let first = *data
        .first()
        .ok_or(ApkValidationError::InvalidManifest("truncated utf8 length"))?;
    *data = &data[1..];
    if (first & 0x80) != 0 {
        let second = *data
            .first()
            .ok_or(ApkValidationError::InvalidManifest("truncated utf8 length"))?;
        *data = &data[1..];
        Ok((usize::from(first & 0x7f) << 8) | usize::from(second))
    } else {
        Ok(usize::from(first))
    }
}

fn read_utf16_len(data: &mut &[u8]) -> Result<usize, ApkValidationError> {
    let first = read_u16_le(data, 0)?;
    *data = &data[2..];
    if (first & 0x8000) != 0 {
        let second = read_u16_le(data, 0)?;
        *data = &data[2..];
        Ok((usize::from(first & 0x7fff) << 16) | usize::from(second))
    } else {
        Ok(usize::from(first))
    }
}

fn read_u16_le(bytes: &[u8], offset: usize) -> Result<u16, ApkValidationError> {
    let end = offset
        .checked_add(2)
        .ok_or(ApkValidationError::InvalidManifest("u16 offset overflow"))?;
    let slice = bytes
        .get(offset..end)
        .ok_or(ApkValidationError::InvalidManifest("u16 out of bounds"))?;
    let arr: [u8; 2] = slice
        .try_into()
        .map_err(|_| ApkValidationError::InvalidManifest("u16 slice mismatch"))?;
    Ok(u16::from_le_bytes(arr))
}

fn read_u32_le(bytes: &[u8], offset: usize) -> Result<u32, ApkValidationError> {
    let end = offset
        .checked_add(4)
        .ok_or(ApkValidationError::InvalidManifest("u32 offset overflow"))?;
    let slice = bytes
        .get(offset..end)
        .ok_or(ApkValidationError::InvalidManifest("u32 out of bounds"))?;
    let arr: [u8; 4] = slice
        .try_into()
        .map_err(|_| ApkValidationError::InvalidManifest("u32 slice mismatch"))?;
    Ok(u32::from_le_bytes(arr))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn push_u16(buf: &mut Vec<u8>, v: u16) {
        buf.extend_from_slice(&v.to_le_bytes());
    }

    fn push_u32(buf: &mut Vec<u8>, v: u32) {
        buf.extend_from_slice(&v.to_le_bytes());
    }

    fn build_synthetic_axml(package: &str, version_name: &str, version_code: u32) -> Vec<u8> {
        let strings = [
            "manifest",
            "package",
            "versionName",
            "versionCode",
            ANDROID_XML_NAMESPACE,
            package,
            version_name,
        ];

        let mut string_data = Vec::new();
        let mut offsets = Vec::new();
        for s in strings {
            offsets.push(u32::try_from(string_data.len()).unwrap_or(0));
            let b = s.as_bytes();
            string_data.push(u8::try_from(s.chars().count()).unwrap_or(0));
            string_data.push(u8::try_from(b.len()).unwrap_or(0));
            string_data.extend_from_slice(b);
            string_data.push(0);
        }
        while !string_data.len().is_multiple_of(4) {
            string_data.push(0);
        }

        let pool_header: u16 = 28;
        let offsets_bytes = strings.len() * 4;
        let strings_start = usize::from(pool_header) + offsets_bytes;
        let pool_size = strings_start + string_data.len();

        let mut pool = Vec::with_capacity(pool_size);
        push_u16(&mut pool, 0x0001);
        push_u16(&mut pool, pool_header);
        push_u32(&mut pool, u32::try_from(pool_size).unwrap_or(0));
        push_u32(&mut pool, u32::try_from(strings.len()).unwrap_or(0));
        push_u32(&mut pool, 0); // styleCount
        push_u32(&mut pool, 0x0100); // UTF8_FLAG
        push_u32(&mut pool, u32::try_from(strings_start).unwrap_or(0));
        push_u32(&mut pool, 0); // stylesStart
        for off in offsets {
            push_u32(&mut pool, off);
        }
        pool.extend_from_slice(&string_data);

        // Start element chunk: header=16, ext=20, 3 attrs * 20 = 60 => total 96
        let mut start = Vec::new();
        push_u16(&mut start, 0x0102);
        push_u16(&mut start, 16);
        push_u32(&mut start, 16 + 20 + 60);
        push_u32(&mut start, 1); // line
        push_u32(&mut start, u32::MAX); // comment
        // ext
        push_u32(&mut start, u32::MAX); // ns
        push_u32(&mut start, 0); // name = "manifest"
        push_u16(&mut start, 20); // attrStart
        push_u16(&mut start, 20); // attrSize
        push_u16(&mut start, 3); // attrCount
        push_u16(&mut start, 0); // idIndex
        push_u16(&mut start, 0); // classIndex
        push_u16(&mut start, 0); // styleIndex

        // Attr 0: package
        push_u32(&mut start, u32::MAX);
        push_u32(&mut start, 1);
        push_u32(&mut start, 5);
        start.extend_from_slice(&[8, 0, 0, 0x03]);
        push_u32(&mut start, 5);

        // Attr 1: android:versionName
        push_u32(&mut start, 4);
        push_u32(&mut start, 2);
        push_u32(&mut start, 6);
        start.extend_from_slice(&[8, 0, 0, 0x03]);
        push_u32(&mut start, 6);

        // Attr 2: android:versionCode
        push_u32(&mut start, 4);
        push_u32(&mut start, 3);
        push_u32(&mut start, u32::MAX);
        start.extend_from_slice(&[8, 0, 0, 0x10]);
        push_u32(&mut start, version_code);

        let total = 8 + pool.len() + start.len();
        let mut doc = Vec::with_capacity(total);
        push_u16(&mut doc, 0x0003);
        push_u16(&mut doc, 8);
        push_u32(&mut doc, u32::try_from(total).unwrap_or(0));
        doc.extend_from_slice(&pool);
        doc.extend_from_slice(&start);
        doc
    }

    #[test]
    fn parses_valid_ochi_manifest_and_rejects_wrong_package() {
        let valid = build_synthetic_axml(APP_ID, "1.2.3", 42);
        let parsed = parse_axml_manifest(&valid);
        assert!(parsed.is_ok());
        if let Ok(info) = parsed {
            assert_eq!(info.package_id, APP_ID);
            assert_eq!(info.version_name, "1.2.3");
            assert_eq!(info.version_code, 42);
        }

        let wrong_pkg = build_synthetic_axml("com.evil.other", "1.2.3", 42);
        assert!(parse_axml_manifest(&wrong_pkg).is_err());
    }
}
