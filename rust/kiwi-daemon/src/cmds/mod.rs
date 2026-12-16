//! The rest of the `cmd` paths, ported from the TypeScript CLI in four groups. Each group owns
//! one file here and one test file (`rust/kiwi-daemon/tests/cmd_<group>.rs`), so groups never
//! edit the same file. [`crate::builtin`] answers agents, schedules, locks and the daemon first.
//!
//! | file | nouns | TypeScript it ports |
//! |---|---|---|
//! | `talk.rs` | bare dashboard, send, reply, react, listen, msg | messages.ts, listen.ts, channel.ts (status, since, waiting) |
//! | `work.rs` | task (all subcommands), memory | tasks.ts, task-steps.ts, specs.ts, gate.ts, memory.ts, facts.ts, compact.ts |
//! | `people.rs` | channel, admin, me | admin.ts, join.ts, channel.ts (rooms, leave, use, icon), lead.ts, profile.ts, setup.ts (login, unpair), up.ts |
//! | `ops.rs` | agent (show, fork, invite, log, switch, harnesses, runner, loop, seat, hold), schedule run, hooks, doctor, update | spawn.ts (fork, invite), run.ts, runner.ts, seat.ts, harnesses.ts, loop.ts, hooks.ts, tools.ts, setup.ts (cleanup) |

pub mod ops;
pub mod people;
pub mod talk;
pub mod work;

use crate::{Failure, Shared};
use kiwi_ipc::CmdParams;
use serde_json::{Value, json};
use std::sync::Arc;

pub type Out = Result<Value, Failure>;

/// A named option, empty treated as absent.
pub fn arg<'a>(c: &'a CmdParams, k: &str) -> Option<&'a str> {
    c.args
        .get(k)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

/// The `i`th positional argument.
pub fn pos(c: &CmdParams, i: usize) -> Option<&str> {
    c.args
        .get("_")
        .and_then(Value::as_array)
        .and_then(|a| a.get(i))
        .and_then(Value::as_str)
}

/// A failure with no fix line.
pub fn fail(e: impl Into<String>) -> Failure {
    Failure {
        error: e.into(),
        fix: None,
    }
}

/// A failure with the command that fixes it.
pub fn fail_fix(e: impl Into<String>, fix: impl Into<String>) -> Failure {
    Failure {
        error: e.into(),
        fix: Some(fix.into()),
    }
}

/// A result: plain text for people, `data` for `--json`.
pub fn done(text: impl Into<String>, data: Value) -> Out {
    Ok(json!({ "text": text.into(), "data": data }))
}

/// Ask each group in turn; `None` means no group answers this path yet.
pub async fn cmd(shared: &Arc<Shared>, c: &CmdParams) -> Option<Out> {
    if let Some(r) = talk::cmd(shared, c).await {
        return Some(r);
    }
    if let Some(r) = work::cmd(shared, c).await {
        return Some(r);
    }
    if let Some(r) = people::cmd(shared, c).await {
        return Some(r);
    }
    ops::cmd(shared, c).await
}
