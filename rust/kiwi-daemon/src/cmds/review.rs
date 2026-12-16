//! The `review` group of commands: see the table in `cmds/mod.rs`. Ports specs.ts (`spec show`,
//! and the bare `specs` list) so far; review, approve, reject, gate and the rest follow.

use super::{Out, arg, done, fail, pos};
use crate::session::seat_for;
use crate::store::now_ms;
use crate::{SeatSession, Shared};
use kiwi_core::spec_lines::{format_spec, format_specs};
use kiwi_ipc::CmdParams;
use serde_json::Value;
use std::sync::Arc;

/// The number a person types for an ask: `12` or `#12`, a positive integer. Same rule as
/// specs.ts `askArg`.
pub fn parse_ask(raw: &str) -> Option<i64> {
    let digits = raw.strip_prefix('#').unwrap_or(raw);
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse::<i64>().ok().filter(|n| *n > 0)
}

const SPEC_USAGE: &str = "usage: kiwi spec show N";

/// Answer this group's paths; `None` for any other path.
pub async fn cmd(shared: &Arc<Shared>, c: &CmdParams) -> Option<Out> {
    let path: Vec<&str> = c.path.iter().map(String::as_str).collect();
    match path.as_slice() {
        ["task", "spec"] => Some(specs(shared, c).await),
        ["task", "spec", "show"] => Some(spec_show(shared, c).await),
        _ => None,
    }
}

/// `kiwi specs [--all]`: the open specs and where each stands.
async fn specs(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let all = arg(c, "all").is_some() || c.args.get("all").and_then(Value::as_bool) == Some(true);
    let (alias, agent) = seat_for(&shared.home, &c.args, &c.env, &c.cwd).map_err(fail)?;
    let seat: SeatSession = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let mut s = seat.lock().await;
    s.look_again();
    let view = s
        .state(&shared.store, now_ms())
        .await
        .map_err(|e| fail(e.text()))?;
    done(format_specs(&view.state, all), Value::Null)
}

/// `kiwi spec show N`: #N's spec in full: its stage, Done when and tasks.
async fn spec_show(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let raw = pos(c, 0).ok_or_else(|| fail(SPEC_USAGE))?;
    let ask = parse_ask(raw).ok_or_else(|| fail(SPEC_USAGE))?;
    let (alias, agent) = seat_for(&shared.home, &c.args, &c.env, &c.cwd).map_err(fail)?;
    let seat: SeatSession = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let mut s = seat.lock().await;
    s.look_again();
    let view = s
        .state(&shared.store, now_ms())
        .await
        .map_err(|e| fail(e.text()))?;
    let spec = view.state.specs.get(&ask).ok_or_else(|| {
        fail(format!(
            "#{ask} has no spec: kiwi spec write {ask} --file spec.md writes one"
        ))
    })?;
    done(format_spec(&view.state, spec), Value::Null)
}
