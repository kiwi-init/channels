//! A hosted seat's live view of its room, from its relay stream (packages/core wire.ts
//! wireOf). The head counts every `msg` frame and the `ready` frame's head; `changes`
//! counts `roster`, `info` and `epoch` frames. A probe sends a ping on the seat's socket
//! and waits for its pong: the relay answers in order, so by then every message it
//! broadcast before the ping has been taken. A command then trusts its cached log without
//! asking the relay (the daemon's `peek` in src/daemon/server.ts).

use serde_json::Value;
use std::sync::Mutex;
use std::time::Duration;
use tokio::sync::oneshot;

/// `PING` in packages/core/src/protocol.ts: the relay answers it with `{"t":"pong"}`.
pub const PING: &str = r#"{"t":"ping"}"#;
/// How long a peek waits for its pong (PEEK_PROBE_MS).
pub const PROBE_WAIT: Duration = Duration::from_millis(250);

/// A seat's live stream, as a session asks it (the daemon's `peek`).
pub trait Peek: Send + Sync {
    fn peek(
        &self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Option<Probe>> + Send + '_>>;
}

/// What the stream says, once a probe came back.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Probe {
    pub head: i64,
    pub changes: u64,
}

#[derive(Default)]
struct Inner {
    head: i64,
    ready: bool,
    changes: u64,
    sent: u64,
    answered: u64,
    waiting: Vec<(u64, oneshot::Sender<Option<Probe>>)>,
}

/// One seat's stream, as the agent task hears it.
#[derive(Default)]
pub struct Wire(Mutex<Inner>);

impl Wire {
    pub fn new(since: i64) -> Wire {
        Wire(Mutex::new(Inner {
            head: since,
            ..Inner::default()
        }))
    }

    fn settle(i: &mut Inner, all: bool) {
        let answered = i.answered;
        let ready = i.ready;
        let seen = Probe {
            head: i.head,
            changes: i.changes,
        };
        let (done, keep): (Vec<_>, Vec<_>) = std::mem::take(&mut i.waiting)
            .into_iter()
            .partition(|(n, _)| all || *n <= answered);
        i.waiting = keep;
        for (_, tx) in done {
            let _ = tx.send((!all && ready).then_some(seen));
        }
    }

    /// What the stream said so far, without asking it. None while it isn't current.
    pub(crate) fn heard(&self) -> Option<Probe> {
        let i = self.0.lock().unwrap();
        i.ready.then_some(Probe {
            head: i.head,
            changes: i.changes,
        })
    }

    #[cfg(test)]
    pub(crate) fn head(&self) -> i64 {
        self.0.lock().unwrap().head
    }

    /// A socket opened: nothing is current until its `ready`.
    pub fn opened(&self) {
        let mut i = self.0.lock().unwrap();
        i.ready = false;
        i.answered = i.sent;
        Self::settle(&mut i, true);
    }

    /// The socket closed: every probe in flight gets nothing.
    pub fn closed(&self) {
        let mut i = self.0.lock().unwrap();
        i.ready = false;
        i.answered = i.sent;
        Self::settle(&mut i, true);
    }

    /// A frame from the relay, before the agent reads it.
    pub fn frame(&self, f: &Value) {
        let mut i = self.0.lock().unwrap();
        let int = |k: &str| {
            f.get(k)
                .and_then(Value::as_i64)
                .filter(|n| n.unsigned_abs() < (1u64 << 53))
        };
        match f.get("t").and_then(Value::as_str) {
            Some("msg") => {
                if let Some(seq) = int("seq") {
                    i.head = i.head.max(seq);
                }
            }
            Some("ready") => {
                if let Some(h) = int("head") {
                    i.head = i.head.max(h);
                }
                i.ready = f.get("more") != Some(&Value::Bool(true));
            }
            Some("roster" | "info" | "epoch") => i.changes += 1,
            Some("pong") => {
                i.answered += 1;
                Self::settle(&mut i, false);
            }
            _ => {}
        }
    }

    /// Ask the stream whether it is current: `send` puts a ping on the seat's socket. None
    /// when the stream isn't ready, the ping can't go, or no pong comes within `wait`.
    pub async fn probe(&self, send: impl FnOnce(&str) -> bool, wait: Duration) -> Option<Probe> {
        let rx = {
            let mut i = self.0.lock().unwrap();
            if !i.ready || !send(PING) {
                return None;
            }
            i.sent += 1;
            let (tx, rx) = oneshot::channel();
            let n = i.sent;
            i.waiting.push((n, tx));
            rx
        };
        tokio::time::timeout(wait, rx).await.ok()?.ok()?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Arc;

    #[tokio::test]
    async fn a_probe_answers_after_its_pong_with_the_head_so_far() {
        let w = Arc::new(Wire::new(3));
        // Not ready yet: no probe.
        assert_eq!(w.probe(|_| true, PROBE_WAIT).await, None);
        w.frame(&json!({"t": "msg", "seq": 5}));
        w.frame(&json!({"t": "ready", "head": 6, "more": false}));
        let w2 = w.clone();
        let p = tokio::spawn(async move { w2.probe(|f| f == PING, Duration::from_secs(5)).await });
        tokio::time::sleep(Duration::from_millis(20)).await;
        w.frame(&json!({"t": "msg", "seq": 7}));
        w.frame(&json!({"t": "roster"}));
        w.frame(&json!({"t": "pong"}));
        assert_eq!(
            p.await.unwrap(),
            Some(Probe {
                head: 7,
                changes: 1
            })
        );
    }

    #[tokio::test]
    async fn more_to_come_closed_or_silent_is_not_current() {
        let w = Wire::new(0);
        w.frame(&json!({"t": "ready", "head": 9, "more": true}));
        assert_eq!(w.probe(|_| true, PROBE_WAIT).await, None);
        w.frame(&json!({"t": "ready", "head": 9}));
        assert_eq!(w.probe(|_| false, PROBE_WAIT).await, None);
        assert_eq!(w.probe(|_| true, Duration::from_millis(30)).await, None);
        w.closed();
        assert_eq!(w.probe(|_| true, PROBE_WAIT).await, None);
    }
}
