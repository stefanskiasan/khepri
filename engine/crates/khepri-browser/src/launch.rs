use khepri_cdp::{Cdp, CdpError, Event};
use serde_json::json;
use std::collections::VecDeque;
use std::fmt;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::Receiver;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[derive(Debug)]
pub enum LaunchError {
    Io(std::io::Error),
    Unsupported(&'static str),
    /// Chrome exited during startup; carries its last stderr lines.
    StartupFailed {
        stderr: String,
    },
    Cdp(CdpError),
}

impl fmt::Display for LaunchError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(e) => write!(f, "could not start the browser: {e}"),
            Self::Unsupported(why) => f.write_str(why),
            Self::StartupFailed { stderr } => {
                write!(f, "the browser exited during startup.")?;
                if stderr.contains("sandbox") || stderr.contains("no-sandbox") {
                    write!(
                        f,
                        "\nKhepri never disables Chrome's sandbox. If you run as root or in a container,\n\
                         run as an unprivileged user or enable user namespaces (see SECURITY.md)."
                    )?;
                }
                if !stderr.is_empty() {
                    write!(f, "\n--- browser stderr ---\n{stderr}")?;
                }
                Ok(())
            }
            Self::Cdp(e) => write!(f, "browser protocol error: {e}"),
        }
    }
}

impl std::error::Error for LaunchError {}

impl From<std::io::Error> for LaunchError {
    fn from(e: std::io::Error) -> Self {
        Self::Io(e)
    }
}

#[derive(Debug, Clone)]
pub struct LaunchOptions {
    pub executable: PathBuf,
    /// Extra flags. Flags that weaken security are rejected.
    pub extra_args: Vec<String>,
    /// WebGL/WebGPU in the page (off unless the user asks for it).
    pub gl: Gl,
}

/// How the page may use WebGL (and WebGPU).
///
/// Composition code is untrusted, and the 3D APIs are a large attack
/// surface, so they stay off unless the user asks for them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Gl {
    /// No 3D APIs at all (the default).
    #[default]
    Off,
    /// WebGL on SwiftShader, Chrome's CPU renderer: the same pixels on every
    /// machine with the same Khepri and CPU architecture (x86-64 and arm64
    /// round slightly differently), slower than a GPU.
    Cpu,
    /// WebGL on the machine's GPU: fast, but pixels may differ between GPUs
    /// and drivers (reproducible on the same machine).
    Gpu,
}

impl Gl {
    /// The Chrome flags for this mode.
    #[must_use]
    pub fn args(self) -> &'static [&'static str] {
        match self {
            Self::Off => &["--disable-3d-apis"],
            // Chrome calls this "unsafe" because SwiftShader is not meant
            // as a fallback for arbitrary websites; it still runs inside
            // Chrome's GPU process sandbox. Khepri only uses it on request.
            Self::Cpu => &["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
            Self::Gpu => &["--enable-gpu"],
        }
    }

    /// Parses `off`, `cpu` or `gpu`.
    #[must_use]
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "off" => Some(Self::Off),
            "cpu" => Some(Self::Cpu),
            "gpu" => Some(Self::Gpu),
            _ => None,
        }
    }

    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Cpu => "cpu",
            Self::Gpu => "gpu",
        }
    }
}

/// Flags Khepri refuses to pass, even on request.
const FORBIDDEN_FLAGS: &[&str] = &[
    "--no-sandbox",
    "--disable-setuid-sandbox",
    "--disable-web-security",
    "--remote-debugging-port",
    "--remote-debugging-address",
    "--remote-debugging-io-pipes",
    "--allow-file-access-from-files",
    "--ignore-certificate-errors",
    "--disable-site-isolation-trials",
    "--single-process",
    "--no-zygote",
];

fn base_args(profile: &Path, gl: Gl) -> Vec<String> {
    let mut a: Vec<String> = [
        "--remote-debugging-pipe",
        "--headless",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-sync",
        "--disable-default-apps",
        "--disable-component-update",
        "--disable-background-networking",
        "--disable-domain-reliability",
        "--disable-breakpad",
        "--metrics-recording-only",
        "--mute-audio",
        "--hide-scrollbars",
        // Rendering consistency.
        "--force-color-profile=srgb",
        "--force-device-scale-factor=1",
        "--font-render-hinting=none",
        "--disable-lcd-text",
        // Paint only once every compositor stage (incl. raster and image
        // decode) is done, and never draw images as placeholders while they
        // decode. Without these, `khepri verify` saw flaky anti-aliasing at
        // rounded clips around images.
        "--run-all-compositor-stages-before-draw",
        "--disable-checker-imaging",
        "--disable-image-animation-resync",
        // Never let background throttling change timing.
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
        // Network is dead by default; Khepri serves assets via CDP Fetch.
        "--host-resolver-rules=MAP * ~NOTFOUND",
        "--proxy-server=127.0.0.1:9",
        "--proxy-bypass-list=<-loopback>",
        "--webrtc-ip-handling-policy=disable_non_proxied_udp",
        "--force-webrtc-ip-handling-policy",
        "--disable-quic",
    ]
    .into_iter()
    .map(String::from)
    .collect();
    a.extend(gl.args().iter().map(|s| (*s).to_owned()));
    a.push(format!("--user-data-dir={}", profile.display()));
    a.push("about:blank".into());
    a
}

fn unique_profile_dir() -> std::io::Result<PathBuf> {
    let base = std::env::temp_dir();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    for attempt in 0..100u32 {
        let dir = base.join(format!(
            "khepri-profile-{}-{nanos:x}-{attempt}",
            std::process::id()
        ));
        // Private (0700): the profile holds the page's cache and storage.
        #[allow(unused_mut)] // only changed on Unix
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        match builder.create(&dir) {
            Ok(()) => return Ok(dir),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e),
        }
    }
    Err(std::io::Error::other(
        "could not create a profile directory",
    ))
}

/// A running, hardened browser. Killed and cleaned up on drop.
pub struct Browser {
    child: Child,
    cdp: Cdp,
    profile: PathBuf,
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
}

impl Browser {
    /// Launches the browser and verifies the protocol connection.
    ///
    /// # Errors
    /// Rejects forbidden flags; reports startup failures with stderr.
    pub fn launch(opts: &LaunchOptions) -> Result<(Self, Receiver<Event>), LaunchError> {
        for arg in &opts.extra_args {
            if FORBIDDEN_FLAGS
                .iter()
                .any(|f| arg == f || arg.starts_with(&format!("{f}=")))
            {
                return Err(LaunchError::Unsupported(
                    "refusing a browser flag that weakens Khepri's security model",
                ));
            }
        }
        let profile = unique_profile_dir()?;
        let mut cmd = Command::new(&opts.executable);
        cmd.args(base_args(&profile, opts.gl))
            .args(&opts.extra_args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());

        let (child, cdp, events) = spawn_with_pipe(cmd)?;
        let mut browser = Self {
            child,
            cdp,
            profile,
            stderr_tail: Arc::default(),
        };
        browser.capture_stderr();

        match browser.cdp.call(
            "Browser.getVersion",
            json!({}),
            None,
            Duration::from_secs(20),
        ) {
            Ok(_) => Ok((browser, events)),
            Err(CdpError::Closed | CdpError::Timeout { .. }) => {
                let _ = browser.child.wait();
                std::thread::sleep(Duration::from_millis(50));
                Err(LaunchError::StartupFailed {
                    stderr: browser.stderr(),
                })
            }
            Err(e) => Err(LaunchError::Cdp(e)),
        }
    }

    #[must_use]
    pub fn cdp(&self) -> &Cdp {
        &self.cdp
    }

    /// The last lines Chrome wrote to stderr.
    #[must_use]
    pub fn stderr(&self) -> String {
        let tail = self
            .stderr_tail
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        tail.iter().cloned().collect::<Vec<_>>().join("\n")
    }

    fn capture_stderr(&mut self) {
        let Some(stderr) = self.child.stderr.take() else {
            return;
        };
        let tail = Arc::clone(&self.stderr_tail);
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                let mut t = tail.lock().unwrap_or_else(PoisonError::into_inner);
                if t.len() == 40 {
                    t.pop_front();
                }
                t.push_back(line);
            }
        });
    }

    /// Closes the browser gracefully, then forcefully.
    pub fn close(mut self) {
        self.shutdown();
    }

    fn shutdown(&mut self) {
        let _ = self
            .cdp
            .call("Browser.close", json!({}), None, Duration::from_secs(3));
        for _ in 0..30 {
            if matches!(self.child.try_wait(), Ok(Some(_))) {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.profile);
    }
}

impl Drop for Browser {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(unix)]
fn spawn_with_pipe(mut cmd: Command) -> Result<(Child, Cdp, Receiver<Event>), LaunchError> {
    use command_fds::{CommandFdExt, FdMapping};
    use std::os::fd::OwnedFd;

    // Chrome reads commands from fd 3 and writes replies to fd 4.
    let (child_in, to_chrome) = std::io::pipe()?;
    let (from_chrome, child_out) = std::io::pipe()?;
    cmd.fd_mappings(vec![
        FdMapping {
            parent_fd: OwnedFd::from(child_in),
            child_fd: 3,
        },
        FdMapping {
            parent_fd: OwnedFd::from(child_out),
            child_fd: 4,
        },
    ])
    .map_err(|e| LaunchError::Io(std::io::Error::other(e.to_string())))?;
    let child = cmd.spawn()?;
    // Drop our copies of the child's pipe ends so EOF is seen on exit.
    drop(cmd);
    let (cdp, events) = Cdp::start(from_chrome, to_chrome)?;
    Ok((child, cdp, events))
}

#[cfg(windows)]
fn spawn_with_pipe(mut cmd: Command) -> Result<(Child, Cdp, Receiver<Event>), LaunchError> {
    use std::os::windows::io::{AsRawHandle, OwnedHandle};

    // Windows has no fd 3/4. Chrome instead adopts two inherited pipe handles
    // named by --remote-debugging-io-pipes=<read>,<write> (the same mechanism
    // ChromeDriver uses). Inherited handles keep their values in the child.
    let (child_in, to_chrome) = std::io::pipe()?;
    let (from_chrome, child_out) = std::io::pipe()?;
    let child_in = OwnedHandle::from(child_in);
    let child_out = OwnedHandle::from(child_out);
    cmd.arg(format!(
        "--remote-debugging-io-pipes={},{}",
        child_in.as_raw_handle().addr(),
        child_out.as_raw_handle().addr()
    ));
    let child = {
        // Only one launch at a time may have inheritable pipe ends, or a
        // concurrently started browser would inherit (and hold open) ours.
        static SPAWN: Mutex<()> = Mutex::new(());
        let _guard = SPAWN.lock().unwrap_or_else(PoisonError::into_inner);
        win::set_inheritable(&child_in)?;
        win::set_inheritable(&child_out)?;
        cmd.spawn()?
    };
    // Close our copies of the child's ends so EOF is seen when Chrome exits.
    drop((child_in, child_out));
    let (cdp, events) = Cdp::start(from_chrome, to_chrome)?;
    Ok((child, cdp, events))
}

/// The one Win32 call std has no safe wrapper for. This is the only unsafe
/// code in Khepri (the crate lowers `unsafe_code` from forbid to deny for it).
#[cfg(windows)]
#[allow(unsafe_code)]
mod win {
    use std::os::windows::io::{AsRawHandle, OwnedHandle};

    const HANDLE_FLAG_INHERIT: u32 = 0x1;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn SetHandleInformation(handle: *mut core::ffi::c_void, mask: u32, flags: u32) -> i32;
    }

    /// Lets child processes inherit `handle`.
    pub fn set_inheritable(handle: &OwnedHandle) -> std::io::Result<()> {
        // SAFETY: `handle` is a valid, open handle borrowed for the duration
        // of the call; SetHandleInformation only changes its flags.
        let ok = unsafe {
            SetHandleInformation(
                handle.as_raw_handle(),
                HANDLE_FLAG_INHERIT,
                HANDLE_FLAG_INHERIT,
            )
        };
        if ok == 0 {
            Err(std::io::Error::last_os_error())
        } else {
            Ok(())
        }
    }
}

#[cfg(not(any(unix, windows)))]
fn spawn_with_pipe(_cmd: Command) -> Result<(Child, Cdp, Receiver<Event>), LaunchError> {
    Err(LaunchError::Unsupported(
        "the browser pipe transport is not implemented for this platform",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base_args_never_weaken_security() {
        for gl in [Gl::Off, Gl::Cpu, Gl::Gpu] {
            let args = base_args(Path::new("/tmp/x"), gl);
            for f in FORBIDDEN_FLAGS {
                assert!(!args.iter().any(|a| a.starts_with(f)), "{f}");
            }
        }
        let args = base_args(Path::new("/tmp/x"), Gl::Off);
        assert!(args.contains(&"--remote-debugging-pipe".to_owned()));
        assert!(args.contains(&"--disable-3d-apis".to_owned()));
    }

    #[test]
    fn gl_modes() {
        for gl in [Gl::Off, Gl::Cpu, Gl::Gpu] {
            assert_eq!(Gl::parse(gl.name()), Some(gl));
        }
        assert_eq!(Gl::parse("vulkan"), None);
        assert_eq!(Gl::default(), Gl::Off);
        assert!(!base_args(Path::new("/x"), Gl::Cpu).contains(&"--disable-3d-apis".to_owned()));
    }

    #[test]
    fn rejects_forbidden_extra_flags() {
        let opts = LaunchOptions {
            executable: PathBuf::from("/nonexistent"),
            extra_args: vec!["--no-sandbox".into()],
            gl: Gl::Off,
        };
        assert!(matches!(
            Browser::launch(&opts),
            Err(LaunchError::Unsupported(_))
        ));
    }
}
