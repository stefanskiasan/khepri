//! Browser management: install a pinned, hash-verified `chrome-headless-shell`
//! and launch it hardened, controlled over a pipe (no debugging port).
//!
//! Security invariants (see SECURITY.md):
//! - The Chrome sandbox is never disabled. If Chrome cannot start sandboxed,
//!   launching fails with an explanation.
//! - Every download is verified against a SHA-256 pinned in this source file.
//! - The network is dead by default: DNS resolves nothing and the proxy is a
//!   black hole. Khepri serves page assets itself through CDP `Fetch`.

mod install;
mod launch;

pub use install::{
    CHROME_VERSION, InstallError, cache_dir, current_platform, install, installed_executable,
};
pub use launch::{Browser, Gl, LaunchError, LaunchOptions};

use std::path::PathBuf;

/// A browser executable and whether it is the pinned, verified build.
#[derive(Debug, Clone)]
pub struct Executable {
    pub path: PathBuf,
    pub verified: bool,
}

/// Finds the browser to use: `KHEPRI_CHROME` (unverified, explicit opt-in)
/// or the pinned build in the cache.
///
/// # Errors
/// Returns [`InstallError::NotInstalled`] if no browser is available.
pub fn locate() -> Result<Executable, InstallError> {
    if let Some(p) = std::env::var_os("KHEPRI_CHROME") {
        return Ok(Executable {
            path: PathBuf::from(p),
            verified: false,
        });
    }
    installed_executable().map(|path| Executable {
        path,
        verified: true,
    })
}
