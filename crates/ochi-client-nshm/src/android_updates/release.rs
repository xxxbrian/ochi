use serde::Deserialize;
use sha2::{Digest, Sha256};
use url::Url;

// Matches the default server file limit and caps disk usage independently of its configuration.
const MAX_APK_BYTES: u64 = 1024 * 1024 * 1024;
pub(super) const MAX_SAFE_VERSION_CODE: i64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Release {
    pub url: Url,
    pub version_name: String,
    pub version_code: i64,
    pub size: u64,
    digest: [u8; 32],
}

#[derive(Deserialize)]
struct CatalogRelease {
    download_url: String,
    version_name: String,
    version_code: i64,
    size_bytes: u64,
    sha256: String,
}

impl Release {
    pub fn matches_origin(&self, origin: &str) -> bool {
        Url::parse(origin).is_ok_and(|server| {
            public_http(&server) && server.path() == "/" && self.url.origin() == server.origin()
        })
    }

    pub fn matches_archive(
        &self,
        installed_package: &str,
        installed_code: i64,
        archive_package: &str,
        archive_name: &str,
        archive_code: i64,
    ) -> bool {
        archive_package == installed_package
            && archive_name == self.version_name
            && archive_code == self.version_code
            && archive_code > installed_code
    }

    pub fn from_catalog(origin: &str, json: &str) -> Option<Self> {
        let entry: CatalogRelease = serde_json::from_str(json).ok()?;
        if !(1..=MAX_APK_BYTES).contains(&entry.size_bytes)
            || !(1..=MAX_SAFE_VERSION_CODE).contains(&entry.version_code)
            || entry.version_name.trim().is_empty()
            || entry.version_name.chars().count() > 1024
            || entry.version_name.contains(['\0', '\r', '\n'])
            || entry.sha256.len() != 64
            || !entry.sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
        {
            return None;
        }
        let server = Url::parse(origin).ok()?;
        if !public_http(&server) || server.path() != "/" {
            return None;
        }
        let sha256 = entry.sha256.to_ascii_lowercase();
        let expected = format!("/api/v1/client-releases/android/{sha256}.apk");
        let url = server.join(&entry.download_url).ok()?;
        if !public_http(&url) || url.origin() != server.origin() || url.path() != expected {
            return None;
        }
        let mut digest = [0; 32];
        for (index, value) in digest.iter_mut().enumerate() {
            *value = u8::from_str_radix(&sha256[index * 2..index * 2 + 2], 16).ok()?;
        }
        Some(Self {
            url,
            version_name: entry.version_name,
            version_code: entry.version_code,
            size: entry.size_bytes,
            digest,
        })
    }
}

fn public_http(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.host().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
}

pub(super) struct Verification<'a> {
    release: &'a Release,
    digest: Sha256,
    received: u64,
}

impl<'a> Verification<'a> {
    pub fn new(release: &'a Release) -> Self {
        Self {
            release,
            digest: Sha256::new(),
            received: 0,
        }
    }

    /// Accepts a chunk before its caller writes it to disk.
    pub fn accept(&mut self, bytes: &[u8]) -> Result<u64, &'static str> {
        self.received += bytes.len() as u64;
        if self.received > self.release.size {
            return Err("integrity");
        }
        self.digest.update(bytes);
        Ok(self.received)
    }

    pub fn finish(self) -> Result<(), &'static str> {
        let digest: [u8; 32] = self.digest.finalize().into();
        if self.received == self.release.size && digest == self.release.digest {
            Ok(())
        } else {
            Err("integrity")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ORIGIN: &str = "https://ochi.example";
    const HASH: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

    fn entry() -> serde_json::Value {
        json!({
            "download_url": format!("/api/v1/client-releases/android/{HASH}.apk"),
            "version_name": "1.4.0",
            "version_code": 14,
            "size_bytes": 3,
            "sha256": HASH
        })
    }

    #[test]
    fn verifies_exact_bytes_and_rejects_short_oversized_and_tampered_data() {
        let Some(release) = Release::from_catalog(ORIGIN, &entry().to_string()) else {
            panic!("fixture release should be valid");
        };
        let mut verification = Verification::new(&release);
        assert_eq!(verification.accept(b"ab"), Ok(2));
        assert_eq!(verification.accept(b"c"), Ok(3));
        assert_eq!(verification.finish(), Ok(()));

        for bytes in [b"ab".as_slice(), b"abd"] {
            let mut verification = Verification::new(&release);
            assert!(verification.accept(bytes).is_ok());
            assert_eq!(verification.finish(), Err("integrity"));
        }
        assert_eq!(
            Verification::new(&release).accept(b"abcd"),
            Err("integrity")
        );
    }

    #[test]
    fn checks_archive_identity_and_refuses_non_upgrades() {
        let Some(release) = Release::from_catalog(ORIGIN, &entry().to_string()) else {
            panic!("fixture release should be valid");
        };
        let production = ochi_protocol::APP_ID;
        let preview = "co.bojin.ochi.updaterqa";
        for (installed, other) in [(production, preview), (preview, production)] {
            assert!(release.matches_archive(installed, 13, installed, "1.4.0", 14));
            assert!(!release.matches_archive(installed, 13, other, "1.4.0", 14));
            assert!(!release.matches_archive(installed, 13, installed, "1.3.0", 14));
            assert!(!release.matches_archive(installed, 13, installed, "1.4.0", 15));
            assert!(!release.matches_archive(installed, 14, installed, "1.4.0", 14));
            assert!(!release.matches_archive(installed, 15, installed, "1.4.0", 14));
        }
    }

    #[test]
    fn enforces_origin_digest_path_and_download_bound() {
        let Some(release) = Release::from_catalog(ORIGIN, &entry().to_string()) else {
            panic!("fixture release should be valid");
        };
        assert!(release.matches_origin("https://OCHI.example:443/"));
        assert!(!release.matches_origin("https://ochi.example:8443"));
        assert!(!release.matches_origin("https://ochi.example/path"));
        for (key, value) in [
            (
                "download_url",
                json!(format!(
                    "https://other.example/api/v1/client-releases/android/{HASH}.apk"
                )),
            ),
            (
                "download_url",
                json!(format!(
                    "/api/v1/client-releases/android/{HASH}.apk?key=secret"
                )),
            ),
            (
                "download_url",
                json!("/api/v1/client-releases/android/other.apk"),
            ),
            ("sha256", json!("invalid")),
            ("size_bytes", json!(MAX_APK_BYTES + 1)),
            ("version_code", json!(0)),
        ] {
            let mut bad = entry();
            bad[key] = value;
            assert!(
                Release::from_catalog(ORIGIN, &bad.to_string()).is_none(),
                "{key} = {}",
                bad[key]
            );
        }
        assert!(
            Release::from_catalog("https://user:secret@ochi.example", &entry().to_string())
                .is_none()
        );
    }
}
