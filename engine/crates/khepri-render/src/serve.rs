//! Serves a bundle directory to the page through CDP `Fetch` interception.
//!
//! There is no HTTP server and no open port. Every request the page makes is
//! paused by Chrome and answered here: files inside the bundle are fulfilled,
//! everything else is blocked and recorded.

use std::path::{Component, Path, PathBuf};

/// The page origin. `.invalid` is reserved (RFC 2606) and never resolves.
pub const ORIGIN: &str = "https://khepri.invalid";

/// Content Security Policy for served documents: no external connections.
pub const CSP: &str = "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' blob:; \
style-src 'self' 'unsafe-inline' data:; connect-src 'self' data: blob:; \
object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/// Engine-provided media route: `/__khepri/video-frame?src=<url>&t=<seconds>`.
pub const VIDEO_FRAME_PATH: &str = "/__khepri/video-frame";

/// Parses a video-frame request into (source URL, seconds).
#[must_use]
pub fn parse_video_frame(url: &str) -> Option<(String, f64)> {
    let rest = url.strip_prefix(ORIGIN)?.strip_prefix(VIDEO_FRAME_PATH)?;
    let query = rest.strip_prefix('?')?;
    let (mut src, mut t) = (None, None);
    for pair in query.split('&') {
        let (k, v) = pair.split_once('=')?;
        match k {
            "src" => src = Some(percent_decode(v)?),
            "t" => {
                t = percent_decode(v)?
                    .parse::<f64>()
                    .ok()
                    .filter(|t| t.is_finite() && *t >= 0.0);
            }
            _ => {}
        }
    }
    Some((src?, t?))
}

pub enum Resolved {
    File {
        path: PathBuf,
        mime: &'static str,
    },
    NotFound,
    /// Outside the bundle origin — must be blocked.
    Foreign,
}

pub(crate) fn percent_decode(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = s.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

#[must_use]
pub fn mime_for(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    match ext.as_deref() {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json" | "map") => "application/json",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("avif") => "image/avif",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("otf") => "font/otf",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("ogg") => "audio/ogg",
        Some("wasm") => "application/wasm",
        Some("glb") => "model/gltf-binary",
        Some("ktx2") => "image/ktx2",
        Some("txt") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// Maps a request URL to a file inside `root` (which must be canonical).
#[must_use]
pub fn resolve(root: &Path, url: &str) -> Resolved {
    let Some(rest) = url.strip_prefix(ORIGIN) else {
        return Resolved::Foreign;
    };
    if !(rest.is_empty() || rest.starts_with('/')) {
        // e.g. https://khepri.invalid.evil.com/
        return Resolved::Foreign;
    }
    let path = rest.split(['?', '#']).next().unwrap_or("");
    let Some(decoded) = percent_decode(path) else {
        return Resolved::NotFound;
    };
    let rel = decoded.trim_start_matches('/');
    let rel = if rel.is_empty() || rel.ends_with('/') {
        format!("{rel}index.html")
    } else {
        rel.to_owned()
    };
    let rel_path = Path::new(&rel);
    if rel.contains('\\')
        || rel_path
            .components()
            .any(|c| !matches!(c, Component::Normal(_)))
    {
        return Resolved::NotFound;
    }
    let candidate = root.join(rel_path);
    // Canonicalize to defeat symlinks pointing outside the bundle.
    match candidate.canonicalize() {
        Ok(canonical) if canonical.starts_with(root) && canonical.is_file() => Resolved::File {
            mime: mime_for(&canonical),
            path: canonical,
        },
        _ => Resolved::NotFound,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bundle() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("khepri-serve-test-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("assets")).unwrap();
        std::fs::write(dir.join("index.html"), "<p>hi</p>").unwrap();
        std::fs::write(dir.join("assets/a b.js"), "1").unwrap();
        dir.canonicalize().unwrap()
    }

    #[test]
    fn serves_files_inside_the_bundle() {
        let root = bundle();
        assert!(matches!(resolve(&root, ORIGIN), Resolved::File { .. }));
        assert!(matches!(
            resolve(&root, &format!("{ORIGIN}/")),
            Resolved::File { .. }
        ));
        match resolve(&root, &format!("{ORIGIN}/assets/a%20b.js?v=1#x")) {
            Resolved::File { mime, .. } => assert!(mime.starts_with("text/javascript")),
            _ => panic!("expected file"),
        }
    }

    #[test]
    fn parses_video_frame_requests() {
        let u = format!(
            "{ORIGIN}{VIDEO_FRAME_PATH}?src=https%3A%2F%2Fkhepri.invalid%2Fassets%2Fa.mp4&t=1.5"
        );
        assert_eq!(
            parse_video_frame(&u),
            Some(("https://khepri.invalid/assets/a.mp4".into(), 1.5))
        );
        assert_eq!(
            parse_video_frame(&format!("{ORIGIN}{VIDEO_FRAME_PATH}?src=x&t=-1")),
            None
        );
        assert_eq!(
            parse_video_frame(&format!("{ORIGIN}{VIDEO_FRAME_PATH}?t=1")),
            None
        );
        assert_eq!(
            parse_video_frame("https://evil.com/__khepri/video-frame?src=x&t=1"),
            None
        );
    }

    #[test]
    fn blocks_foreign_origins() {
        let root = bundle();
        for url in [
            "https://example.com/",
            "http://khepri.invalid/",
            "https://khepri.invalid.evil.com/x",
            "http://169.254.169.254/latest/meta-data",
            "file:///etc/passwd",
        ] {
            assert!(matches!(resolve(&root, url), Resolved::Foreign), "{url}");
        }
    }

    #[test]
    fn refuses_traversal() {
        let root = bundle();
        for p in [
            "/../etc/passwd",
            "/%2e%2e/secret",
            "/assets/..%2f..%2fx",
            "/a\\..\\b",
            "/%zz",
        ] {
            assert!(
                matches!(resolve(&root, &format!("{ORIGIN}{p}")), Resolved::NotFound),
                "{p}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlinks_leaving_the_bundle() {
        let root = bundle();
        let link = root.join("escape");
        let _ = std::fs::remove_file(&link);
        std::os::unix::fs::symlink("/etc/hosts", &link).unwrap();
        assert!(matches!(
            resolve(&root, &format!("{ORIGIN}/escape")),
            Resolved::NotFound
        ));
    }
}
