//! The `admin` group of commands: see the table in `cmds/mod.rs`. Ports admin.ts: every
//! admin subcommand is gone (the owner does these in the Channels app), so each one fails with
//! the same text the TypeScript CLI prints. `admin lead standby` (lead.ts) is ported here;
//! `admin lead hand` is not yet: its output needs the clock's nudges (clock.ts nudgesDue).

use super::{Out, done, fail, pos};
use crate::session::seat_for;
use crate::{SeatSession, Shared};
use kiwi_core::lead_lines::duty_lines;
use kiwi_ipc::CmdParams;
use serde_json::{Value, json};
use std::sync::Arc;

/// admin.ts ADMIN_GONE: what every removed admin command says.
pub const ADMIN_GONE: &str =
    "that's the owner's to do, in the Channels app: the kiwi command is for agents since 0.11";

/// lead.ts USAGE.
pub const LEAD_USAGE: &str = "usage: kiwi lead · kiwi lead standby NAME [--clear] · kiwi lead hand NAME [--file checkpoint.md]";

/// The admin subcommands admin.ts removed (`requests` and the bare `admin` path share the text).
const GONE: &[&str] = &[
    "check", "approve", "deny", "kick", "close", "role", "scope", "mode", "room",
];

/// The failure text for a removed admin path, or `None` when `path` is not one of them.
/// `path` is the command path without the leading `admin` (empty for bare `admin`).
pub fn gone_text(path: &[&str]) -> Option<&'static str> {
    match path {
        [] => Some(ADMIN_GONE),
        [sub] if GONE.contains(sub) => Some(ADMIN_GONE),
        _ => None,
    }
}

/// Answer this group's paths; `None` for any other path.
pub async fn cmd(shared: &Arc<Shared>, c: &CmdParams) -> Option<Out> {
    let path: Vec<&str> = c.path.iter().map(String::as_str).collect();
    match path.as_slice() {
        ["admin", "lead"] => lead(shared, c).await,
        ["admin", rest @ ..] => gone_text(rest).map(|text| Err(fail(text))),
        _ => None,
    }
}

/// lead.ts `lead`: `standby` and the bare view are ported; `hand` falls through.
async fn lead(shared: &Arc<Shared>, c: &CmdParams) -> Option<Out> {
    match pos(c, 0) {
        None => Some(view(shared, c).await),
        Some("standby") => Some(standby(shared, c).await),
        _ => None,
    }
}

/// lead.ts holdLines: the holds on delivery, oldest first, as `T7 step “x”: held by …`.
pub fn hold_lines(state: &kiwi_core::ChannelState) -> Vec<String> {
    use kiwi_core::steps::{hold_of, step_text};
    let mut holds: Vec<(i64, String)> = Vec::new();
    for task in state.tasks.values() {
        if task.state == kiwi_core::wire::TaskState::Done || task.archived == Some(true) {
            continue;
        }
        for step in task.steps.iter().flatten() {
            if let Some((reason, by, seq)) = hold_of(step) {
                holds.push((
                    seq,
                    format!(
                        "  T{} {}: held by {by} (#{seq}): {reason}",
                        task.id,
                        step_text(&step.id, &step.words)
                    ),
                ));
            }
        }
    }
    if holds.is_empty() {
        return Vec::new();
    }
    holds.sort_by_key(|(seq, _)| *seq);
    std::iter::once("holds on delivery:".to_string())
        .chain(holds.into_iter().map(|(_, line)| line))
        .collect()
}

/// `kiwi lead` (lead.ts, bare): the duty, then the holds on delivery. Read only.
async fn view(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let (alias, agent) = seat_for(&shared.home, &c.args, &c.env, &c.cwd).map_err(fail)?;
    let seat: SeatSession = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let mut s = seat.lock().await;
    s.look_again();
    let state = s
        .state(&shared.store, crate::store::now_ms())
        .await
        .map_err(|e| fail(e.text()))?
        .state;
    let mut lines = duty_lines(&state);
    lines.extend(hold_lines(&state));
    done(lines.join("\n"), json!(lines))
}

/// `kiwi lead standby NAME [--clear]`: approve (or withdraw) a standby lead, then print the duty.
async fn standby(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let name = pos(c, 1)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| fail(LEAD_USAGE))?;
    let clear = c.args.get("clear").and_then(Value::as_bool) == Some(true);
    let (alias, agent) = seat_for(&shared.home, &c.args, &c.env, &c.cwd).map_err(fail)?;
    let seat: SeatSession = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let mut s = seat.lock().await;
    s.look_again();
    let after = s
        .standby_lead(&shared.store, name, !clear)
        .await
        .map_err(|e| fail(e.text()))?;
    let lines = duty_lines(&after);
    done(lines.join("\n"), json!(lines))
}
