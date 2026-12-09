use sha2::{Digest, Sha256};
use std::fmt;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

/// The Chrome for Testing version Khepri is tested against.
pub const CHROME_VERSION: &str = "160.0.8195.19";

/// SHA-256 of `chrome-headless-shell-<platform>.zip` for [`CHROME_VERSION`].
/// Chrome for Testing publishes no checksums, so these were computed when the
/// version was pinned (2026-12-09) and are reviewed like any other code.
const PINNED_SHA256: &[(&str, &str)] = &[
    (
        "mac-arm64",
        "b3d3f679305164de15141ae6d47ee77684aeaf27df18385e0e511601e38ca3da",
    ),
    (
        "mac-x64",
        "629f2a6151218b408261348f195c113d604ef6483b8f0d687b725c8f998b14fb",
    ),
    (
        "linux64",
        "0809928b7d89fff5fbb0f135afd93b950be8d4260631eda83f9ab7bda23e5e2b",
    ),
    (
        "linux-arm64",
        "ed459b696ed0f854e19facbd7f231b2282f1d707fe0c48d153e8ba4e872c846b",
    ),
    (
        "win64",
        "4dec27f774b4f0dd935c81fcddd480ec8bba5f80acc3d57331164966d7dd9e25",
    ),
];

const VERIFIED_MARKER: &str = ".khepri-verified";

#[derive(Debug)]
pub enum InstallError {
    UnsupportedPlatform,
    NotInstalled { expected: PathBuf },
    Download(String),
    HashMismatch { expected: String, actual: String },
    Io(std::io::Error),
    Zip(String),
}

impl fmt::Display for InstallError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnsupportedPlatform => {
                f.write_str("no pinned chrome-headless-shell for this platform")
            }
            Self::NotInstalled { expected } => write!(
                f,
                "chrome-headless-shell {CHROME_VERSION} is not installed (expected at {}).\n\
                 Run `khepri browser install`, or set KHEPRI_CHROME to use your own (unverified) build.",
                expected.display()
            ),
            Self::Download(e) => write!(f, "download failed: {e}"),
            Self::HashMismatch { expected, actual } => write!(
                f,
                "SECURITY: downloaded browser does not match the pinned hash\n  expected {expected}\n  actual   {actual}\n\
                 The file was discarded. Do not bypass this check."
            ),
            Self::Io(e) => write!(f, "I/O error: {e}"),
            Self::Zip(e) => write!(f, "could not extract archive: {e}"),
        }
    }
}

impl std::error::Error for InstallError {}

impl From<std::io::Error> for InstallError {
    fn from(e: std::io::Error) -> Self {
        Self::Io(e)
    }
}

/// The Chrome for Testing platform name for this machine.
#[must_use]
pub fn current_platform() -> Option<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => Some("mac-arm64"),
        ("macos", "x86_64") => Some("mac-x64"),
        ("linux", "x86_64") => Some("linux64"),
        ("linux", "aarch64") => Some("linux-arm64"),
        ("windows", "x86_64") => Some("win64"),
        _ => None,
    }
}

/// Khepri's cache directory (`KHEPRI_CACHE_DIR` overrides).
#[must_use]
pub fn cache_dir() -> PathBuf {
    if let Some(p) = std::env::var_os("KHEPRI_CACHE_DIR") {
        return PathBuf::from(p);
    }
    let home = || std::env::var_os("HOME").map(PathBuf::from);
    let base = match std::env::consts::OS {
        "macos" => home().map(|h| h.join("Library/Caches")),
        "windows" => std::env::var_os("LOCALAPPDATA").map(PathBuf::from),
        _ => std::env::var_os("XDG_CACHE_HOME")
            .map(PathBuf::from)
            .or_else(|| home().map(|h| h.join(".cache"))),
    };
    base.unwrap_or_else(std::env::temp_dir).join("khepri")
}

fn install_dir(platform: &str) -> PathBuf {
    cache_dir()
        .join("chrome-headless-shell")
        .join(CHROME_VERSION)
        .join(platform)
}

fn executable_in(dir: &Path, platform: &str) -> PathBuf {
    let exe = if platform.starts_with("win") {
        "chrome-headless-shell.exe"
    } else {
        "chrome-headless-shell"
    };
    dir.join(format!("chrome-headless-shell-{platform}"))
        .join(exe)
}

/// Path of the installed, verified pinned build.
///
/// # Errors
/// [`InstallError::NotInstalled`] if it is missing or was never verified.
pub fn installed_executable() -> Result<PathBuf, InstallError> {
    let platform = current_platform().ok_or(InstallError::UnsupportedPlatform)?;
    let dir = install_dir(platform);
    let exe = executable_in(&dir, platform);
    if exe.is_file() && dir.join(VERIFIED_MARKER).is_file() {
        Ok(exe)
    } else {
        Err(InstallError::NotInstalled { expected: exe })
    }
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    bytes.iter().fold(String::with_capacity(64), |mut s, b| {
        let _ = write!(s, "{b:02x}");
        s
    })
}

/// Downloads, verifies and extracts the pinned build. `progress` receives
/// (bytes so far, total bytes if known).
///
/// # Errors
/// Fails on network errors, hash mismatch or extraction problems. On hash
/// mismatch nothing is extracted and the download is deleted.
pub fn install(mut progress: impl FnMut(u64, Option<u64>)) -> Result<PathBuf, InstallError> {
    let platform = current_platform().ok_or(InstallError::UnsupportedPlatform)?;
    let expected = PINNED_SHA256
        .iter()
        .find(|(p, _)| *p == platform)
        .map(|(_, h)| *h)
        .ok_or(InstallError::UnsupportedPlatform)?;
    if let Ok(exe) = installed_executable() {
        return Ok(exe);
    }

    let dir = install_dir(platform);
    fs::create_dir_all(&dir)?;
    let zip_path = dir.join("download.zip.partial");
    let url = format!(
        "https://storage.googleapis.com/chrome-for-testing-public/{CHROME_VERSION}/{platform}/chrome-headless-shell-{platform}.zip"
    );

    let actual = download(&url, &zip_path, &mut progress)?;
    if actual != expected {
        let _ = fs::remove_file(&zip_path);
        return Err(InstallError::HashMismatch {
            expected: expected.to_owned(),
            actual,
        });
    }

    let file = fs::File::open(&zip_path)?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| InstallError::Zip(e.to_string()))?;
    // `extract` only writes entries whose names stay inside `dir`.
    archive
        .extract(&dir)
        .map_err(|e| InstallError::Zip(e.to_string()))?;
    fs::remove_file(&zip_path)?;
    fs::write(
        dir.join(VERIFIED_MARKER),
        format!("{CHROME_VERSION} {expected}\n"),
    )?;

    let exe = executable_in(&dir, platform);
    if !exe.is_file() {
        return Err(InstallError::Zip(format!(
            "archive did not contain {}",
            exe.display()
        )));
    }
    Ok(exe)
}

fn download(
    url: &str,
    dest: &Path,
    progress: &mut impl FnMut(u64, Option<u64>),
) -> Result<String, InstallError> {
    let resp = ureq::get(url)
        .call()
        .map_err(|e| InstallError::Download(e.to_string()))?;
    let total = resp
        .headers()
        .get("content-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse().ok());
    let mut reader = resp.into_body().into_with_config().limit(1 << 30).reader();
    let mut out = fs::File::create(dest)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 1 << 16];
    let mut done = 0u64;
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        out.write_all(&buf[..n])?;
        done += n as u64;
        progress(done, total);
    }
    out.flush()?;
    Ok(hex(&hasher.finalize()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_pin_is_a_sha256() {
        for (p, h) in PINNED_SHA256 {
            assert_eq!(h.len(), 64, "{p}");
            assert!(
                h.bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
                "{p}"
            );
        }
    }

    #[test]
    fn this_platform_is_pinned_if_supported() {
        if let Some(p) = current_platform() {
            assert!(PINNED_SHA256.iter().any(|(q, _)| *q == p));
        }
    }

    #[test]
    fn hex_encodes() {
        assert_eq!(hex(&[0, 15, 255]), "000fff");
    }
}
