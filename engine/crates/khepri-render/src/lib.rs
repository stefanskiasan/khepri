//! Render orchestration: launch browser → serve bundle → seek → capture → encode.
//!
//! Page protocol (implemented by `@khepri/vanilla` and future adapters):
//! ```text
//! window.__khepri = {
//!   protocol: 1,
//!   ready: Promise<void>,
//!   meta: { id, fps: [num, den], durationInFrames, width, height },
//!   seek(frame: number): Promise<void>,   // resolves when the frame is drawn
//! }
//! ```
//! Props are injected before any page script runs as `window.__khepriProps`.

pub mod serve;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use khepri_browser::{Browser, LaunchOptions};
use khepri_cdp::{CdpError, Event, Session};
use khepri_encode::{Codec, EncodeOptions, Encoder};
use khepri_time::FrameRate;
use serde_json::{Value, json};
use std::fmt;
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::mpsc::Receiver;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

#[derive(Debug)]
pub enum RenderError {
    Bundle(String),
    Browser(String),
    Cdp(CdpError),
    /// JavaScript error in the composition — fails the render loudly.
    Page(String),
    Encode(khepri_encode::EncodeError),
    Invalid(String),
}

impl fmt::Display for RenderError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Bundle(m) => write!(f, "bundle error: {m}"),
            Self::Cdp(e) => write!(f, "{e}"),
            Self::Page(m) => write!(f, "composition error: {m}"),
            Self::Encode(e) => write!(f, "{e}"),
            Self::Browser(m) | Self::Invalid(m) => write!(f, "{m}"),
        }
    }
}

impl std::error::Error for RenderError {}

impl From<CdpError> for RenderError {
    fn from(e: CdpError) -> Self {
        Self::Cdp(e)
    }
}

impl From<khepri_encode::EncodeError> for RenderError {
    fn from(e: khepri_encode::EncodeError) -> Self {
        Self::Encode(e)
    }
}

#[derive(Debug, Clone)]
pub struct RenderOptions {
    /// Directory containing `index.html` and the composition bundle.
    pub bundle: PathBuf,
    pub output: PathBuf,
    pub chrome: PathBuf,
    pub ffmpeg: PathBuf,
    /// JSON props (validated by the page against the composition schema).
    pub props: Option<Value>,
    /// Restrict to a frame range (end exclusive).
    pub frames: Option<Range<u64>>,
    pub crf: u8,
    pub verbose: bool,
}

#[derive(Debug, Clone)]
pub struct Meta {
    pub id: String,
    pub fps: FrameRate,
    pub duration_in_frames: u64,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone)]
pub struct RenderReport {
    pub meta: Meta,
    pub frames: u64,
    pub elapsed: Duration,
    pub blocked_requests: Vec<String>,
}

#[derive(Default)]
struct PageState {
    errors: Vec<String>,
    blocked: Vec<String>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

const READY_TIMEOUT: Duration = Duration::from_secs(30);
const FRAME_TIMEOUT: Duration = Duration::from_secs(30);

/// Renders a bundle to a video file. `progress` gets (done, total).
///
/// # Errors
/// Any browser, page, or encoder failure aborts the render; partial output is
/// deleted.
pub fn render(
    opts: &RenderOptions,
    mut progress: impl FnMut(u64, u64),
) -> Result<RenderReport, RenderError> {
    let started = Instant::now();
    let root = opts
        .bundle
        .canonicalize()
        .map_err(|e| RenderError::Bundle(format!("{}: {e}", opts.bundle.display())))?;
    if !root.join("index.html").is_file() {
        return Err(RenderError::Bundle(format!(
            "{} has no index.html",
            root.display()
        )));
    }

    let (browser, events) = Browser::launch(&LaunchOptions {
        executable: opts.chrome.clone(),
        extra_args: vec![],
    })
    .map_err(|e| RenderError::Browser(e.to_string()))?;

    let target = browser.cdp().call(
        "Target.createTarget",
        json!({ "url": "about:blank" }),
        None,
        khepri_cdp::DEFAULT_TIMEOUT,
    )?;
    let target_id = target["targetId"].as_str().unwrap_or_default().to_owned();
    let attached = browser.cdp().call(
        "Target.attachToTarget",
        json!({ "targetId": target_id, "flatten": true }),
        None,
        khepri_cdp::DEFAULT_TIMEOUT,
    )?;
    let session = browser.cdp().session(
        attached["sessionId"]
            .as_str()
            .ok_or_else(|| RenderError::Browser("no session id".into()))?,
    );

    let state = Arc::new(Mutex::new(PageState::default()));
    spawn_dispatcher(
        events,
        session.clone(),
        root.clone(),
        Arc::clone(&state),
        opts.verbose,
    );

    let result = run(opts, &session, &state, &mut progress);
    browser.close();

    match result {
        Ok((meta, frames)) => Ok(RenderReport {
            meta,
            frames,
            elapsed: started.elapsed(),
            blocked_requests: std::mem::take(&mut lock(&state).blocked),
        }),
        Err(e) => {
            let _ = std::fs::remove_file(&opts.output);
            Err(e)
        }
    }
}

fn run(
    opts: &RenderOptions,
    session: &Session,
    state: &Arc<Mutex<PageState>>,
    progress: &mut impl FnMut(u64, u64),
) -> Result<(Meta, u64), RenderError> {
    // Every request goes through us; nothing reaches the network.
    session.call(
        "Fetch.enable",
        json!({ "patterns": [{ "urlPattern": "*", "requestStage": "Request" }] }),
    )?;
    session.call("Runtime.enable", json!({}))?;
    session.call("Page.enable", json!({}))?;
    // Browser-generated messages (CSP violations, blocked loads).
    session.call("Log.enable", json!({}))?;

    let props = opts.props.clone().unwrap_or(Value::Null);
    let props_literal = serde_json::to_string(&serde_json::to_string(&props).unwrap_or_default())
        .unwrap_or_else(|_| "\"null\"".into());
    session.call(
        "Page.addScriptToEvaluateOnNewDocument",
        json!({ "source": format!(
            "Object.defineProperty(window, '__khepriProps', {{ value: Object.freeze(JSON.parse({props_literal})), configurable: false, writable: false }});"
        )}),
    )?;

    session.call(
        "Page.navigate",
        json!({ "url": format!("{}/index.html", serve::ORIGIN) }),
    )?;
    let meta = wait_ready(session, state)?;

    session.call(
        "Emulation.setDeviceMetricsOverride",
        json!({ "width": meta.width, "height": meta.height, "deviceScaleFactor": 1, "mobile": false }),
    )?;

    let range = opts.frames.clone().unwrap_or(0..meta.duration_in_frames);
    if range.start >= range.end || range.end > meta.duration_in_frames {
        return Err(RenderError::Invalid(format!(
            "frame range {}-{} is outside 0-{}",
            range.start,
            range.end.saturating_sub(1),
            meta.duration_in_frames.saturating_sub(1)
        )));
    }
    let total = range.end - range.start;

    let mut encoder = Encoder::spawn(
        &opts.ffmpeg,
        &EncodeOptions {
            output: opts.output.clone(),
            fps: meta.fps,
            codec: Codec::H264,
            crf: opts.crf,
        },
    )?;

    for (i, frame) in range.enumerate() {
        let step = (|| -> Result<Vec<u8>, RenderError> {
            evaluate(
                session,
                &format!("window.__khepri.seek({frame})"),
                FRAME_TIMEOUT,
            )?;
            check_page(state)?;
            let shot = session.call_with_timeout(
                "Page.captureScreenshot",
                json!({ "format": "png", "fromSurface": true, "captureBeyondViewport": false, "optimizeForSpeed": false }),
                FRAME_TIMEOUT,
            )?;
            B64.decode(shot["data"].as_str().unwrap_or_default())
                .map_err(|e| RenderError::Browser(format!("bad screenshot data: {e}")))
        })();
        match step {
            Ok(png) => {
                if let Err(e) = encoder.push_png(&png) {
                    // FFmpeg died: surface its own error message.
                    return Err(match encoder.finish() {
                        Err(enc) => enc.into(),
                        Ok(()) => e.into(),
                    });
                }
            }
            Err(e) => {
                encoder.abort();
                return Err(e);
            }
        }
        progress(i as u64 + 1, total);
    }
    encoder.finish()?;
    Ok((meta, total))
}

fn check_page(state: &Arc<Mutex<PageState>>) -> Result<(), RenderError> {
    let s = lock(state);
    if let Some(e) = s.errors.first() {
        return Err(RenderError::Page(e.clone()));
    }
    Ok(())
}

fn describe_exception(details: &Value) -> String {
    let ex = &details["exception"];
    let text = ex["description"]
        .as_str()
        .or_else(|| ex["value"].as_str())
        .or_else(|| details["text"].as_str())
        .unwrap_or("unknown error");
    let loc = match (details["url"].as_str(), details["lineNumber"].as_i64()) {
        (Some(u), Some(l)) if !u.is_empty() => format!("\n    at {u}:{}", l + 1),
        _ => String::new(),
    };
    format!("{text}{loc}")
}

fn evaluate(session: &Session, expr: &str, timeout: Duration) -> Result<Value, RenderError> {
    let r = session.call_with_timeout(
        "Runtime.evaluate",
        json!({ "expression": expr, "awaitPromise": true, "returnByValue": true }),
        timeout,
    )?;
    if let Some(details) = r.get("exceptionDetails") {
        return Err(RenderError::Page(describe_exception(details)));
    }
    Ok(r["result"]["value"].clone())
}

fn wait_ready(session: &Session, state: &Arc<Mutex<PageState>>) -> Result<Meta, RenderError> {
    let ms = READY_TIMEOUT.as_millis();
    let expr = format!(
        "(async () => {{
            const t0 = Date.now();
            while (!window.__khepri) {{
                if (Date.now() - t0 > {ms}) throw new Error('the page never registered window.__khepri — does the bundle call mount()?');
                await new Promise(r => setTimeout(r, 10));
            }}
            if (window.__khepri.protocol !== 1) throw new Error('unsupported Khepri page protocol ' + window.__khepri.protocol);
            await window.__khepri.ready;
            return window.__khepri.meta;
        }})()"
    );
    let meta = evaluate(session, &expr, READY_TIMEOUT + Duration::from_secs(5));
    // Prefer an earlier, more specific page error (e.g. a module that threw).
    check_page(state)?;
    parse_meta(&meta?)
}

fn parse_meta(v: &Value) -> Result<Meta, RenderError> {
    let bad = |what: &str| RenderError::Page(format!("invalid composition meta: {what} ({v})"));
    let fps = v["fps"].as_array().ok_or_else(|| bad("fps"))?;
    let (Some(n), Some(d)) = (
        fps.first().and_then(Value::as_i64),
        fps.get(1).and_then(Value::as_i64),
    ) else {
        return Err(bad("fps"));
    };
    let fps = FrameRate::new(n, d).map_err(|_| bad("fps"))?;
    let dim = |k: &str| {
        v[k].as_u64()
            .and_then(|x| u32::try_from(x).ok())
            .filter(|x| *x > 0 && *x <= 16_384 && x % 2 == 0)
            .ok_or_else(|| bad(k))
    };
    Ok(Meta {
        id: v["id"].as_str().unwrap_or("composition").to_owned(),
        fps,
        duration_in_frames: v["durationInFrames"]
            .as_u64()
            .filter(|d| *d > 0)
            .ok_or_else(|| bad("durationInFrames"))?,
        width: dim("width")?,
        height: dim("height")?,
    })
}

fn spawn_dispatcher(
    events: Receiver<Event>,
    session: Session,
    root: PathBuf,
    state: Arc<Mutex<PageState>>,
    verbose: bool,
) {
    std::thread::Builder::new()
        .name("khepri-dispatch".into())
        .spawn(move || {
            for ev in events {
                match ev.method.as_str() {
                    "Fetch.requestPaused" => handle_fetch(&session, &root, &state, &ev.params),
                    "Runtime.exceptionThrown" => {
                        let msg = describe_exception(&ev.params["exceptionDetails"]);
                        lock(&state).errors.push(msg);
                    }
                    "Log.entryAdded" => {
                        let entry = &ev.params["entry"];
                        let text = entry["text"].as_str().unwrap_or_default();
                        if text.contains("Content Security Policy")
                            || text.contains("ERR_BLOCKED_BY_CLIENT")
                        {
                            let target = blocked_target(text);
                            let mut st = lock(&state);
                            if !st.blocked.contains(&target) {
                                st.blocked.push(target);
                            }
                        } else if verbose {
                            eprintln!("[browser] {text}");
                        }
                    }
                    "Inspector.targetCrashed" => {
                        lock(&state).errors.push("the page crashed".into());
                    }
                    "Runtime.consoleAPICalled" if verbose => {
                        let args: Vec<String> = ev.params["args"]
                            .as_array()
                            .map(|a| {
                                a.iter()
                                    .map(|x| {
                                        x["value"]
                                            .as_str()
                                            .map(str::to_owned)
                                            .or_else(|| {
                                                x["description"].as_str().map(str::to_owned)
                                            })
                                            .unwrap_or_else(|| x["value"].to_string())
                                    })
                                    .collect()
                            })
                            .unwrap_or_default();
                        eprintln!(
                            "[page:{}] {}",
                            ev.params["type"].as_str().unwrap_or("log"),
                            args.join(" ")
                        );
                    }
                    _ => {}
                }
            }
        })
        .expect("failed to spawn dispatcher thread");
}

fn handle_fetch(session: &Session, root: &Path, state: &Arc<Mutex<PageState>>, params: &Value) {
    let Some(id) = params["requestId"].as_str() else {
        return;
    };
    let url = params["request"]["url"].as_str().unwrap_or_default();
    let result = match serve::resolve(root, url) {
        serve::Resolved::File { path, mime } => match std::fs::read(&path) {
            Ok(body) => {
                let mut headers = vec![
                    json!({ "name": "Content-Type", "value": mime }),
                    json!({ "name": "X-Content-Type-Options", "value": "nosniff" }),
                    json!({ "name": "Cache-Control", "value": "no-store" }),
                ];
                if mime.starts_with("text/html") {
                    headers.push(json!({ "name": "Content-Security-Policy", "value": serve::CSP }));
                }
                session.call(
                    "Fetch.fulfillRequest",
                    json!({ "requestId": id, "responseCode": 200, "responseHeaders": headers, "body": B64.encode(body) }),
                )
            }
            Err(_) => not_found(session, id),
        },
        serve::Resolved::NotFound => not_found(session, id),
        serve::Resolved::Foreign => {
            lock(state).blocked.push(url.to_owned());
            session.call(
                "Fetch.failRequest",
                json!({ "requestId": id, "errorReason": "BlockedByClient" }),
            )
        }
    };
    let _ = result;
}

/// Extracts the refused URL from a browser message like
/// "Refused to connect to 'https://x/' because it violates ...".
fn blocked_target(text: &str) -> String {
    let quoted = text
        .split_once('\'')
        .and_then(|(_, rest)| rest.split_once('\''))
        .map(|(url, _)| url);
    let bare = || {
        text.split_whitespace()
            .find(|w| w.starts_with("http://") || w.starts_with("https://"))
            .map(|w| w.trim_end_matches(['.', ',', ';']))
    };
    quoted
        .or_else(bare)
        .unwrap_or(text)
        .chars()
        .take(200)
        .collect()
}

fn not_found(session: &Session, id: &str) -> Result<Value, CdpError> {
    session.call(
        "Fetch.fulfillRequest",
        json!({ "requestId": id, "responseCode": 404, "responseHeaders": [{ "name": "Content-Type", "value": "text/plain" }], "body": B64.encode("not found") }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_blocked_urls() {
        assert_eq!(
            blocked_target(
                "Refused to connect to 'https://example.com/x?y=1' because it violates the following Content Security Policy directive"
            ),
            "https://example.com/x?y=1"
        );
        assert_eq!(
            blocked_target("net::ERR_BLOCKED_BY_CLIENT"),
            "net::ERR_BLOCKED_BY_CLIENT"
        );
    }

    #[test]
    fn parses_valid_meta() {
        let m = parse_meta(&json!({"id": "x", "fps": [30000, 1001], "durationInFrames": 90, "width": 1920, "height": 1080})).unwrap();
        assert_eq!(m.fps, FrameRate::ntsc_30());
        assert_eq!((m.width, m.height, m.duration_in_frames), (1920, 1080, 90));
    }

    #[test]
    fn rejects_bad_meta() {
        for v in [
            json!({"fps": [0, 1], "durationInFrames": 1, "width": 2, "height": 2}),
            json!({"fps": [30, 1], "durationInFrames": 0, "width": 2, "height": 2}),
            json!({"fps": [30, 1], "durationInFrames": 1, "width": 3, "height": 2}),
            json!({"fps": [30, 1], "durationInFrames": 1, "width": 2, "height": 99999}),
            json!({"fps": "30", "durationInFrames": 1, "width": 2, "height": 2}),
        ] {
            assert!(parse_meta(&v).is_err(), "{v}");
        }
    }
}
