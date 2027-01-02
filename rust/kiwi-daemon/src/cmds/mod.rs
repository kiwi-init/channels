//! The rest of the `cmd` paths, ported from the TypeScript CLI in seven groups. Each group owns
//! one file here and one test file (`rust/kiwi-daemon/tests/cmd_<group>.rs`), so groups never
//! edit the same file. [`crate::builtin`] answers agents, locks and the daemon first.
//!
//! | file | nouns | TypeScript it ports |
//! |---|---|---|
//! | `talk.rs` | bare dashboard, send, reply, react, listen, msg | messages.ts, listen.ts, channel.ts (status, since, waiting) |
//! | `work.rs` | task (list, show, add, start, done, note, who, assign, drop, edit, steps, close, cancel, delete, goal), memory | tasks.ts, task-steps.ts, memory.ts, facts.ts, compact.ts |
//! | `review.rs` | task review, approve, reject, checkpoint, wait, proof, kept, landed, gate, spec (all) | tasks.ts (review side), specs.ts, gate.ts |
//! | `join.rs` | channel join, channel create | join.ts, admin.ts (create is the app's now) |
//! | `people.rs` | channel, me | channel.ts (rooms, leave, use, icon), profile.ts, setup.ts (login, unpair), up.ts |
//! | `admin.rs` | admin (all subcommands) | admin.ts, lead.ts |
//! | `ops.rs`, `seat_list.rs` | agent (show, fork, invite, log, switch, harnesses, runner, loop, seat, hold) | spawn.ts (fork, invite), run.ts, runner.ts, seat.ts, seat-list.ts, shared-seats.ts, harnesses.ts, loop.ts |
//! | `tools.rs` | hooks, doctor, update | hooks.ts, tools.ts, setup.ts (cleanup) |
//! | `setup.rs` | setup | setup.ts (setup) |
//! | `up/` | channel up (all but `--seat`, which runs in the CLI) | up.ts, src/up/ |

pub mod admin;
pub mod channels;
pub mod context_line;
pub mod join;
pub mod leases;
pub mod login;
mod names;
mod old_private;
pub mod ops;
pub mod people;
pub mod picture_size;
pub mod review;
pub mod run;
pub mod runner;
pub mod saved;
pub mod seat_list;
mod setup;
pub mod shrink;
pub mod spawn;
pub(crate) mod spawn_on;
pub mod stream;
pub mod talk;
pub mod talk_stream;
pub mod tools;
pub mod up;
pub mod wake;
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

pub fn count(c: &CmdParams, k: &str) -> Option<usize> {
    usize::try_from(c.args.get(k)?.as_u64()?).ok()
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
        exit: None,
    }
}

/// A failure that exits with `code` (2 for "not there", as the TypeScript CLI does).
pub fn fail_exit(e: impl Into<String>, code: i32) -> Failure {
    Failure {
        error: e.into(),
        fix: None,
        exit: Some(code),
    }
}

/// A failure with the command that fixes it.
pub fn fail_fix(e: impl Into<String>, fix: impl Into<String>) -> Failure {
    Failure {
        error: e.into(),
        fix: Some(fix.into()),
        exit: None,
    }
}

/// A result: plain text for people, `data` for `--json`.
pub fn done(text: impl Into<String>, data: Value) -> Out {
    Ok(json!({ "text": text.into(), "data": data }))
}

pub(crate) async fn on_blocking_pool(
    shared: &Arc<Shared>,
    c: &CmdParams,
    verb: fn(&Arc<Shared>, &CmdParams) -> Out,
) -> Out {
    let (shared, c) = (shared.clone(), c.clone());
    crate::codex_queue::on_blocking_pool(move || verb(&shared, &c))
        .await
        .unwrap_or_else(|e| {
            Err(fail(format!(
                "the command stopped before it finished ({e})"
            )))
        })
}

/// Ask each group in turn; `None` means no group answers this path yet.
pub async fn cmd(shared: &Arc<Shared>, c: &CmdParams) -> Option<Out> {
    if let Some(r) = join::plain(c) {
        return Some(r);
    }
    if c.path == ["channel"] {
        return Some(on_blocking_pool(shared, c, channels::list).await);
    }
    if c.path == ["channel", "restore"] {
        let back = on_blocking_pool(shared, c, channels::restore).await;
        shared.sync_seats();
        return Some(back);
    }
    if c.path == ["channel", "use"] {
        return Some(join::use_channel(&shared.home, c));
    }
    if let Some(r) = up::cmd(shared, c).await {
        return Some(r);
    }
    if let Some(r) = wake::cmd(shared, c).await {
        return Some(r);
    }
    if let Some(r) = context_line::cmd(shared, c).await {
        return Some(r);
    }
    if let Some(r) = talk::cmd(shared, c).await {
        return Some(r);
    }
    if let Some(r) = work::cmd(shared, c).await {
        return Some(r);
    }
    if let Some(r) = review::cmd(shared, c).await {
        return Some(r);
    }
    if let Some(r) = people::cmd(shared, c).await {
        return Some(r);
    }
    if let Some(r) = admin::cmd(shared, c).await {
        return Some(r);
    }
    if let Some(r) = ops::cmd(shared, c).await {
        return Some(r);
    }
    if let Some(r) = tools::cmd(shared, c).await {
        return Some(r);
    }
    (c.path == ["internal"]).then(|| Err(no_such_word(pos(c, 0))))
}

fn no_such_word(word: Option<&str>) -> Failure {
    match word {
        Some("relay") => fail_fix(
            "the kiwi command doesn't run a relay: run one from the repository",
            "bun src/relay/bun.ts --help",
        ),
        Some("demo") => fail("kiwi demo is gone"),
        Some(word) => fail(unanswered(word)),
        None => fail("usage: kiwi internal VERB"),
    }
}

pub const UNANSWERED: &str = "kiwi has no command";

pub fn unanswered(words: &str) -> String {
    format!("{UNANSWERED} \"{words}\": kiwi help all lists them")
}
