//! The `admin` group of commands: see the table in `cmds/mod.rs`. Ports admin.ts: every
//! admin subcommand is gone (the owner does these in the Channels app), so each one fails with
//! the same text the TypeScript CLI prints. `admin lead` (lead.ts) is not ported yet.

use super::{Out, fail};
use crate::Shared;
use kiwi_ipc::CmdParams;
use std::sync::Arc;

/// admin.ts ADMIN_GONE: what every removed admin command says.
pub const ADMIN_GONE: &str =
    "that's the owner's to do, in the Channels app: the kiwi command is for agents since 0.11";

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
pub async fn cmd(_shared: &Arc<Shared>, c: &CmdParams) -> Option<Out> {
    let path: Vec<&str> = c.path.iter().map(String::as_str).collect();
    match path.split_first() {
        Some((&"admin", rest)) => gone_text(rest).map(|text| Err(fail(text))),
        _ => None,
    }
}
