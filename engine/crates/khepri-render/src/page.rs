//! One browser, many pages. A single dispatcher thread routes CDP events to
//! the page (session) they belong to: it serves assets, blocks foreign
//! requests, and records page errors and determinism violations.

use crate::{RenderError, serve};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use khepri_browser::{Browser, LaunchOptions};
use khepri_cdp::{CdpError, Event, Session};
use khepri_time::{FrameRate, Rational};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::mpsc::Receiver;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

/// Shared with the player/studio (`runtime/clock.js`), so preview and render
/// run the exact same clock.
const CLOCK_JS: &str = include_str!("../../../../runtime/clock.js");
/// Layout measurements for `khepri check`.
const CHECK_JS: &str = include_str!("../../../../runtime/check.js");
const READY_TIMEOUT: Duration = Duration::from_secs(30);
const FRAME_TIMEOUT: Duration = Duration::from_secs(30);

pub(crate) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

#[derive(Debug, Clone)]
pub struct Meta {
    pub id: String,
    pub fps: FrameRate,
    pub duration_in_frames: u64,
    pub width: u32,
    pub height: u32,
    /// All sizes the composition offers (labels like "16:9" or "1080x1920").
    pub sizes: Vec<String>,
}

/// Per-page render settings.
#[derive(Debug, Clone, Default)]
pub struct PageConfig {
    pub props: Value,
    pub seed: String,
    /// Which of the composition's sizes to render (label or index).
    pub size: Option<String>,
    /// Transparent page background (for alpha formats).
    pub transparent: bool,
}

#[derive(Default)]
struct PageState {
    errors: Vec<String>,
    /// The clock (with this page's seed) injected into the page's workers.
    worker_clock: String,
}

struct Shared {
    root: PathBuf,
    verbose: bool,
    ffmpeg: Option<PathBuf>,
    pages: Mutex<HashMap<String, Arc<Mutex<PageState>>>>,
    /// Dedicated-worker sessions → the page session that started them.
    workers: Mutex<HashMap<String, String>>,
    blocked: Mutex<Vec<String>>,
    /// Opened video sources (probed once, decoded in cached batches).
    videos: Mutex<HashMap<PathBuf, Arc<khepri_encode::video::VideoSource>>>,
}

/// A running browser plus the dispatcher.
pub(crate) struct Engine {
    browser: Browser,
    shared: Arc<Shared>,
}

impl Engine {
    pub fn start(
        chrome: &Path,
        root: PathBuf,
        verbose: bool,
        ffmpeg: Option<PathBuf>,
        gl: khepri_browser::Gl,
    ) -> Result<Self, RenderError> {
        let (browser, events) = Browser::launch(&LaunchOptions {
            executable: chrome.to_path_buf(),
            extra_args: vec![],
            gl,
        })
        .map_err(|e| RenderError::Browser(e.to_string()))?;
        let shared = Arc::new(Shared {
            root,
            verbose,
            ffmpeg,
            pages: Mutex::default(),
            workers: Mutex::default(),
            blocked: Mutex::default(),
            videos: Mutex::default(),
        });
        let cdp = browser.cdp().clone();
        let sh = Arc::clone(&shared);
        std::thread::Builder::new()
            .name("khepri-dispatch".into())
            .spawn(move || dispatch(&events, &cdp, &sh))
            .map_err(|e| RenderError::Browser(format!("cannot spawn dispatcher: {e}")))?;
        Ok(Self { browser, shared })
    }

    /// Opens a page, loads the bundle, waits until ready and starts film time.
    pub fn open_page(&self, config: &PageConfig) -> Result<Page, RenderError> {
        let cdp = self.browser.cdp();
        let target = cdp.call(
            "Target.createTarget",
            json!({ "url": "about:blank" }),
            None,
            khepri_cdp::DEFAULT_TIMEOUT,
        )?;
        let attached = cdp.call(
            "Target.attachToTarget",
            json!({ "targetId": target["targetId"], "flatten": true }),
            None,
            khepri_cdp::DEFAULT_TIMEOUT,
        )?;
        let sid = attached["sessionId"]
            .as_str()
            .ok_or_else(|| RenderError::Browser("no session id".into()))?
            .to_owned();
        let state = Arc::new(Mutex::new(PageState::default()));
        lock(&self.shared.pages).insert(sid.clone(), Arc::clone(&state));
        let page = Page {
            session: cdp.session(sid),
            state,
            meta: None,
        };
        page.load(config)
    }

    pub fn blocked(&self) -> Vec<String> {
        lock(&self.shared.blocked).clone()
    }

    pub fn close(self) {
        self.browser.close();
    }
}

pub struct Page {
    session: Session,
    state: Arc<Mutex<PageState>>,
    meta: Option<Meta>,
}

impl Page {
    pub fn meta(&self) -> &Meta {
        self.meta.as_ref().expect("page is loaded")
    }

    fn load(mut self, config: &PageConfig) -> Result<Self, RenderError> {
        let (props, seed) = (&config.props, config.seed.as_str());
        let s = &self.session;
        // Every request goes through us; nothing reaches the network.
        s.call(
            "Fetch.enable",
            json!({ "patterns": [{ "urlPattern": "*", "requestStage": "Request" }] }),
        )?;
        s.call("Runtime.enable", json!({}))?;
        s.call("Page.enable", json!({}))?;
        s.call("Log.enable", json!({}))?;
        s.call(
            "Emulation.setFocusEmulationEnabled",
            json!({ "enabled": true }),
        )?;
        // Every worker is paused before its first script so the clock can be
        // injected (see `dispatch`); shared and service workers are refused.
        s.call(
            "Target.setAutoAttach",
            json!({ "autoAttach": true, "waitForDebuggerOnStart": true, "flatten": true }),
        )?;

        let clock = clock_source(seed);
        lock(&self.state).worker_clock.clone_from(&clock);
        s.call(
            "Page.addScriptToEvaluateOnNewDocument",
            json!({ "source": clock }),
        )?;
        s.call(
            "Page.addScriptToEvaluateOnNewDocument",
            json!({ "source": CHECK_JS }),
        )?;
        let props_literal =
            serde_json::to_string(&props.to_string()).unwrap_or_else(|_| "\"null\"".into());
        s.call(
            "Page.addScriptToEvaluateOnNewDocument",
            json!({ "source": format!(
                "Object.defineProperty(window, '__khepriProps', {{ value: Object.freeze(JSON.parse({props_literal})), configurable: false, writable: false }});"
            )}),
        )?;

        if let Some(size) = &config.size {
            let literal = serde_json::to_string(size).unwrap_or_else(|_| "null".into());
            s.call(
                "Page.addScriptToEvaluateOnNewDocument",
                json!({ "source": format!("Object.defineProperty(window, '__khepriSize', {{ value: {literal}, configurable: false, writable: false }});") }),
            )?;
        }
        if config.transparent {
            s.call(
                "Emulation.setDefaultBackgroundColorOverride",
                json!({ "color": { "r": 0, "g": 0, "b": 0, "a": 0 } }),
            )?;
        }
        s.call(
            "Page.navigate",
            json!({ "url": format!("{}/index.html", serve::ORIGIN) }),
        )?;
        let meta = self.wait_ready()?;
        self.session.call(
            "Emulation.setDeviceMetricsOverride",
            json!({ "width": meta.width, "height": meta.height, "deviceScaleFactor": 1, "mobile": false }),
        )?;
        self.meta = Some(meta);
        Ok(self)
    }

    fn wait_ready(&self) -> Result<Meta, RenderError> {
        // No Date here: the clock is virtual. Count native-timer ticks instead.
        let ticks = READY_TIMEOUT.as_millis() / 10;
        let expr = format!(
            "(async () => {{
                for (let i = 0; !window.__khepri; i++) {{
                    if (i > {ticks}) throw new Error('the page never registered window.__khepri — does the bundle call mount()?');
                    await new Promise(r => window.__khepriClock.native.setTimeout(r, 10));
                }}
                if (window.__khepri.protocol !== 1) throw new Error('unsupported Khepri page protocol ' + window.__khepri.protocol);
                await window.__khepri.ready;
                await window.__khepriClock.start();
                return window.__khepri.meta;
            }})()"
        );
        let meta = self.evaluate(&expr, READY_TIMEOUT + Duration::from_secs(5));
        // Prefer an earlier, more specific page error (e.g. a module that threw).
        self.check()?;
        parse_meta(&meta?)
    }

    /// Seeks to `frame` (+ `sub`, a fraction of a frame in [0, 1) used for
    /// motion blur) on the virtual clock and captures a lossless PNG.
    pub fn capture(&self, frame: u64, sub: f64) -> Result<Vec<u8>, RenderError> {
        let meta = self.meta();
        let base = meta
            .fps
            .time_of(i64::try_from(frame).unwrap_or(i64::MAX), Rational::ZERO)
            .map_err(|e| RenderError::Invalid(e.to_string()))?
            .to_f64();
        let ms = (base + sub / meta.fps.as_rational().to_f64()) * 1000.0;
        let expr = if sub == 0.0 {
            format!("window.__khepriClock.frame({ms:?}, {frame})")
        } else {
            format!("window.__khepriClock.frame({ms:?}, {frame}, {sub:?})")
        };
        self.evaluate(&expr, FRAME_TIMEOUT)?;
        self.check()?;
        let shot = self.session.call_with_timeout(
            "Page.captureScreenshot",
            json!({ "format": "png", "fromSurface": true, "captureBeyondViewport": false, "optimizeForSpeed": true }),
            FRAME_TIMEOUT,
        )?;
        B64.decode(shot["data"].as_str().unwrap_or_default())
            .map_err(|e| RenderError::Browser(format!("bad screenshot data: {e}")))
    }

    /// Draws `frame` and measures its layout (see `runtime/check.js`).
    /// The previous frame is measured first, so moving elements (entering or
    /// leaving the frame) are told apart from static layout mistakes.
    pub fn check_frame(&self, frame: u64, options: &Value) -> Result<Vec<Value>, RenderError> {
        let call = |f: u64| -> Result<Value, RenderError> {
            self.capture(f, 0.0)?;
            let mut opts = options.clone();
            opts["frame"] = json!(f);
            self.evaluate(&format!("window.__khepriCheck({opts})"), FRAME_TIMEOUT)
        };
        if frame > 0 {
            call(frame - 1)?;
        }
        Ok(call(frame)?.as_array().cloned().unwrap_or_default())
    }

    /// Audio clips the page declared (`window.__khepri.audio`).
    pub fn audio_manifest(&self) -> Result<Vec<Value>, RenderError> {
        let v = self.evaluate("window.__khepri.audio ?? []", FRAME_TIMEOUT)?;
        Ok(v.as_array().cloned().unwrap_or_default())
    }

    /// Named sequences and captions the composition declared (`null` if the
    /// adapter predates them).
    pub fn timeline_manifest(&self) -> Result<Value, RenderError> {
        self.evaluate("window.__khepri.timeline ?? null", FRAME_TIMEOUT)
    }

    fn check(&self) -> Result<(), RenderError> {
        match lock(&self.state).errors.first() {
            Some(e) => Err(RenderError::Page(e.clone())),
            None => Ok(()),
        }
    }

    fn evaluate(&self, expr: &str, timeout: Duration) -> Result<Value, RenderError> {
        let r = self.session.call_with_timeout(
            "Runtime.evaluate",
            json!({ "expression": expr, "awaitPromise": true, "returnByValue": true }),
            timeout,
        )?;
        if let Some(details) = r.get("exceptionDetails") {
            return Err(RenderError::Page(describe_exception(details)));
        }
        Ok(r["result"]["value"].clone())
    }
}

/// The virtual clock for a page and its workers. `workers: true` turns on
/// worker coordination, which needs the engine to inject the clock into each
/// worker (the player/studio preview does not).
fn clock_source(seed: &str) -> String {
    let config = json!({ "seed": seed, "workers": true }).to_string();
    CLOCK_JS.replace("__KHEPRI_CONFIG__", &config)
}

pub fn parse_meta(v: &Value) -> Result<Meta, RenderError> {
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
        sizes: v["sizes"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default(),
    })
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

/// Extracts the refused URL from a browser message like
/// "Refused to connect to 'https://x/' because it violates ...".
pub(crate) fn blocked_target(text: &str) -> String {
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

fn record_blocked(shared: &Shared, what: String) {
    let mut b = lock(&shared.blocked);
    if !b.contains(&what) {
        b.push(what);
    }
}

fn page_error(shared: &Shared, sid: Option<&str>, msg: String) {
    // Errors in a worker belong to the page that started it.
    let parent = sid.and_then(|s| lock(&shared.workers).get(s).cloned());
    let sid = parent.as_deref().or(sid);
    let pages = lock(&shared.pages);
    if let Some(state) = sid.and_then(|s| pages.get(s)) {
        lock(state).errors.push(msg);
    } else {
        // Unknown session: report on every page so the render fails.
        for state in pages.values() {
            lock(state).errors.push(msg.clone());
        }
    }
}

fn dispatch(events: &Receiver<Event>, cdp: &khepri_cdp::Cdp, shared: &Arc<Shared>) {
    for ev in events {
        let sid = ev.session_id.as_deref();
        match ev.method.as_str() {
            "Fetch.requestPaused" => {
                if let Some(sid) = sid {
                    handle_fetch(&cdp.session(sid), shared, &ev.params);
                }
            }
            "Runtime.exceptionThrown" => {
                page_error(
                    shared,
                    sid,
                    describe_exception(&ev.params["exceptionDetails"]),
                );
            }
            "Inspector.targetCrashed" => page_error(shared, sid, "the page crashed".into()),
            "Target.attachedToTarget" => on_attached(cdp, shared, sid, &ev.params),
            "Target.detachedFromTarget" => {
                if let Some(child) = ev.params["sessionId"].as_str() {
                    lock(&shared.workers).remove(child);
                }
            }
            "Debugger.paused" => {
                // A worker stopped before its first script: inject the clock.
                if let Some(sid) = sid.filter(|s| lock(&shared.workers).contains_key(*s)) {
                    let (session, shared) = (cdp.session(sid), Arc::clone(shared));
                    std::thread::spawn(move || inject_worker_clock(&session, &shared));
                }
            }
            "Log.entryAdded" => {
                let text = ev.params["entry"]["text"].as_str().unwrap_or_default();
                if text.contains("Content Security Policy")
                    || text.contains("ERR_BLOCKED_BY_CLIENT")
                {
                    record_blocked(shared, blocked_target(text));
                } else if shared.verbose {
                    eprintln!("[browser] {text}");
                }
            }
            "Runtime.consoleAPICalled" if shared.verbose => {
                let args: Vec<String> = ev.params["args"]
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .map(|x| {
                                x["value"]
                                    .as_str()
                                    .map(str::to_owned)
                                    .or_else(|| x["description"].as_str().map(str::to_owned))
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
}

/// A target attached to one of our pages. Dedicated workers get the virtual
/// clock before any of their own code runs: they wait for the debugger, we
/// set an instrumentation breakpoint before the first script, resume, and on
/// that pause evaluate the clock (`Debugger.paused`). Their requests go
/// through the page's `Fetch` interception like every other request.
fn on_attached(cdp: &khepri_cdp::Cdp, shared: &Arc<Shared>, sid: Option<&str>, params: &Value) {
    let kind = params["targetInfo"]["type"].as_str().unwrap_or("unknown");
    // Our own tabs attach at browser level (no session): ignore.
    let Some(parent) = sid.filter(|s| lock(&shared.pages).contains_key(*s)) else {
        return;
    };
    let Some(child) = params["sessionId"].as_str() else {
        return;
    };
    let session = cdp.session(child);
    if kind == "worker" {
        lock(&shared.workers).insert(child.to_owned(), parent.to_owned());
        let shared = Arc::clone(shared);
        std::thread::spawn(move || {
            let prepared = session
                .call("Debugger.enable", json!({}))
                .and_then(|_| {
                    session.call(
                        "Debugger.setInstrumentationBreakpoint",
                        json!({ "instrumentation": "beforeScriptExecution" }),
                    )
                })
                .and_then(|_| session.call("Runtime.runIfWaitingForDebugger", json!({})))
                .and_then(|_| session.call("Runtime.enable", json!({})));
            if let Err(e) = prepared {
                page_error(
                    &shared,
                    Some(session.id()),
                    format!("Khepri: cannot prepare a worker for film time: {e}"),
                );
            }
        });
        return;
    }
    if let Some(problem) = forbidden_target(kind) {
        page_error(shared, Some(parent), problem);
    }
    let _ = session.call("Runtime.runIfWaitingForDebugger", json!({}));
}

/// Targets a composition may not start, with the reason.
fn forbidden_target(kind: &str) -> Option<String> {
    match kind {
        "shared_worker" => Some(
            "Khepri determinism: the composition started a SharedWorker. It is shared by all pages of a \
             render (parallel pages would see each other's state), so it is not supported; use a \
             dedicated Worker."
                .into(),
        ),
        "service_worker" => Some(
            "Khepri: the composition registered a Service Worker. Service workers outlive the page and \
             intercept requests, so they are not allowed."
                .into(),
        ),
        _ => None,
    }
}

fn inject_worker_clock(session: &Session, shared: &Shared) {
    let parent = lock(&shared.workers).get(session.id()).cloned();
    let state = parent.and_then(|p| lock(&shared.pages).get(&p).cloned());
    let clock = state
        .map(|s| lock(&s).worker_clock.clone())
        .unwrap_or_default();
    let injected = session.call(
        "Runtime.evaluate",
        json!({ "expression": clock, "returnByValue": true }),
    );
    let problem = match &injected {
        Ok(r) => r.get("exceptionDetails").map(describe_exception),
        Err(e) => Some(e.to_string()),
    };
    if let Some(p) = problem {
        page_error(
            shared,
            Some(session.id()),
            format!("Khepri: cannot inject the virtual clock into a worker: {p}"),
        );
    }
    // Disabling the debugger removes the breakpoint and resumes the worker.
    let _ = session.call("Debugger.disable", json!({}));
}

fn handle_fetch(session: &Session, shared: &Arc<Shared>, params: &Value) {
    let Some(id) = params["requestId"].as_str() else {
        return;
    };
    let url = params["request"]["url"].as_str().unwrap_or_default();
    if let Some((src, seconds)) = serve::parse_video_frame(url) {
        // Decoding takes a while: never block the dispatcher.
        let (session, shared, id) = (session.clone(), Arc::clone(shared), id.to_owned());
        std::thread::spawn(move || serve_video_frame(&session, &shared, &id, &src, seconds));
        return;
    }
    let _ = match serve::resolve(&shared.root, url) {
        serve::Resolved::File { path, mime } => match std::fs::read(&path) {
            Ok(body) => {
                let mut headers = vec![
                    json!({ "name": "Content-Type", "value": mime }),
                    json!({ "name": "X-Content-Type-Options", "value": "nosniff" }),
                    json!({ "name": "Cache-Control", "value": "no-store" }),
                ];
                // Worker scripts take their CSP from their own response.
                if mime.starts_with("text/html") || mime.starts_with("text/javascript") {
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
            record_blocked(shared, url.to_owned());
            session.call(
                "Fetch.failRequest",
                json!({ "requestId": id, "errorReason": "BlockedByClient" }),
            )
        }
    };
}

fn fulfill(
    session: &Session,
    id: &str,
    code: u16,
    mime: &str,
    body: &[u8],
) -> Result<Value, CdpError> {
    session.call(
        "Fetch.fulfillRequest",
        json!({ "requestId": id, "responseCode": code, "responseHeaders": [
            { "name": "Content-Type", "value": mime },
            { "name": "Cache-Control", "value": "no-store" },
        ], "body": B64.encode(body) }),
    )
}

/// Serves one decoded video frame: 200 PNG, 410 past the end, 404 unknown
/// source, 500 decode failure (the page turns that into a loud error).
fn serve_video_frame(session: &Session, shared: &Shared, id: &str, src: &str, seconds: f64) {
    let serve::Resolved::File { path, .. } = serve::resolve(&shared.root, src) else {
        let _ = fulfill(session, id, 404, "text/plain", b"video not in bundle");
        return;
    };
    let Some(ffmpeg) = &shared.ffmpeg else {
        let _ = fulfill(
            session,
            id,
            500,
            "text/plain",
            b"ffmpeg is required for video",
        );
        return;
    };
    let source = {
        let mut videos = lock(&shared.videos);
        if let Some(v) = videos.get(&path) {
            Ok(Arc::clone(v))
        } else {
            let opened = khepri_encode::video::find_ffprobe(ffmpeg)
                .ok_or_else(|| "ffprobe not found (it ships with FFmpeg)".to_owned())
                .and_then(|probe| {
                    khepri_encode::video::VideoSource::open(ffmpeg, &probe, &path)
                        .map_err(|e| e.to_string())
                })
                .map(Arc::new);
            if let Ok(v) = &opened {
                videos.insert(path.clone(), Arc::clone(v));
            }
            opened
        }
    };
    let result = source.and_then(|v| v.frame_at(seconds).map_err(|e| e.to_string()));
    let _ = match result {
        Ok(khepri_encode::media::Frame::Png(png)) => fulfill(session, id, 200, "image/png", &png),
        Ok(khepri_encode::media::Frame::PastEnd) => {
            fulfill(session, id, 410, "text/plain", b"past the end of the video")
        }
        Err(e) => fulfill(session, id, 500, "text/plain", e.as_bytes()),
    };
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
            blocked_target("Fetch API cannot load https://a.b/c. Refused to connect"),
            "https://a.b/c"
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

    #[test]
    fn clock_shim_has_config_placeholder() {
        assert!(CLOCK_JS.contains("__KHEPRI_CONFIG__"));
        let clock = clock_source("s\"eed");
        assert!(clock.contains(r#"{"seed":"s\"eed","workers":true}"#));
    }

    #[test]
    fn refuses_shared_and_service_workers() {
        assert!(forbidden_target("shared_worker").is_some_and(|m| m.contains("SharedWorker")));
        assert!(forbidden_target("service_worker").is_some_and(|m| m.contains("Service Worker")));
        assert!(forbidden_target("worker").is_none());
        assert!(forbidden_target("iframe").is_none());
    }
}
