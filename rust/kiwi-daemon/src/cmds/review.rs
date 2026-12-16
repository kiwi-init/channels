//! The `review` group of commands: see the table in `cmds/mod.rs`. Ports specs.ts (`spec show`,
//! and the bare `specs` list) so far; review, approve, reject, gate and the rest follow.

use super::{Failure, Out, arg, done, fail, pos};
use crate::session::seat_for;
use crate::session::send::Post;
use crate::store::now_ms;
use crate::{SeatSession, Shared};
use kiwi_core::gate_text::{gate_name_ok, gate_note, run_id_ok, wait_reason_refusal};
use kiwi_core::membership::inline_text;
use kiwi_core::spec_lines::{format_spec, format_specs, spec_line};
use kiwi_core::stage::linked_pr;
use kiwi_core::state::tasks::{parse_task_id, task_id};
use kiwi_core::state::types::PrState;
use kiwi_core::steps::{parse_span, span_text};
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
        ["task", "wait"] => Some(task_wait(shared, c).await),
        ["task", "checkpoint"] => Some(task_checkpoint(shared, c).await),
        ["task", "proof"] => Some(task_proof(shared, c).await),
        ["gate"] => Some(gate(shared, c).await),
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

/// The task a `task <verb>` names: `T7`, `#7` or `7`. Ports tasks.ts `parseTaskId`.
fn task_arg(raw: Option<&str>, usage: &str) -> Result<i64, Failure> {
    raw.and_then(parse_task_id).ok_or_else(|| fail(usage))
}

/// Refuses a flag this port does not carry yet, in words a person can act on.
fn not_yet(what: &str) -> Failure {
    fail(format!(
        "{what} isn't in the Rust daemon yet: use the TypeScript CLI for it"
    ))
}

/// The words after the first positional: the text a verb takes.
fn rest_words(c: &CmdParams) -> String {
    c.args
        .get("_")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .skip(1)
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(" ")
        })
        .unwrap_or_default()
}

fn flag(c: &CmdParams, k: &str) -> bool {
    arg(c, k).is_some() || c.args.get(k).and_then(Value::as_bool) == Some(true)
}

/// `kiwi task wait T7 "what it waits for" [--until 12h]`, or `kiwi task wait T7 --end`.
/// Ports tasks.ts `wait` and agent/tasks.ts `taskWait`.
async fn task_wait(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    const USAGE: &str =
        "usage: kiwi task wait T7 \"what it waits for\" [--until 12h], or kiwi task wait T7 --end";
    let id = task_arg(pos(c, 0), USAGE)?;
    let reason = rest_words(c).trim().to_owned();
    let end = flag(c, "end");
    let until = arg(c, "until");
    if end {
        if !reason.is_empty() || until.is_some() {
            return Err(fail(
                "usage: kiwi task wait T7 --end (it takes nothing else)",
            ));
        }
    } else if reason.is_empty() {
        return Err(fail(USAGE));
    }
    let span = match until {
        None => None,
        Some(u) => Some(
            parse_span(u)
                .ok_or_else(|| fail("--until takes how long at most, like 90m, 12h or 2d"))?,
        ),
    };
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
    let task = view
        .state
        .tasks
        .get(&id)
        .ok_or_else(|| fail(format!("no task {}", task_id(id))))?;
    let tid = task_id(id);
    if end {
        if task.wait.is_none() {
            return Err(fail(format!("{tid} isn't waiting")));
        }
        let seq = s
            .event(
                &shared.store,
                json!({ "op": "task.wait.end", "task": id }),
                &format!("{tid}: the wait ended"),
                &[],
                None,
                &Post::default(),
            )
            .await
            .map_err(|e| fail(e.text()))?;
        s.confirm(&shared.store, seq)
            .await
            .map_err(|e| fail(e.text()))?;
        return done(format!("{tid} is back on its clock, from now"), Value::Null);
    }
    if let Some(refusal) = wait_reason_refusal(&reason) {
        return Err(fail(refusal));
    }
    let until_at = span.map(|ms| now + ms);
    let mut ev = json!({ "op": "task.wait", "task": id, "reason": reason });
    if let Some(at) = until_at {
        ev["until"] = json!(at);
    }
    let seq = s
        .event(
            &shared.store,
            ev,
            &format!("{tid} waits: {reason}"),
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
    let until_text = state
        .tasks
        .get(&id)
        .and_then(|t| t.wait.as_ref())
        .and_then(|w| w.until)
        .map(|u| format!(", or in {} at most", span_text(u - now_ms())))
        .unwrap_or_default();
    done(
        format!(
            "{tid} waits: its clock is paused until the wait ends (kiwi task wait {tid} --end, or a post of yours on it){until_text}"
        ),
        Value::Null,
    )
}

/// `kiwi task checkpoint T7 --file note.md`: where the work stands. Ports tasks.ts checkpoint
/// (the note and the checkpoint flag only; `--fresh` is not ported yet).
async fn task_checkpoint(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    const USAGE: &str = "usage: kiwi task checkpoint T7 --file note.md (where the work stands: branch, last commit, done, next, traps)";
    let id = task_arg(pos(c, 0), USAGE)?;
    if flag(c, "fresh") {
        return Err(not_yet("--fresh"));
    }
    let where_text = match arg(c, "file") {
        Some(file) => {
            std::fs::read_to_string(c.cwd.join(file)).map_err(|e| fail(format!("{file}: {e}")))?
        }
        None => {
            let words = rest_words(c);
            if words.trim().is_empty() {
                arg(c, "note").unwrap_or_default().to_owned()
            } else {
                words
            }
        }
    };
    let note = where_text.trim().to_owned();
    if note.is_empty() {
        return Err(fail(USAGE));
    }
    let tid = task_id(id);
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
    let task = view
        .state
        .tasks
        .get(&id)
        .ok_or_else(|| fail(format!("no task {tid}")))?;
    let me = s.me().to_owned();
    let notify: Vec<String> = task.owner.iter().filter(|o| **o != me).cloned().collect();
    let seq = s
        .event(
            &shared.store,
            json!({ "op": "task.update", "task": id, "note": note, "checkpoint": true }),
            &format!("{tid} updated"),
            &notify,
            None,
            &Post::default(),
        )
        .await
        .map_err(|e| fail(e.text()))?;
    s.confirm(&shared.store, seq)
        .await
        .map_err(|e| fail(e.text()))?;
    done(format!("checkpoint saved on {tid}"), Value::Null)
}

/// `kiwi task proof T7 https://… [--label L] [--note N]`, or `kiwi task proof T7 --run ID`.
/// Ports tasks.ts `proof`. The TypeScript CLI prints nothing on success, so this does too.
async fn task_proof(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    const USAGE: &str = "usage: kiwi task proof T7 https://… [--label \"preview\"] [--note \"…\"], or kiwi task proof T7 --run ID";
    let id = task_arg(pos(c, 0), USAGE)?;
    let url = pos(c, 1).map(str::to_owned);
    let run = arg(c, "run").map(str::to_owned);
    if url.is_none() && run.is_none() {
        return Err(fail(USAGE));
    }
    if let Some(r) = &run {
        if !run_id_ok(r) {
            return Err(fail(format!(
                "\"{r}\" isn't a run id: letters, digits and . _ : / @ + -, at most 200"
            )));
        }
    }
    let mut ev = json!({ "op": "task.update", "task": id });
    if let Some(u) = &url {
        let mut proof = json!({ "url": u });
        if let Some(label) = arg(c, "label") {
            proof["label"] = json!(label);
        }
        ev["proof"] = proof;
    }
    if let Some(r) = &run {
        ev["run"] = json!({ "id": r });
    }
    if let Some(note) = arg(c, "note") {
        ev["note"] = json!(note);
    }
    let tid = task_id(id);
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
    let task = view
        .state
        .tasks
        .get(&id)
        .ok_or_else(|| fail(format!("no task {tid}")))?;
    let me = s.me().to_owned();
    let notify: Vec<String> = task.owner.iter().filter(|o| **o != me).cloned().collect();
    let seq = s
        .event(
            &shared.store,
            ev,
            &format!("{tid} updated"),
            &notify,
            None,
            &Post::default(),
        )
        .await
        .map_err(|e| fail(e.text()))?;
    s.confirm(&shared.store, seq)
        .await
        .map_err(|e| fail(e.text()))?;
    done("", Value::Null)
}

/// `kiwi gate NAME --task T7 --result pass|fail ["detail"]`. Ports gate.ts for the `--result`
/// form. `--run` and `--link` (which run a command or fetch a URL) are not ported yet.
async fn gate(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    const USAGE: &str = "usage: kiwi gate NAME --task T7 (--run \"command\" | --link https://… | --result pass|fail [\"detail\"]) [--timeout 30m]";
    let name = pos(c, 0).unwrap_or_default().to_owned();
    if !gate_name_ok(&name) {
        return Err(fail(USAGE));
    }
    let id = task_arg(arg(c, "task"), USAGE)?;
    if arg(c, "run").is_some() || arg(c, "link").is_some() {
        return Err(not_yet("kiwi gate --run and --link"));
    }
    let result = arg(c, "result").ok_or_else(|| fail(USAGE))?;
    let ok = match result {
        "pass" => true,
        "fail" => false,
        _ => return Err(fail(USAGE)),
    };
    let words = rest_words(c);
    let detail = {
        let t = words.trim();
        inline_text(if t.is_empty() { "reported" } else { t }, 200)
    };
    let tid = task_id(id);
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
    let task = view
        .state
        .tasks
        .get(&id)
        .ok_or_else(|| fail(format!("no task {tid}")))?;
    let head = linked_pr(&view.state, task)
        .filter(|pr| pr.state == PrState::Open)
        .and_then(|pr| pr.sha.clone());
    let note = gate_note(&name, ok, head.as_deref(), &format!(" ({detail})"));
    let me = s.me().to_owned();
    let notify: Vec<String> = task.owner.iter().filter(|o| **o != me).cloned().collect();
    let seq = s
        .event(
            &shared.store,
            json!({ "op": "task.update", "task": id, "note": note }),
            &format!("{tid} updated"),
            &notify,
            None,
            &Post::default(),
        )
        .await
        .map_err(|e| fail(e.text()))?;
    s.confirm(&shared.store, seq)
        .await
        .map_err(|e| fail(e.text()))?;
    if ok {
        done(format!("{tid}: {note}"), Value::Null)
    } else {
        Err(fail(format!("{tid}: {note}\ngate {name} failed")))
    }
}
