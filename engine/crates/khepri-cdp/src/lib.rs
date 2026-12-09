//! Minimal Chrome DevTools Protocol client.
//!
//! Transport-agnostic: give it any byte reader/writer pair speaking CDP's
//! NUL-delimited JSON framing (as used by `--remote-debugging-pipe`). Khepri
//! uses the pipe transport so no debugging port is ever opened.
//!
//! Threading model: one reader thread routes responses to waiting callers and
//! forwards events to a channel. [`Cdp`] is cheap to clone and may be used
//! from several threads at once (e.g. a fetch handler fulfilling requests
//! while the main thread waits on `Page.navigate`).

use serde_json::{Value, json};
use std::collections::HashMap;
use std::fmt;
use std::io::{BufRead, BufReader, Read, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

/// Default timeout for a single CDP command.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug)]
pub enum CdpError {
    Io(std::io::Error),
    Json(serde_json::Error),
    /// The browser closed the connection (exited or crashed).
    Closed,
    Timeout {
        method: String,
    },
    Protocol {
        method: String,
        code: i64,
        message: String,
    },
}

impl fmt::Display for CdpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(e) => write!(f, "CDP I/O error: {e}"),
            Self::Json(e) => write!(f, "CDP JSON error: {e}"),
            Self::Closed => f.write_str("browser connection closed"),
            Self::Timeout { method } => write!(f, "CDP command {method} timed out"),
            Self::Protocol {
                method,
                code,
                message,
            } => write!(f, "CDP {method} failed ({code}): {message}"),
        }
    }
}

impl std::error::Error for CdpError {}

impl From<serde_json::Error> for CdpError {
    fn from(e: serde_json::Error) -> Self {
        Self::Json(e)
    }
}

/// A CDP event (a message without an `id`).
#[derive(Debug, Clone)]
pub struct Event {
    pub method: String,
    pub params: Value,
    pub session_id: Option<String>,
}

type Reply = Result<Value, CdpError>;
type Pending = Arc<Mutex<HashMap<u64, (String, Sender<Reply>)>>>;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// A connection to a browser. Clone freely.
#[derive(Clone)]
pub struct Cdp {
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    next_id: Arc<AtomicU64>,
    pending: Pending,
}

impl Cdp {
    /// Starts the client. Returns the connection and the event stream; the
    /// stream ends when the browser disconnects.
    ///
    /// # Errors
    /// Fails if the reader thread cannot be spawned.
    pub fn start<R, W>(reader: R, writer: W) -> std::io::Result<(Self, Receiver<Event>)>
    where
        R: Read + Send + 'static,
        W: Write + Send + 'static,
    {
        let pending: Pending = Arc::default();
        let (ev_tx, ev_rx) = mpsc::channel();
        let p = Arc::clone(&pending);
        std::thread::Builder::new()
            .name("khepri-cdp-reader".into())
            .spawn(move || reader_loop(reader, &p, &ev_tx))?;
        Ok((
            Self {
                writer: Arc::new(Mutex::new(Box::new(writer))),
                next_id: Arc::new(AtomicU64::new(1)),
                pending,
            },
            ev_rx,
        ))
    }

    /// Sends a command and waits for its result.
    ///
    /// # Errors
    /// Returns protocol errors, timeouts, or [`CdpError::Closed`].
    pub fn call(
        &self,
        method: &str,
        params: Value,
        session: Option<&str>,
        timeout: Duration,
    ) -> Result<Value, CdpError> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let mut msg = json!({ "id": id, "method": method });
        msg["params"] = params;
        if let Some(s) = session {
            msg["sessionId"] = json!(s);
        }
        let mut bytes = serde_json::to_vec(&msg)?;
        bytes.push(0);

        let (tx, rx) = mpsc::channel();
        lock(&self.pending).insert(id, (method.to_owned(), tx));
        {
            let mut w = lock(&self.writer);
            if let Err(e) = w.write_all(&bytes).and_then(|()| w.flush()) {
                lock(&self.pending).remove(&id);
                return Err(if e.kind() == std::io::ErrorKind::BrokenPipe {
                    CdpError::Closed
                } else {
                    CdpError::Io(e)
                });
            }
        }
        match rx.recv_timeout(timeout) {
            Ok(reply) => reply,
            Err(RecvTimeoutError::Timeout) => {
                lock(&self.pending).remove(&id);
                Err(CdpError::Timeout {
                    method: method.to_owned(),
                })
            }
            Err(RecvTimeoutError::Disconnected) => Err(CdpError::Closed),
        }
    }

    /// Returns a handle bound to a flattened target session.
    #[must_use]
    pub fn session(&self, id: impl Into<String>) -> Session {
        Session {
            cdp: self.clone(),
            id: id.into(),
        }
    }
}

/// A CDP connection bound to one target session.
#[derive(Clone)]
pub struct Session {
    cdp: Cdp,
    id: String,
}

impl Session {
    #[must_use]
    pub fn id(&self) -> &str {
        &self.id
    }

    /// Sends a command with the default timeout.
    ///
    /// # Errors
    /// See [`Cdp::call`].
    pub fn call(&self, method: &str, params: Value) -> Result<Value, CdpError> {
        self.cdp
            .call(method, params, Some(&self.id), DEFAULT_TIMEOUT)
    }

    /// Sends a command with an explicit timeout.
    ///
    /// # Errors
    /// See [`Cdp::call`].
    pub fn call_with_timeout(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, CdpError> {
        self.cdp.call(method, params, Some(&self.id), timeout)
    }
}

fn reader_loop<R: Read>(reader: R, pending: &Pending, events: &Sender<Event>) {
    let mut r = BufReader::with_capacity(1 << 20, reader);
    let mut buf = Vec::with_capacity(1 << 16);
    loop {
        buf.clear();
        match r.read_until(0, &mut buf) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        if buf.last() == Some(&0) {
            buf.pop();
        }
        let Ok(msg) = serde_json::from_slice::<Value>(&buf) else {
            continue;
        };
        if let Some(id) = msg.get("id").and_then(Value::as_u64) {
            if let Some((method, tx)) = lock(pending).remove(&id) {
                let reply = match msg.get("error") {
                    Some(err) => Err(CdpError::Protocol {
                        method,
                        code: err.get("code").and_then(Value::as_i64).unwrap_or(0),
                        message: err
                            .get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("unknown error")
                            .to_owned(),
                    }),
                    None => Ok(msg.get("result").cloned().unwrap_or(Value::Null)),
                };
                let _ = tx.send(reply);
            }
        } else if let Some(method) = msg.get("method").and_then(Value::as_str) {
            let _ = events.send(Event {
                method: method.to_owned(),
                params: msg.get("params").cloned().unwrap_or(Value::Null),
                session_id: msg
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            });
        }
    }
    // Dropping the senders wakes every waiter with `Closed`.
    lock(pending).clear();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{PipeReader, PipeWriter};

    /// A fake browser: echoes each command's params back as its result and
    /// emits one event first.
    fn fake_browser(mut from_client: PipeReader, mut to_client: PipeWriter) {
        std::thread::spawn(move || {
            let mut r = BufReader::new(&mut from_client);
            let mut buf = Vec::new();
            while r.read_until(0, &mut buf).unwrap_or(0) > 0 {
                buf.pop();
                let msg: Value = serde_json::from_slice(&buf).unwrap();
                buf.clear();
                let ev = json!({"method": "Test.event", "params": {"x": 1}});
                let mut out = serde_json::to_vec(&ev).unwrap();
                out.push(0);
                let reply = if msg["method"] == "Fail.me" {
                    json!({"id": msg["id"], "error": {"code": -32000, "message": "nope"}})
                } else {
                    json!({"id": msg["id"], "result": msg["params"]})
                };
                out.extend(serde_json::to_vec(&reply).unwrap());
                out.push(0);
                if to_client.write_all(&out).is_err() {
                    break;
                }
            }
        });
    }

    fn connect() -> (Cdp, Receiver<Event>) {
        let (c_read, b_write) = std::io::pipe().unwrap();
        let (b_read, c_write) = std::io::pipe().unwrap();
        fake_browser(b_read, b_write);
        Cdp::start(c_read, c_write).unwrap()
    }

    #[test]
    fn routes_results_and_events() {
        let (cdp, events) = connect();
        let r = cdp
            .call("Echo.it", json!({"a": 42}), Some("S1"), DEFAULT_TIMEOUT)
            .unwrap();
        assert_eq!(r["a"], 42);
        let ev = events.recv_timeout(DEFAULT_TIMEOUT).unwrap();
        assert_eq!(ev.method, "Test.event");
    }

    #[test]
    fn surfaces_protocol_errors() {
        let (cdp, _events) = connect();
        let err = cdp
            .call("Fail.me", json!({}), None, DEFAULT_TIMEOUT)
            .unwrap_err();
        assert!(
            matches!(err, CdpError::Protocol { code: -32000, .. }),
            "{err}"
        );
    }

    #[test]
    fn concurrent_calls_get_their_own_replies() {
        let (cdp, _events) = connect();
        let handles: Vec<_> = (0..16)
            .map(|i| {
                let c = cdp.clone();
                std::thread::spawn(move || {
                    c.call("Echo.it", json!({ "i": i }), None, DEFAULT_TIMEOUT)
                        .unwrap()["i"]
                        .as_i64()
                        .unwrap()
                })
            })
            .collect();
        for (i, h) in handles.into_iter().enumerate() {
            assert_eq!(h.join().unwrap(), i64::try_from(i).unwrap());
        }
    }

    #[test]
    fn closed_connection_fails_fast() {
        let (c_read, b_write) = std::io::pipe().unwrap();
        let (_b_read, c_write) = std::io::pipe().unwrap();
        drop(b_write); // browser "exits" immediately
        let (cdp, _ev) = Cdp::start(c_read, c_write).unwrap();
        std::thread::sleep(Duration::from_millis(50));
        let err = cdp
            .call("X.y", json!({}), None, Duration::from_secs(2))
            .unwrap_err();
        assert!(
            matches!(err, CdpError::Closed | CdpError::Timeout { .. }),
            "{err}"
        );
    }
}
