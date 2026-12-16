//! The talk group's streaming paths: `listen` (tail), `listen --once` and `listen
//! --timeout`. See [`super::stream`]. `--webhook` is not ported yet and keeps answering
//! "isn't in the Rust daemon yet" from `talk.rs`.
//!
//! Tail and wait poll the seat's unread messages (the same read as `listen --now`), and
//! each delivered message is written as one line through [`Frames`]. Messages are marked
//! read as they are handed on, like the TypeScript listener.

use super::Out;
use super::stream::Frames;
use super::talk::parse_duration;
use super::{arg, fail};
use crate::Shared;
use crate::session::seat_for;
use crate::store::now_ms;
use kiwi_ipc::CmdParams;
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;
use tokio::time::{Instant, sleep};

/// How often a tail or a wait asks the relay for new messages.
const POLL: Duration = Duration::from_secs(2);
/// After the first message, `--once` waits this long for the rest of the batch.
const SETTLE: Duration = Duration::from_millis(400);

fn flag(c: &CmdParams, k: &str) -> bool {
    c.args.get(k).and_then(Value::as_bool) == Some(true)
}

/// Which talk paths stream: plain `listen` (tail), `--once` and `--timeout`. `--now` reads
/// once and `--webhook` is not ported, so those stay in `talk.rs`.
pub fn streams(c: &CmdParams) -> bool {
    c.path == ["listen"] && !flag(c, "now") && arg(c, "webhook").is_none()
}

pub async fn cmd(shared: &Arc<Shared>, f: &Frames, c: &CmdParams) -> Option<Out> {
    if !streams(c) {
        return None;
    }
    Some(listen(shared, f, c).await)
}

async fn listen(shared: &Arc<Shared>, f: &Frames, c: &CmdParams) -> Out {
    let timeout = match arg(c, "timeout") {
        Some(t) => {
            let secs = parse_duration(t).ok_or_else(|| {
                fail(format!(
                    "bad duration \"{t}\" (try 30m, 2h, 1.5h, 7d, 90s)"
                ))
            })?;
            Some(Duration::from_secs_f64(secs))
        }
        None => None,
    };
    let once = flag(c, "once") || timeout.is_some();
    let (alias, agent) = seat_for(&shared.home, &c.args, &c.env, &c.cwd).map_err(fail)?;
    let seat = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let started = Instant::now();
    let mut got = 0usize;
    let mut first_at: Option<Instant> = None;

    loop {
        {
            let mut s = seat.lock().await;
            s.look_again();
            let delivery = kiwi_core::agent_state::Delivery {
                for_me: flag(c, "for-me"),
                all: flag(c, "all"),
                chat: flag(c, "chat"),
                room: arg(c, "room").map(str::to_owned),
                ..Default::default()
            };
            let u = s
                .unread(&shared.store, now_ms(), &delivery)
                .await
                .map_err(|e| fail(e.text()))?;
            let me = s.me().to_string();
            for m in &u.messages {
                let trust = u.state.trust.get(&m.seq).copied();
                let line = kiwi_core::format::delivered_message(
                    m,
                    "channels",
                    trust,
                    Some(&u.state),
                    Some(&me),
                );
                if !f.line(&line) {
                    return Ok(json!({ "text": "" }));
                }
            }
            if !u.messages.is_empty() {
                got += u.messages.len();
                first_at.get_or_insert_with(Instant::now);
            }
            s.commit(&shared.store, &u, None).await;
        }

        if once {
            if first_at.is_some_and(|t| t.elapsed() >= SETTLE) {
                return Ok(json!({ "text": "", "data": { "messages": got } }));
            }
            if timeout.is_some_and(|t| started.elapsed() >= t) {
                if got > 0 {
                    return Ok(json!({ "text": "", "data": { "messages": got } }));
                }
                f.line("no messages yet. Next: run this command again:\n  channels listen --once --timeout 10m");
                return Ok(json!({ "text": "", "exit": 2 }));
            }
        }

        tokio::select! {
            _ = sleep(POLL) => {}
            _ = f.closed() => return Ok(json!({ "text": "", "data": { "messages": got } })),
        }
        if f.is_closed() {
            return Ok(json!({ "text": "", "data": { "messages": got } }));
        }
    }
}
