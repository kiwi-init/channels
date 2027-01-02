//! `cmd` paths that answer with more than one line: `kiwi listen` (tail, `--once`,
//! `--webhook`) and `kiwi -w`. Such a path runs in its own task, sends lines through
//! [`Frames`] while the caller reads, and ends with one [`Out`] like any other path. The
//! caller hanging up shows as [`Frames::closed`], and any listener it registered with
//! [`Frames::hold`] goes with its connection.
//!
//! Groups add their streaming paths in `talk_stream.rs` (talk) and say which paths
//! stream in [`streams`].

use super::Out;
use crate::Shared;
use crate::inflight::Ticket;
use crate::sock::Out as Line;
use kiwi_ipc::CmdParams;
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::sync::watch;

/// Where a streaming path writes: the caller's connection, under its request id.
pub struct Frames {
    pub(crate) out: Line,
    pub id: u64,
    /// The connection, which a listener's hold is tied to.
    pub conn: u64,
    pub(crate) gone: watch::Receiver<bool>,
    pub(crate) ticket: Option<Ticket>,
}

impl Frames {
    /// One output line, printed as is (`{id, message: {line}}`). False once the caller
    /// stopped reading.
    pub fn line(&self, text: &str) -> bool {
        self.out
            .send(json!({ "id": self.id, "message": { "line": text } }))
    }

    /// A note printed as is on the caller's stderr (TS `process.stderr.write`), in --json too.
    pub fn err(&self, text: &str) -> bool {
        self.out
            .send(json!({ "id": self.id, "message": { "err": text } }))
    }

    /// One `--json` value, printed as one JSON line.
    pub fn json(&self, v: Value) -> bool {
        self.out.send(json!({ "id": self.id, "message": v }))
    }

    pub fn event(&self, v: Value) -> bool {
        self.out.send(json!({ "id": self.id, "event": v }))
    }

    /// A status line (`kiwi -w` redraws the screen with each).
    pub fn status(&self, text: &str) -> bool {
        self.out.send(json!({ "id": self.id, "status": text }))
    }

    pub fn resumes(&self) {
        if let Some(t) = &self.ticket {
            t.resumes();
        }
    }

    /// Whether the caller hung up.
    pub fn is_closed(&self) -> bool {
        *self.gone.borrow() || self.out.closed()
    }

    /// Resolves when the caller hangs up.
    pub async fn closed(&self) {
        let mut gone = self.gone.clone();
        let _ = gone.wait_for(|g| *g).await;
    }

    /// Register a listener for `agent` in `channel` (the `hold` verb's record, so `kiwi
    /// agent show`, the hooks and the seat rules see it). It goes when the caller hangs
    /// up. `marks`: this listener marks what it hands on as read.
    pub fn hold(
        &self,
        shared: &Shared,
        channel: &str,
        agent: &str,
        kind: &str,
        c: &CmdParams,
        marks: bool,
    ) {
        let l = json!({
            "channel": channel, "agent": agent, "kind": kind, "cwd": c.cwd,
            "harness": c.env.get("KIWI_HARNESS"), "session": Value::Null, "pid": Value::Null,
            "marks": marks, "at": crate::store::now_ms(),
        });
        shared.held.lock().unwrap().push((self.conn, l));
    }
}

/// Whether `c` is a path that streams (runs in its own task).
pub fn streams(c: &CmdParams) -> bool {
    (cfg!(test) && c.path == ["test", "stream"])
        || super::talk_stream::streams(c)
        || super::join::streams(c)
        || super::login::streams(c)
        || super::people::streams(c)
        || super::review::streams(c)
        || super::runner::streams(c)
        || super::spawn::streams(c)
        || crate::loops::streams(c)
}

/// Answer a streaming path; None when no group streams it.
pub async fn cmd(shared: &Arc<Shared>, f: &Frames, c: &CmdParams) -> Option<Out> {
    if cfg!(test) && c.path == ["test", "stream"] {
        f.line("one");
        f.status("two");
        f.hold(shared, "main", "wren", "listen", c, true);
        let held = shared.held.lock().unwrap().len();
        return Some(super::done("three", json!({ "held": held })));
    }
    if let Some(r) = super::join::cmd(shared, f, c).await {
        return Some(r);
    }
    if let Some(r) = super::login::cmd(shared, f, c).await {
        return Some(r);
    }
    if let Some(r) = super::people::stream_cmd(shared, f, c).await {
        return Some(r);
    }
    if let Some(r) = super::review::stream_cmd(shared, f, c).await {
        return Some(r);
    }
    if let Some(r) = super::runner::cmd(shared, f, c).await {
        return Some(r);
    }
    if let Some(r) = super::spawn::stream_cmd(shared, f, c).await {
        return Some(r);
    }
    if let Some(r) = crate::loops::stream_cmd(shared, f, c).await {
        return Some(r);
    }
    super::talk_stream::cmd(shared, f, c).await
}
