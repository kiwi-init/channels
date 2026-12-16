//! The `review` group of commands: see the table in `cmds/mod.rs`. Ports specs.ts and the spec
//! side of agent/tasks.ts (`spec show`, `specs`, `write`, `tick`, `ready`, `cancel`, `close`,
//! `delete`). `comment` and `start` wait on the reply and lease APIs; review, approve, reject,
//! gate, proof, kept, landed and wait are in another group.

use super::{Failure, Out, arg, done, fail, pos};
use crate::session::seat_for;
use crate::session::send::Post;
use crate::session::state::Session;
use crate::store::{Store, now_ms};
use crate::{SeatSession, Shared};
use kiwi_core::spec_lines::{format_spec, format_specs, spec_line};
use kiwi_core::state::ChannelState;
use kiwi_core::state::specs::spec_tasks;
use kiwi_core::state::tasks::task_id;
use kiwi_core::wire::{SpecVerdict, TaskState};
use kiwi_ipc::CmdParams;
use serde_json::{Value, json};
use std::sync::Arc;

/// The longest spec a person can write, in UTF-16 units as the TypeScript CLI counts it (its
/// MAX_SPEC in kiwi-core's wire rules).
pub const MAX_SPEC: usize = 20_000;
/// The longest reason a spec keeps (MAX_SPEC_NOTE).
const MAX_SPEC_NOTE: usize = 2_000;
/// How often a tick retries when the spec moved under it (TICK_TRIES).
const TICK_TRIES: u32 = 8;

/// The number a person types for an ask: `12` or `#12`, a positive integer. Same rule as
/// specs.ts `askArg`.
pub fn parse_ask(raw: &str) -> Option<i64> {
    let digits = raw.strip_prefix('#').unwrap_or(raw);
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse::<i64>().ok().filter(|n| *n > 0)
}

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

/// A `- [ ] text` or `* [x] text` line, as agent/tasks.ts BOX_RE reads it: the lead up to and
/// including the spaces after the bullet, the box mark, and the rest of the line.
fn box_parts(line: &str) -> Option<(String, char, &str)> {
    let t = line.trim_start_matches(char::is_whitespace);
    let indent = line.len() - t.len();
    let mut cs = t.chars();
    let bullet = cs.next().filter(|c| matches!(c, '-' | '*' | '+'))?;
    let after = cs.as_str();
    let ws1 = after.len() - after.trim_start().len();
    if ws1 == 0 {
        return None;
    }
    let boxed = &after[ws1..];
    let mut bs = boxed.chars();
    if bs.next()? != '[' {
        return None;
    }
    let mark = bs.next().filter(|c| matches!(c, ' ' | 'x' | 'X'))?;
    if bs.next()? != ']' {
        return None;
    }
    let tail = bs.as_str();
    let ws2 = tail.len() - tail.trim_start().len();
    if ws2 == 0 {
        return None;
    }
    let lead = line[..indent + bullet.len_utf8() + ws1].to_owned();
    Some((lead, mark, &tail[ws2..]))
}

/// specs.ts tickDoneWhen: the spec with the one box whose line has `words` ticked (or cleared).
pub fn tick_done_when(text: &str, words: &str, done: bool) -> Result<String, String> {
    let shown = words.trim();
    let want = shown.to_lowercase();
    if want.is_empty() {
        return Err("say which box: a few words of its line".to_owned());
    }
    let hits: Vec<usize> = text
        .split('\n')
        .enumerate()
        .filter_map(|(i, line)| {
            let (_, _, rest) = box_parts(line)?;
            rest.to_lowercase().contains(&want).then_some(i)
        })
        .collect();
    match hits.as_slice() {
        [] => Err(format!("no box in the spec says “{shown}”")),
        [at] => Ok(text
            .split('\n')
            .enumerate()
            .map(|(i, line)| {
                if i != *at {
                    return line.to_owned();
                }
                let (lead, _, rest) = box_parts(line).expect("the hit is a box line");
                format!("{lead}[{}] {rest}", if done { 'x' } else { ' ' })
            })
            .collect::<Vec<_>>()
            .join("\n")),
        many => Err(format!(
            "{} boxes say “{shown}”: use more of the line",
            many.len()
        )),
    }
}

/// Answer this group's paths; `None` for any other path.
pub async fn cmd(shared: &Arc<Shared>, c: &CmdParams) -> Option<Out> {
    let path: Vec<&str> = c.path.iter().map(String::as_str).collect();
    match path.as_slice() {
        ["task", "spec"] => Some(specs(shared, c).await),
        ["task", "spec", "show"] => Some(spec_show(shared, c).await),
        ["task", "spec", "write" | "set"] => Some(spec_write(shared, c).await),
        ["task", "spec", "tick"] => Some(spec_tick(shared, c).await),
        ["task", "spec", "ready"] => Some(spec_ready(shared, c).await),
        ["task", "spec", "cancel" | "close" | "delete"] => Some(spec_end(shared, c).await),
        _ => None,
    }
}

/// Everything after the first `skip` positionals, joined with spaces.
fn words_after(c: &CmdParams, skip: usize) -> String {
    c.args
        .get("_")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .skip(skip)
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(" ")
        })
        .unwrap_or_default()
}

fn flag(c: &CmdParams, k: &str) -> bool {
    c.args.get(k).and_then(Value::as_bool) == Some(true)
}

/// The seat this command runs as, with its channel state read fresh.
async fn fresh_view(
    shared: &Arc<Shared>,
    c: &CmdParams,
) -> Result<(SeatSession, ChannelState), Failure> {
    let (alias, agent) = seat_for(&shared.home, &c.args, &c.env, &c.cwd).map_err(fail)?;
    let seat: SeatSession = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let state = {
        let mut s = seat.lock().await;
        s.look_again();
        s.state(&shared.store, now_ms())
            .await
            .map_err(|e| fail(e.text()))?
            .state
    };
    Ok((seat, state))
}

/// `kiwi specs [--all]`: the open specs and where each stands.
async fn specs(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let (_, state) = fresh_view(shared, c).await?;
    done(format_specs(&state, flag(c, "all")), Value::Null)
}

/// `kiwi spec show N`: #N's spec in full: its stage, Done when and tasks.
async fn spec_show(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let ask = ask_arg(c, 0, "usage: kiwi spec show N")?;
    let (_, state) = fresh_view(shared, c).await?;
    let spec = state.specs.get(&ask).ok_or_else(|| {
        fail(format!(
            "#{ask} has no spec: kiwi spec write {ask} --file spec.md writes one"
        ))
    })?;
    done(format_spec(&state, spec), Value::Null)
}

/// The ask number at positional `i`, or the usage line.
fn ask_arg(c: &CmdParams, i: usize, usage: &str) -> Result<i64, Failure> {
    pos(c, i).and_then(parse_ask).ok_or_else(|| fail(usage))
}

/// The text a spec is written with: `--file`, then the words after N, then stdin.
fn spec_text(c: &CmdParams) -> Result<Option<String>, Failure> {
    if let Some(file) = arg(c, "file") {
        let path = c.cwd.join(file);
        return std::fs::read_to_string(&path)
            .map(Some)
            .map_err(|e| fail(format!("{file}: {e}")));
    }
    let words = words_after(c, 1);
    if !words.is_empty() {
        return Ok(Some(words));
    }
    Ok(arg(c, "stdin").map(str::to_owned))
}

/// The state after writing `body` as #ask's spec, or None when the spec already reads that way.
/// Ports agent/tasks.ts writeSpec: refusals first, then one spec.set event, folded through confirm.
async fn write_spec(
    s: &mut Session,
    store: &Store,
    state: &ChannelState,
    ask: i64,
    text: &str,
    v: Option<i64>,
) -> Result<Option<ChannelState>, Failure> {
    let body = spec_body(text).map_err(fail)?;
    if !state.ask_heads.contains_key(&ask) {
        return Err(fail(format!(
            "#{ask} isn't a person's message, so no spec is written for it"
        )));
    }
    if let Some(was) = state.specs.get(&ask) {
        if let Some(result) = &was.result {
            return Err(fail(format!(
                "#{ask}'s spec is {}, so it no longer changes",
                verdict_word(result.verdict)
            )));
        }
        if v.is_none() && was.text.trim() == body {
            return Ok(None);
        }
    }
    let mut ev = json!({ "op": "spec.set", "ask": ask, "text": body });
    if let Some(v) = v {
        ev["v"] = json!(v);
    }
    let seq = s
        .event(
            store,
            ev,
            &format!("spec of #{ask}"),
            &[],
            None,
            &Post::default(),
        )
        .await
        .map_err(|e| fail(e.text()))?;
    s.confirm(store, seq)
        .await
        .map(Some)
        .map_err(|e| fail(e.text()))
}

fn verdict_word(v: SpecVerdict) -> &'static str {
    match v {
        SpecVerdict::Accepted => "accepted",
        SpecVerdict::Back => "back",
        SpecVerdict::Dropped => "dropped",
    }
}

const SPEC_WRITE_USAGE: &str =
    "usage: kiwi spec write N --file spec.md (or the text, or - for stdin)";

/// `kiwi spec write N --file spec.md`: write or rewrite the spec of a person's message N.
async fn spec_write(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let ask = ask_arg(c, 0, SPEC_WRITE_USAGE)?;
    let text = spec_text(c)?.ok_or_else(|| {
        fail(format!(
            "give the spec: kiwi spec write {ask} --file spec.md, or the text, or - for stdin"
        ))
    })?;
    let (seat, state) = fresh_view(shared, c).await?;
    let mut s = seat.lock().await;
    let after = write_spec(&mut s, &shared.store, &state, ask, &text, None).await?;
    let state = after.as_ref().unwrap_or(&state);
    let spec = state
        .specs
        .get(&ask)
        .ok_or_else(|| fail(format!("#{ask} has no spec after the write")))?;
    done(format!("wrote {}", spec_line(state, spec)), Value::Null)
}

/// `kiwi spec tick N "words" [--undo]`: tick the box under Done when whose line says those words.
async fn spec_tick(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let ask = ask_arg(
        c,
        0,
        "usage: kiwi spec tick N \"words of its line\" [--undo]",
    )?;
    let words = words_after(c, 1);
    let done_now = !flag(c, "undo");
    if words.trim().is_empty() {
        return Err(fail(
            "say which box: kiwi spec tick N \"words of its line\"",
        ));
    }
    let (seat, mut state) = fresh_view(shared, c).await?;
    let mut s = seat.lock().await;
    let mut tries = 1;
    let line = loop {
        let spec = state
            .specs
            .get(&ask)
            .ok_or_else(|| fail(format!("#{ask} has no spec")))?
            .clone();
        let ticked = tick_done_when(&spec.text, &words, done_now).map_err(fail)?;
        match write_spec(&mut s, &shared.store, &state, ask, &ticked, Some(spec.v)).await {
            Ok(after) => {
                let now = after.unwrap_or_else(|| state.clone());
                break spec_line(&now, now.specs.get(&ask).unwrap_or(&spec));
            }
            Err(f) => {
                s.look_again();
                let fresh = s
                    .state(&shared.store, now_ms())
                    .await
                    .map_err(|e| fail(e.text()))?
                    .state;
                let moved = fresh.specs.get(&ask).map(|x| x.v) != Some(spec.v);
                if !moved || tries >= TICK_TRIES {
                    return Err(f);
                }
                tries += 1;
                state = fresh;
            }
        }
    };
    let word = if done_now { "ticked" } else { "unticked" };
    done(format!("{word}: {line}"), Value::Null)
}

/// `kiwi spec ready N [--undo]`: mark #N's spec ready once its reviews pass.
async fn spec_ready(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let ask = ask_arg(c, 0, "usage: kiwi spec ready N [--undo]")?;
    let undo = flag(c, "undo");
    let (seat, state) = fresh_view(shared, c).await?;
    let spec = state
        .specs
        .get(&ask)
        .ok_or_else(|| fail(format!("#{ask} has no spec")))?
        .clone();
    let spec = &spec;
    let mut s = seat.lock().await;
    let (ready_now, after) = if undo {
        if spec.ready.as_ref().map(|r| r.v) != Some(spec.v) {
            (false, None)
        } else {
            let seq = s
                .event(
                    &shared.store,
                    json!({ "op": "spec.unready", "ask": ask, "v": spec.v }),
                    &format!("spec of #{ask} back from ready"),
                    &[],
                    None,
                    &Post::default(),
                )
                .await
                .map_err(|e| fail(e.text()))?;
            (
                false,
                Some(
                    s.confirm(&shared.store, seq)
                        .await
                        .map_err(|e| fail(e.text()))?,
                ),
            )
        }
    } else if spec.ready.as_ref().map(|r| r.v) == Some(spec.v) {
        (true, None)
    } else {
        let seq = s
            .event(
                &shared.store,
                json!({ "op": "spec.ready", "ask": ask, "v": spec.v }),
                &format!("spec of #{ask} ready for approval"),
                &[],
                None,
                &Post::default(),
            )
            .await
            .map_err(|e| fail(e.text()))?;
        (
            true,
            Some(
                s.confirm(&shared.store, seq)
                    .await
                    .map_err(|e| fail(e.text()))?,
            ),
        )
    };
    let now = after.unwrap_or(state);
    let spec = now.specs.get(&ask).unwrap_or(spec);
    let text = match (undo, ready_now) {
        (true, _) => "no longer ready",
        (false, _) => "ready for approval",
    };
    done(format!("{text}: {}", spec_line(&now, spec)), Value::Null)
}

/// `kiwi spec cancel|close|delete N`: end #N's spec. Cancel and delete need the reason for
/// the agents who had its tasks; close takes none.
async fn spec_end(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let sub = c.path.get(2).map(String::as_str).unwrap_or_default();
    let ask = ask_arg(c, 0, &format!("usage: kiwi spec {sub} N"))?;
    let why = {
        let w = words_after(c, 1);
        let t = w.trim();
        if t.is_empty() {
            arg(c, "note").map(|n| n.trim().to_owned())
        } else {
            Some(t.to_owned())
        }
    }
    .filter(|w| !w.is_empty());
    if sub == "cancel" && why.is_none() {
        return Err(fail(format!(
            "say why, so its agents know: kiwi spec cancel {ask} \"why\""
        )));
    }
    let (seat, before) = fresh_view(shared, c).await?;
    let spec = before
        .specs
        .get(&ask)
        .ok_or_else(|| fail(format!("#{ask} has no spec")))?;
    if sub != "delete" {
        if let Some(result) = &spec.result {
            return Err(fail(format!(
                "#{ask}'s spec is already {}",
                verdict_word(result.verdict)
            )));
        }
    }
    let note: Option<String> = why.map(|w| w.chars().take(MAX_SPEC_NOTE).collect());
    let open: Vec<i64> = spec_tasks(&before.tasks, ask)
        .into_iter()
        .filter(|t| t.state != TaskState::Done && t.archived != Some(true))
        .map(|t| t.id)
        .collect();
    let ev = if sub == "delete" {
        let mut e = json!({ "op": "spec.delete", "ask": ask });
        if let Some(n) = &note {
            e["why"] = json!(n);
        }
        e
    } else {
        let mut e = json!({
            "op": "spec.result",
            "ask": ask,
            "verdict": if sub == "close" { "accepted" } else { "dropped" },
        });
        if let Some(n) = &note {
            e["note"] = json!(n);
        }
        e
    };
    let said = match sub {
        "delete" => format!("deleted #{ask}'s spec"),
        "close" => format!("closed #{ask}'s spec"),
        _ => format!("cancelled #{ask}'s spec"),
    };
    let tasks = if sub == "close" || open.is_empty() {
        String::new()
    } else {
        format!(
            "; cancelled {}",
            open.iter()
                .map(|id| task_id(*id))
                .collect::<Vec<_>>()
                .join(", ")
        )
    };
    let after = {
        let mut s = seat.lock().await;
        let me = s.me().to_string();
        let mut owners: Vec<String> = spec_tasks(&before.tasks, ask)
            .into_iter()
            .filter(|t| t.state != TaskState::Done && t.archived != Some(true))
            .filter_map(|t| t.owner.clone())
            .filter(|o| *o != me)
            .collect();
        owners.sort();
        owners.dedup();
        let notify = if sub == "close" { Vec::new() } else { owners };
        let seq = s
            .event(&shared.store, ev, &said, &notify, None, &Post::default())
            .await
            .map_err(|e| fail(e.text()))?;
        s.confirm(&shared.store, seq)
            .await
            .map_err(|e| fail(e.text()))?
    };
    if sub == "delete" {
        return done(
            format!(
                "deleted #{ask}'s spec: it's off the specs list, and the history keeps one line saying so{tasks}"
            ),
            Value::Null,
        );
    }
    let line = match after.specs.get(&ask) {
        Some(spec) => spec_line(&after, spec),
        None => format!("#{ask}"),
    };
    let word = if sub == "close" {
        "closed"
    } else {
        "cancelled"
    };
    done(format!("{word}: {line}{tasks}"), Value::Null)
}
