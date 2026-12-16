//! The `admin` group of commands: see the table in `cmds/mod.rs`. Ports admin.ts: every
//! admin subcommand is gone (the owner does these in the Channels app), so each one fails with
//! the same text the TypeScript CLI prints. `admin lead standby` (lead.ts) is ported here;
//! `admin lead hand` and the bare `admin lead` view are not yet.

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

/// lead.ts `lead`. Only `standby` is ported; the bare view and `hand` fall through.
async fn lead(shared: &Arc<Shared>, c: &CmdParams) -> Option<Out> {
    match pos(c, 0)? {
        "standby" => Some(standby(shared, c).await),
        _ => None,
    }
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
