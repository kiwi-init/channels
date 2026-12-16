//! The `review` group of commands: see the table in `cmds/mod.rs`. Ports specs.ts (`spec show`,
//! and the bare `specs` list) so far; review, approve, reject, gate and the rest follow.

use super::{Failure, Out, arg, done, fail, pos};
use crate::session::seat_for;
use crate::session::send::Post;
use crate::store::now_ms;
use crate::{SeatSession, Shared};
use kiwi_core::spec_lines::{format_spec, format_specs, spec_line};
use kiwi_ipc::CmdParams;
use serde_json::{Value, json};
use std::sync::Arc;

/// The longest spec a person can write, in UTF-16 units as the TypeScript CLI counts it (its
/// MAX_SPEC in kiwi-core's wire rules).
pub const MAX_SPEC: usize = 20_000;

/// The words a spec is written with: trimmed, not empty, not past MAX_SPEC. The refusals are
/// specs.ts's and agent/tasks.ts writeSpec's.
pub fn spec_body(text: &str) -> Result<String, String> {
    let body = text.trim();
    if body.is_empty() {
        return Err(
            "a spec needs words: what it's for, when it's done, what's in and out".to_owned(),
        );
    }
    let len = body.encode_utf16().count();
    if len > MAX_SPEC {
        return Err(format!(
            "the spec is {len} characters, the most a spec takes is {MAX_SPEC}: link the rest"
        ));
    }
    Ok(body.to_owned())
}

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
        ["task", "spec", "write" | "set"] => Some(spec_write(shared, c).await),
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

/// The text a spec is written with: `--file`, then the words after N, then stdin.
fn spec_text(c: &CmdParams) -> Result<Option<String>, Failure> {
    if let Some(file) = arg(c, "file") {
        let path = c.cwd.join(file);
        return std::fs::read_to_string(&path)
            .map(Some)
            .map_err(|e| fail(format!("{file}: {e}")));
    }
    let words: Vec<&str> = c
        .args
        .get("_")
        .and_then(Value::as_array)
        .map(|a| a.iter().skip(1).filter_map(Value::as_str).collect())
        .unwrap_or_default();
    if !words.is_empty() {
        return Ok(Some(words.join(" ")));
    }
    Ok(arg(c, "stdin").map(str::to_owned))
}

const SPEC_WRITE_USAGE: &str =
    "usage: kiwi spec write N --file spec.md (or the text, or - for stdin)";

/// `kiwi spec write N --file spec.md`: write or rewrite the spec of a person's message N.
/// Ports specs.ts `write` and agent/tasks.ts writeSpec.
async fn spec_write(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let raw = pos(c, 0).ok_or_else(|| fail(SPEC_WRITE_USAGE))?;
    let ask = parse_ask(raw).ok_or_else(|| fail(SPEC_WRITE_USAGE))?;
    let text = spec_text(c)?.ok_or_else(|| {
        fail(format!(
            "give the spec: kiwi spec write {ask} --file spec.md, or the text, or - for stdin"
        ))
    })?;
    let body = spec_body(&text).map_err(fail)?;
    let (alias, agent) = seat_for(&shared.home, &c.args, &c.env, &c.cwd).map_err(fail)?;
    let seat: SeatSession = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let mut s = seat.lock().await;
    s.look_again();
    let now = now_ms();
    let view = s
        .state(&shared.store, now)
        .await
        .map_err(|e| fail(e.text()))?;
    if !view.state.ask_heads.contains_key(&ask) {
        return Err(fail(format!(
            "#{ask} isn't a person's message, so no spec is written for it"
        )));
    }
    if let Some(was) = view.state.specs.get(&ask) {
        if let Some(result) = &was.result {
            let verdict = serde_json::to_value(result.verdict)
                .ok()
                .and_then(|v| v.as_str().map(str::to_owned))
                .unwrap_or_default();
            return Err(fail(format!(
                "#{ask}'s spec is {verdict}, so it no longer changes"
            )));
        }
        if was.text.trim() == body {
            return done(
                format!("wrote {}", spec_line(&view.state, was)),
                Value::Null,
            );
        }
    }
    let seq = s
        .event(
            &shared.store,
            json!({ "op": "spec.set", "ask": ask, "text": body }),
            &format!("spec of #{ask}"),
            &[],
            None,
            &Post::default(),
        )
        .await
        .map_err(|e| fail(e.text()))?;
    let state = s
        .confirm(&shared.store, seq)
        .await
        .map_err(|e| fail(e.text()))?;
    let spec = state
        .specs
        .get(&ask)
        .ok_or_else(|| fail(format!("#{ask} has no spec after the write")))?;
    done(format!("wrote {}", spec_line(&state, spec)), Value::Null)
}
