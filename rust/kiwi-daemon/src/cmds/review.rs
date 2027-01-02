//! The `review` group of commands: see the table in `cmds/mod.rs`. Ports specs.ts and the spec
//! side of agent/tasks.ts (`spec show`, `specs`, `write`, `tick`, `ready`, `cancel`, `close`,
//! `delete`). `comment` and `start` wait on the reply and lease APIs; review, approve, reject,
//! gate, proof, kept, landed and wait are in another group.

use super::ops::shell_word;
use super::stream::Frames;
use super::{Failure, Out, arg, done, fail, pos};
use crate::cmds::talk::parse_duration;
use crate::session::holds::SaidFor;
use crate::session::http;
use crate::session::send::Post;
use crate::session::state::Session;
use crate::session::tasks::TaskChange;
use crate::store::{Store, now_ms};
use crate::{SeatSession, Shared};
use kiwi_core::checks::{run_pin, well_formed_run_id};
use kiwi_core::flow::gate_head;
use kiwi_core::format::{Online, reaches_of, task_state_word};
use kiwi_core::gate_text::{gate_name_ok, gate_note, wait_reason_refusal};
use kiwi_core::membership::inline_text;
use kiwi_core::reentry::lead_checkpoint_refusal;
use kiwi_core::room_rules::is_person;
use kiwi_core::serde_util::OMap;
use kiwi_core::spec_lines::{format_spec, format_specs, planning_text, spec_line};
use kiwi_core::stage::linked_pr;
use kiwi_core::state::ChannelState;
use kiwi_core::state::lead::lead_checkpoint_key;
use kiwi_core::state::reset::no_reviewer;
use kiwi_core::state::specs::{SpecStage, spec_lease, spec_stage, spec_tasks};
use kiwi_core::state::tasks::{open_round, parse_task_id, task_id};
use kiwi_core::state::types::{Member, RoundResult, StepProgress, Task};
use kiwi_core::steps::{parse_span, span_text, step_by_id, well_formed_step_id};
use kiwi_core::task_show::step_lines;
use kiwi_core::wire::{SpecVerdict, TaskState, Verdict};
use kiwi_harness::Quiet;
use kiwi_ipc::CmdParams;
use serde_json::{Value, json};
use std::path::Path;
use std::process::{Command as StdCommand, Stdio};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::process::Command as TokioCommand;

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

const STARTED_GONE: &str = "--started is gone: Kiwi no longer orders a run's start against its approval, so task proof T7 --run ID is enough";
const LANDED_USAGE: &str = "usage: kiwi task landed T7 [--step ID] [--link https://…] [\"note\"]";

pub fn streams(c: &CmdParams) -> bool {
    let p: Vec<&str> = c.path.iter().map(String::as_str).collect();
    matches!(p.as_slice(), ["gate"] | ["task", "gate"])
}

pub async fn stream_cmd(shared: &Arc<Shared>, f: &Frames, c: &CmdParams) -> Option<Out> {
    let p: Vec<&str> = c.path.iter().map(String::as_str).collect();
    match p.as_slice() {
        ["gate"] | ["task", "gate"] => Some(gate_stream(shared, f, c).await),
        _ => None,
    }
}

pub async fn cmd(shared: &Arc<Shared>, c: &CmdParams) -> Option<Out> {
    let path: Vec<&str> = c.path.iter().map(String::as_str).collect();
    match path.as_slice() {
        ["task", "spec"] => Some(specs(shared, c).await),
        ["task", "spec", "show"] => Some(spec_show(shared, c).await),
        ["task", "spec", "write" | "set"] => Some(spec_write(shared, c).await),
        ["task", "spec", "tick"] => Some(spec_tick(shared, c).await),
        ["task", "spec", "ready"] => Some(spec_ready(shared, c).await),
        ["task", "spec", "cancel" | "close" | "delete"] => Some(spec_end(shared, c).await),
        ["task", "spec", "start"] => Some(spec_start(shared, c).await),
        ["task", "spec", "comment"] => Some(Err(fail(NO_COMMENTS))),
        ["task", "wait"] => Some(task_wait(shared, c).await),
        ["task", "checkpoint"] => Some(task_checkpoint(shared, c).await),
        ["task", "link"] => Some(task_link(shared, c).await),
        ["task", "proof"] => Some(task_proof(shared, c).await),
        ["task", "review"] => Some(task_review(shared, c).await),
        ["task", "approve"] => Some(task_verdict(shared, c, true).await),
        ["task", "reject"] => Some(task_verdict(shared, c, false).await),
        ["task", "kept"] => Some(task_kept(shared, c).await),
        ["task", "landed"] => Some(task_landed(shared, c).await),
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
    let (alias, agent) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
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

async fn online_for(shared: &Shared, seat: &SeatSession) -> Result<OMap<String, Online>, Failure> {
    let (alias, me) = {
        let s = seat.lock().await;
        (s.alias.clone(), s.me().to_string())
    };
    crate::presence::online(shared, &alias, &me).await
}

/// `kiwi specs [--all]`: the open specs and where each stands.
async fn specs(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let (seat, state) = fresh_view(shared, c).await?;
    let online = online_for(shared, &seat).await?;
    done(
        format_specs(
            &state,
            flag(c, "all"),
            reaches_of(&online).as_ref().map(|r| r as _),
        ),
        Value::Null,
    )
}

/// `kiwi spec show N`: #N's spec in full: its stage, Done when and tasks.
async fn spec_show(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let ask = ask_arg(c, 0, "usage: kiwi spec show N")?;
    let (seat, state) = fresh_view(shared, c).await?;
    let spec = state.specs.get(&ask).ok_or_else(|| {
        fail(format!(
            "#{ask} has no spec: kiwi spec write {ask} --file spec.md writes one"
        ))
    })?;
    let online = online_for(shared, &seat).await?;
    let me = seat.lock().await.me().to_string();
    done(
        format_spec(
            &state,
            spec,
            reaches_of(&online).as_ref().map(|r| r as _),
            Some(&me),
        ),
        Value::Null,
    )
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
    done(
        format!("wrote {}", spec_line(state, spec, None)),
        Value::Null,
    )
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
                break spec_line(&now, now.specs.get(&ask).unwrap_or(&spec), None);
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
    done(
        format!("{text}: {}", spec_line(&now, spec, None)),
        Value::Null,
    )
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
    let ends = format!("ends #{ask}'s spec");
    let by_hand = Box::pin(async { seat.lock().await.ends_by_hand(&before, &ends).await });
    by_hand.await.map_err(|e| fail(e.text()))?;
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
            "v": spec.v,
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
        Some(spec) => spec_line(&after, spec, None),
        None => format!("#{ask}"),
    };
    let word = if sub == "close" {
        "closed"
    } else {
        "cancelled"
    };
    done(format!("{word}: {line}{tasks}"), Value::Null)
}
fn task_arg_for(raw: Option<&str>, sub: &str) -> Result<i64, Failure> {
    let r = raw.ok_or_else(|| fail(format!("usage: kiwi task {sub} T<id>")))?;
    parse_task_id(r).ok_or_else(|| fail(format!("\"{r}\" isn't a task id (like T12)")))
}

fn task_arg(raw: Option<&str>, usage: &str) -> Result<i64, Failure> {
    raw.and_then(parse_task_id).ok_or_else(|| fail(usage))
}

fn opt_str<'a>(c: &'a CmdParams, k: &str) -> Option<&'a str> {
    c.args.get(k).and_then(Value::as_str)
}

fn opt_list<'a>(c: &'a CmdParams, k: &str) -> Vec<&'a str> {
    match c.args.get(k) {
        Some(Value::Array(a)) => a.iter().filter_map(Value::as_str).collect(),
        Some(Value::String(s)) => vec![s.as_str()],
        _ => Vec::new(),
    }
}

fn read_text_file(cwd: &Path, file: &str) -> Result<String, Failure> {
    std::fs::read_to_string(cwd.join(file))
        .map(|s| s.strip_suffix('\n').unwrap_or(&s).to_string())
        .map_err(|e| fail(format!("can't read {file}: {e}")))
}

fn first_line(text: &str) -> Option<String> {
    text.split('\n')
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(|l| kiwi_core::js::slice_to(l, 200).to_string())
}

fn context_line_on(home: &Path) -> bool {
    crate::hooks::config::load(home)
        .ok()
        .and_then(|cfg| {
            cfg.get("contextLine")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .as_deref()
        != Some("off")
}

fn encode_uri_component(s: &str) -> String {
    let mut out = String::new();
    for b in s.as_bytes() {
        let keep = b.is_ascii_alphanumeric()
            || matches!(
                *b,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            );
        if keep {
            out.push(*b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn ask_fresh(home: &Path, alias: &str, agent: &str, task: i64, at: i64) -> Result<(), Failure> {
    let dir = home.join("fresh");
    std::fs::create_dir_all(&dir).map_err(|e| fail(e.to_string()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    let name = format!(
        "{}~{}.json",
        encode_uri_component(alias),
        encode_uri_component(agent)
    );
    let body = json!({ "task": task, "at": at }).to_string();
    crate::paths::write_private(&dir.join(name), body.as_bytes()).map_err(|e| fail(e.to_string()))
}

fn no_reviewer_warning(
    members: &kiwi_core::serde_util::OMap<String, Member>,
    task: &Task,
) -> Option<String> {
    let none = if task.review.as_deref() == Some("*") {
        no_reviewer(members, task)
    } else {
        None
    };
    none.map(|w| {
        format!(
            "warning: {w}; the lead gives {} a reviewer, or one of them starts a new session",
            task_id(task.id)
        )
    })
}

fn task_status_line(t: &Task, id: i64) -> String {
    let tid = task_id(id);
    let owner = t
        .owner
        .as_deref()
        .filter(|o| !o.is_empty())
        .map(|o| format!(" @{o}"))
        .unwrap_or_default();
    format!(
        "{tid} {}{owner}: {}",
        task_state_word(t),
        inline_text(&t.title, 200)
    )
}

fn parse_round_no(raw: &str) -> Option<i64> {
    let t = raw.trim();
    if t.is_empty() || t.len() > 9 {
        return None;
    }
    let mut b = t.bytes();
    if !matches!(b.next(), Some(b'1'..=b'9')) || !b.all(|x| x.is_ascii_digit()) {
        return None;
    }
    t.parse().ok()
}

fn parse_ci_runs(raw: &str) -> Option<Vec<i64>> {
    let compact: String = raw.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.is_empty() {
        return None;
    }
    let parts: Vec<&str> = compact.split(',').collect();
    if parts.len() > 50 {
        return None;
    }
    let mut out = Vec::with_capacity(parts.len());
    for p in parts {
        if p.is_empty() || p.len() > 16 {
            return None;
        }
        let mut b = p.bytes();
        if !matches!(b.next(), Some(b'1'..=b'9')) || !b.all(|x| x.is_ascii_digit()) {
            return None;
        }
        out.push(p.parse().ok()?);
    }
    Some(out)
}

struct Pinned {
    round: Option<i64>,
    at: Option<String>,
    runs: Option<Vec<i64>>,
}

fn parse_pinned(c: &CmdParams, sub: &str) -> Result<Pinned, Failure> {
    let round_no = match opt_str(c, "round") {
        None => None,
        Some(r) => {
            Some(parse_round_no(r).ok_or_else(|| fail(format!("\"{r}\" isn't a round number")))?)
        }
    };
    let run_ids = opt_list(c, "run");
    if run_ids.len() > 1 {
        return Err(fail(
            "--run names one run: the run id this task declares or its round is pinned to",
        ));
    }
    let run_id = run_ids.first().map(|s| s.trim());
    if let Some(r) = run_id
        && !well_formed_run_id(&json!(r))
    {
        return Err(fail(format!(
            "\"{}\" isn't a run id: letters, digits and . _ : / @ + -, at most 200",
            run_ids[0]
        )));
    }
    let at_opt = opt_str(c, "at").map(str::trim).filter(|s| !s.is_empty());
    if run_id.is_some() && at_opt.is_some() {
        return Err(fail(
            "--at pins a round to a commit and --run to a run: give one",
        ));
    }
    let runs_raw = opt_str(c, "runs");
    if run_id.is_some() && runs_raw.is_some() {
        return Err(fail(
            "--runs names the CI runs at a PR's head, and a run task has no head: leave it out",
        ));
    }
    let pinned = match run_id {
        Some(r) => Some(run_pin(r)),
        None => at_opt.map(str::to_string),
    };
    if opt_str(c, "started").is_some() {
        return Err(fail(STARTED_GONE));
    }
    if runs_raw.is_some() && sub != "approve" {
        return Err(fail(
            "--runs goes on task approve: the CI runs the PASS relies on",
        ));
    }
    let runs = match runs_raw {
        None => None,
        Some(raw) => Some(parse_ci_runs(raw).ok_or_else(|| {
            fail(format!(
                "\"{raw}\" isn't a list of CI run ids: --runs 123,456"
            ))
        })?),
    };
    Ok(Pinned {
        round: round_no,
        at: pinned,
        runs,
    })
}

fn branch_areas(task: i64, prefix: Option<&str>, cwd: &Path) -> Option<Vec<String>> {
    let git = |args: &[&str]| -> Option<String> {
        let out = StdCommand::new("git")
            .quiet()
            .args(args)
            .current_dir(cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        out.status
            .success()
            .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
    };
    let is_default = |name: &str| matches!(name, "main" | "master" | "trunk" | "HEAD");
    let head = git(&["rev-parse", "--abbrev-ref", "HEAD"]);
    let here = head.as_deref().is_some_and(|h| {
        !is_default(h) && kiwi_core::prs::task_of_branch(Some(h), prefix) == Some(task)
    });
    let branch = if here {
        "HEAD".to_string()
    } else {
        let p = prefix?;
        git(&[
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(refname:short)",
            "refs/heads",
            "refs/remotes/origin",
        ])?
        .lines()
        .filter(|l| !l.is_empty())
        .find(|r| {
            let name = r.strip_prefix("origin/").unwrap_or(r);
            !is_default(name) && kiwi_core::prs::task_of_branch(Some(name), Some(p)) == Some(task)
        })?
        .to_string()
    };
    let remote = "refs/remotes/origin/";
    let bases: Vec<String> = git(&["for-each-ref", "--format=%(refname)", remote])?
        .lines()
        .filter(|l| !l.is_empty())
        .filter(|r| {
            kiwi_core::prs::task_of_branch(Some(r.strip_prefix(remote).unwrap_or(r)), prefix)
                .is_none()
        })
        .map(str::to_string)
        .collect();
    if bases.is_empty() {
        return None;
    }
    let mut args = vec![
        "log",
        "--no-merges",
        "--name-only",
        "--format=",
        branch.as_str(),
        "--not",
    ];
    for b in &bases {
        args.push(b.as_str());
    }
    let committed = git(&args)?;
    let mut seen = std::collections::HashSet::new();
    let mut files = Vec::new();
    for f in committed.lines().filter(|l| !l.is_empty()) {
        if seen.insert(f.to_string()) {
            files.push(f.to_string());
        }
    }
    if here && let Some(dirty) = git(&["diff", "--name-only", "HEAD"]) {
        for f in dirty.lines().filter(|l| !l.is_empty()) {
            if seen.insert(f.to_string()) {
                files.push(f.to_string());
            }
        }
    }
    let areas = kiwi_core::routing::areas_of(&files);
    (!areas.is_empty()).then_some(areas)
}

async fn task_review(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let id = task_arg_for(pos(c, 0), "review")?;
    let summary_file = match opt_str(c, "file") {
        Some(f) => {
            let text = read_text_file(&c.cwd, f)?;
            if text.trim().is_empty() {
                return Err(fail(format!("{f} is empty")));
            }
            Some(text)
        }
        None => None,
    };
    let rest = rest_words(c);
    let note = if !rest.is_empty() {
        Some(rest.clone())
    } else {
        arg(c, "note").map(str::to_string)
    };
    let summary = summary_file
        .as_deref()
        .or(note.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let pinned = parse_pinned(c, "review")?.at;
    let opt_review = opt_str(c, "review");
    let (seat, before) = fresh_view(shared, c).await?;
    let me = seat.lock().await.me().to_string();
    let reviewed = before.tasks.get(&id);
    let asker = before.members.get(&me);
    if let Some(r) = reviewed
        && r.review.as_deref().is_none_or(str::is_empty)
        && opt_review.is_none()
        && asker.is_some_and(|m| !is_person(m))
    {
        let tid = task_id(id);
        return Err(fail(format!(
            "{tid} has no reviewer: kiwi task review {tid} --review NAME (or any)"
        )));
    }
    let kept = reviewed
        .filter(|_| opt_review.is_some() && pinned.is_none())
        .and_then(open_round)
        .cloned();
    let kept_at = match &kept {
        Some(k) => match k.at.as_deref().filter(|a| !a.is_empty()) {
            Some(a) => format!("round {} stays open at {a}", k.n),
            None => format!("round {} stays open at no commit", k.n),
        },
        None => String::new(),
    };
    let areas = if kept.is_none() {
        branch_areas(id, before.branch_prefix.as_deref(), &c.cwd)
    } else {
        None
    };
    let change = if kept.is_some() {
        let combined = match note.as_deref().filter(|n| !n.is_empty()) {
            Some(n) => format!("{kept_at}; {n}"),
            None => kept_at.clone(),
        };
        TaskChange {
            note: Some(combined),
            review: opt_review.map(|r| (!r.is_empty()).then(|| r.to_string())),
            ..TaskChange::default()
        }
    } else {
        TaskChange {
            state: Some("review".into()),
            summary,
            review: opt_review.map(|r| (!r.is_empty()).then(|| r.to_string())),
            at: pinned,
            areas,
            ..TaskChange::default()
        }
    };
    let mut s = seat.lock().await;
    let state = s
        .task_update(&shared.store, id, change, None)
        .await
        .map_err(|e| fail(e.text()))?;
    let t = state
        .tasks
        .get(&id)
        .ok_or_else(|| fail(format!("no task {}", task_id(id))))?;
    if kept.is_some() {
        let who = match t.review.as_deref() {
            Some("*") => "anyone who hasn't worked on it",
            Some(r) => r,
            None => "",
        };
        return done(
            format!("{}'s review moved to {who}: {kept_at}", task_id(id)),
            Value::Null,
        );
    }
    let mut lines = vec![task_status_line(t, id)];
    if let Some(a) = t.areas.as_ref().filter(|a| !a.is_empty()) {
        lines.push(format!(
            "folders it changed (for kiwi task who): {}",
            a.join(", ")
        ));
    }
    if open_round(t).is_some()
        && let Some(warn) = no_reviewer_warning(&state.members, t)
    {
        lines.push(warn);
    }
    done(lines.join("\n"), Value::Null)
}

async fn task_verdict(shared: &Arc<Shared>, c: &CmdParams, approve: bool) -> Out {
    let sub = if approve { "approve" } else { "reject" };
    let id = task_arg_for(pos(c, 0), sub)?;
    let review = match opt_str(c, "file") {
        Some(f) => {
            let text = read_text_file(&c.cwd, f)?;
            if text.trim().is_empty() {
                return Err(fail(format!("{f} is empty")));
            }
            Some(text)
        }
        None => None,
    };
    let rest = rest_words(c);
    let note = if !rest.is_empty() {
        Some(rest)
    } else if let Some(n) = arg(c, "note") {
        Some(n.to_string())
    } else {
        review.as_deref().and_then(first_line)
    };
    let Pinned {
        round: round_no,
        at: pinned,
        runs,
    } = parse_pinned(c, sub)?;
    let change = if approve {
        TaskChange {
            state: Some("done".into()),
            verdict: Some(Verdict::Approved),
            note,
            round: round_no,
            at: pinned,
            runs,
            ..TaskChange::default()
        }
    } else {
        let reason = note.ok_or_else(|| {
            fail("usage: kiwi task reject T7 \"what needs to change\" (or --file review.md)")
        })?;
        TaskChange {
            state: Some("doing".into()),
            verdict: Some(Verdict::Rejected),
            note: Some(reason),
            round: round_no,
            at: pinned,
            ..TaskChange::default()
        }
    };
    let (alias, agent) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat: SeatSession = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let mut s = seat.lock().await;
    s.look_again();
    let state = s
        .task_update(&shared.store, id, change, review.as_deref())
        .await
        .map_err(|e| fail(e.text()))?;
    let t = state
        .tasks
        .get(&id)
        .ok_or_else(|| fail(format!("no task {}", task_id(id))))?;
    done(task_status_line(t, id), Value::Null)
}

fn is_full_sha(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn git_in(cwd: &Path, args: &[&str]) -> (bool, String) {
    match StdCommand::new("git")
        .quiet()
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
    {
        Ok(o) => (
            o.status.success(),
            String::from_utf8_lossy(&o.stdout).trim().to_string(),
        ),
        Err(_) => (false, String::new()),
    }
}

fn resolve_git(cwd: &Path, r: &str, kind: &str) -> Option<String> {
    let spec = format!("{r}^{{{kind}}}");
    let (ok, out) = git_in(cwd, &["rev-parse", "--verify", "--quiet", &spec]);
    (ok && is_full_sha(&out)).then_some(out)
}

fn parents_of(cwd: &Path, commit: &str) -> Option<Vec<String>> {
    let (ok, out) = git_in(cwd, &["rev-list", "--parents", "-n", "1", commit]);
    let mut parts = out.split_whitespace();
    let self_sha = parts.next()?;
    (ok && self_sha == commit).then(|| parts.map(str::to_string).collect())
}

fn clean_merge_tree(cwd: &Path, ours: &str, theirs: &str) -> Option<String> {
    let (ok, out) = git_in(cwd, &["merge-tree", "--write-tree", ours, theirs]);
    let tree = out.split('\n').next().unwrap_or("");
    (ok && is_full_sha(tree)).then(|| tree.to_string())
}

fn short_sha(s: &str) -> &str {
    &s[..s.len().min(7)]
}

enum HeadCompare {
    Same {
        head: String,
    },
    Kept {
        how: &'static str,
        head: String,
        approved: String,
        tip: String,
    },
    Changed {
        why: String,
    },
}

fn compare_heads(cwd: &Path, approved_ref: &str, head_ref: &str, target: &str) -> HeadCompare {
    let Some(approved) = resolve_git(cwd, approved_ref, "commit") else {
        return HeadCompare::Changed {
            why: format!("the approved commit {approved_ref} isn't in this checkout"),
        };
    };
    let Some(head) = resolve_git(cwd, head_ref, "commit") else {
        return HeadCompare::Changed {
            why: format!("{head_ref} isn't a commit in this checkout"),
        };
    };
    if head == approved {
        return HeadCompare::Same { head };
    }
    let Some(tip) = resolve_git(cwd, target, "commit") else {
        return HeadCompare::Changed {
            why: format!("{target} isn't in this checkout (git fetch first)"),
        };
    };
    if let Some(tree) = resolve_git(cwd, &head, "tree")
        && Some(&tree) == resolve_git(cwd, &approved, "tree").as_ref()
    {
        return HeadCompare::Kept {
            how: "same-tree",
            head,
            approved,
            tip,
        };
    }
    let mut at = head.clone();
    for _ in 0..50 {
        let Some(parents) = parents_of(cwd, &at) else {
            return HeadCompare::Changed {
                why: format!("{} can't be read in this checkout", short_sha(&at)),
            };
        };
        if parents.len() != 2 {
            return HeadCompare::Changed {
                why: format!(
                    "{} isn't a merge of two parents, so it may change the task's code",
                    short_sha(&at)
                ),
            };
        }
        let (first, second) = (&parents[0], &parents[1]);
        if !git_in(cwd, &["merge-base", "--is-ancestor", second, &tip]).0 {
            return HeadCompare::Changed {
                why: format!(
                    "{} merges {}, which isn't on {target}",
                    short_sha(&at),
                    short_sha(second)
                ),
            };
        }
        let Some(merged) = clean_merge_tree(cwd, first, second) else {
            return HeadCompare::Changed {
                why: format!("{} merges {target} with a conflict", short_sha(&at)),
            };
        };
        if Some(&merged) != resolve_git(cwd, &at, "tree").as_ref() {
            return HeadCompare::Changed {
                why: format!(
                    "{} holds edits beyond the merge of {target}",
                    short_sha(&at)
                ),
            };
        }
        if first == &approved {
            return HeadCompare::Kept {
                how: "clean-merge",
                head,
                approved,
                tip,
            };
        }
        at = first.clone();
    }
    HeadCompare::Changed {
        why: format!(
            "more than 50 merges sit between {} and {}",
            short_sha(&approved),
            short_sha(&head)
        ),
    }
}

fn repo_of(cwd: &Path) -> Option<String> {
    let (ok, url) = git_in(cwd, &["remote", "get-url", "origin"]);
    if !ok || url.is_empty() {
        return None;
    }
    let trimmed = url.strip_suffix(".git").unwrap_or(&url);
    let mut slash = trimmed.rsplitn(3, ['/', ':']);
    let repo = slash.next()?;
    let owner = slash.next()?;
    if owner.is_empty()
        || repo.is_empty()
        || owner.chars().any(char::is_whitespace)
        || repo.chars().any(char::is_whitespace)
    {
        return None;
    }
    Some(format!("{owner}/{repo}"))
}

fn target_of(cwd: &Path) -> String {
    let (ok, out) = git_in(
        cwd,
        &[
            "symbolic-ref",
            "--quiet",
            "--short",
            "refs/remotes/origin/HEAD",
        ],
    );
    if ok && !out.is_empty() {
        out
    } else {
        "origin/main".into()
    }
}

async fn task_kept(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let id = task_arg_for(pos(c, 0), "kept")?;
    let tid = task_id(id);
    let (seat, now) = fresh_view(shared, c).await?;
    let t = now
        .tasks
        .get(&id)
        .ok_or_else(|| fail(format!("no task {tid}")))?;
    let approved_at = t
        .rounds
        .last()
        .filter(|r| matches!(r.result, RoundResult::Approved { .. }))
        .and_then(|r| r.at.as_deref())
        .filter(|a| !a.is_empty())
        .ok_or_else(|| {
            fail(format!(
                "{tid} has no approval pinned to a commit, so there is nothing to keep"
            ))
        })?;
    let target = opt_str(c, "onto")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| target_of(&c.cwd));
    let head_ref = opt_str(c, "at")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("HEAD");
    match compare_heads(&c.cwd, approved_at, head_ref, &target) {
        HeadCompare::Same { head } => done(
            format!(
                "{tid} is approved at {}: nothing to record",
                short_sha(&head)
            ),
            Value::Null,
        ),
        HeadCompare::Changed { why } => Err(fail(format!(
            "{tid}'s approval doesn't hold here: {why}. Send it for a new round: kiwi task review {tid} --at SHA"
        ))),
        HeadCompare::Kept {
            how,
            head,
            approved,
            tip,
        } => {
            let repo = linked_pr(&now, t)
                .map(|p| p.repo.clone())
                .or_else(|| repo_of(&c.cwd))
                .ok_or_else(|| {
                    fail("this checkout has no origin remote to name the target repo")
                })?;
            let change = TaskChange {
                kept: Some(json!({
                    "head": head,
                    "approved": approved,
                    "how": how,
                    "repo": repo,
                    "ref": target,
                    "tip": tip,
                })),
                ..TaskChange::default()
            };
            let mut s = seat.lock().await;
            s.task_update(&shared.store, id, change, None)
                .await
                .map_err(|e| fail(e.text()))?;
            let words = if how == "same-tree" {
                "has the same tree as".to_string()
            } else {
                format!("is a clean merge of {target} into")
            };
            done(
                format!(
                    "{tid}'s approval holds at {}: it {words} the approved {}",
                    short_sha(&head),
                    short_sha(&approved)
                ),
                Value::Null,
            )
        }
    }
}

fn landed_line(t: &Task, step: &str) -> String {
    let tid = task_id(t.id);
    let next = if t.state == TaskState::Done {
        format!("{tid} is done")
    } else {
        format!("{tid} is still {}", t.state.as_str())
    };
    let ended = step_by_id(t.steps.as_deref(), step)
        .is_some_and(|s| matches!(s.progress, StepProgress::Ended { .. }));
    if ended {
        format!("ended step {step} of {tid}: {next}")
    } else {
        format!(
            "sent the end of step {step} of {tid}, but the task doesn't show it yet: check with kiwi task show {tid}"
        )
    }
}

fn landed_again(c: &CmdParams, step: &str, link: Option<&str>, note: Option<&str>) -> String {
    let task = pos(c, 0).unwrap_or_default();
    let mut words = vec!["kiwi task landed".to_string(), shell_word(task)];
    for (flag, value) in [
        ("--step", Some(step)),
        ("--link", link),
        ("-c", arg(c, "channel")),
        ("--as", arg(c, "as")),
    ] {
        if let Some(value) = value {
            words.push(format!("{flag} {}", shell_word(value)));
        }
    }
    words.extend(note.map(shell_word));
    words.join(" ")
}

async fn task_landed(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let id = task_arg_for(pos(c, 0), "landed")?;
    let tid = task_id(id);
    let links = opt_list(c, "link");
    if links.len() > 1 {
        return Err(fail(
            "--link names one link: where the step's result can be seen",
        ));
    }
    let link = links.first().map(|s| s.trim());
    if let Some(l) = link
        && (!l.starts_with("https://") || l.len() <= 8 || l.chars().any(char::is_whitespace))
    {
        return Err(fail(format!("\"{l}\" isn't an https link")));
    }
    let step = opt_str(c, "step")
        .or_else(|| opt_str(c, "step-id"))
        .map(str::trim);
    if let Some(st) = step
        && !well_formed_step_id(&json!(st))
    {
        return Err(fail(format!(
            "\"{st}\" isn't a step id: kiwi task steps {tid} lists them (s1, s2, …)\n{LANDED_USAGE}"
        )));
    }
    let rest = rest_words(c);
    let note = if !rest.is_empty() {
        Some(rest)
    } else {
        arg(c, "note").map(str::to_string)
    };
    let (alias, agent) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat: SeatSession = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let mut s = seat.lock().await;
    s.look_again();
    let (state, done_step) = s
        .task_landed(
            &shared.store,
            id,
            step,
            link,
            note.as_deref(),
            |step, words| match words {
                SaidFor::ThisStep => landed_again(c, step, link, note.as_deref()),
                SaidFor::EndedStep => landed_again(c, step, None, None),
            },
        )
        .await
        .map_err(|e| fail(e.text()))?;
    let t = state
        .tasks
        .get(&id)
        .ok_or_else(|| fail(format!("no task {tid}")))?;
    s.read_steps(&shared.store, &state, t).await;
    let mut lines = vec![landed_line(t, &done_step)];
    lines.extend(step_lines(&state, t, now_ms()));
    done(lines.join("\n"), Value::Null)
}

const NO_COMMENTS: &str = "specs have no comments any more: say it in your task's thread (kiwi send --to T7 \"…\") and the orchestrator settles it, or as the orchestrator, in your chat (kiwi send \"…\")";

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
    let (alias, agent) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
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

async fn task_checkpoint(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    if pos(c, 0) == Some("lead") {
        let where_text = match arg(c, "file") {
            Some(file) => read_text_file(&c.cwd, file)?,
            None => {
                let words = rest_words(c);
                if words.trim().is_empty() {
                    arg(c, "note").unwrap_or_default().to_owned()
                } else {
                    words
                }
            }
        };
        let trimmed = where_text.trim();
        if trimmed.is_empty() {
            return Err(fail(
                "usage: kiwi task checkpoint lead --file note.md (where the channel stands: what you're waiting on, decisions in flight, next, traps)",
            ));
        }
        let (seat, state) = fresh_view(shared, c).await?;
        let me = seat.lock().await.me().to_string();
        if let Some(refused) = lead_checkpoint_refusal(&state, &me, trimmed) {
            return Err(fail(refused));
        }
        let mut s = seat.lock().await;
        let seq = s
            .set_fact(&shared.store, &lead_checkpoint_key(&me), trimmed, None)
            .await
            .map_err(|e| fail(e.text()))?;
        s.confirm(&shared.store, seq)
            .await
            .map_err(|e| fail(e.text()))?;
        let msg = if context_line_on(&shared.home) {
            "lead checkpoint saved: a new session of yours starts from it"
        } else {
            "lead checkpoint saved"
        };
        return done(msg, Value::Null);
    }
    const USAGE: &str = "usage: kiwi task checkpoint T7 --file note.md (where the work stands: branch, last commit, done, next, traps)";
    let id = task_arg_for(pos(c, 0), "checkpoint")?;
    let where_text = match arg(c, "file") {
        Some(file) => read_text_file(&c.cwd, file)?,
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
    let fresh = flag(c, "fresh");
    if fresh {
        if c.env.get("KIWI_LOOP").and_then(Value::as_str) != Some("1") {
            return Err(fail(
                "--fresh starts a new kiwi loop session from the checkpoint, and this session isn't one kiwi loop started",
            ));
        }
        if c.env.get("KIWI_LOOP_TASK").and_then(Value::as_str) != Some(id.to_string().as_str()) {
            return Err(fail(format!(
                "--fresh restarts the loop session working on a task, and this session isn't working on {tid}: save the checkpoint without --fresh"
            )));
        }
    }
    let (alias, agent) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat: SeatSession = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let mut s = seat.lock().await;
    s.look_again();
    let me = s.me().to_owned();
    let state = s
        .task_update(
            &shared.store,
            id,
            TaskChange {
                note: Some(note),
                checkpoint: true,
                ..TaskChange::default()
            },
            None,
        )
        .await
        .map_err(|e| fail(e.text()))?;
    if fresh {
        ask_fresh(&shared.home, &alias, &me, id, now_ms())?;
    }
    let t = state
        .tasks
        .get(&id)
        .ok_or_else(|| fail(format!("no task {tid}")))?;
    let second = if fresh {
        format!(
            "checkpoint saved: end your turn, and the loop starts a fresh session on {tid} from it"
        )
    } else if context_line_on(&shared.home) {
        format!("checkpoint saved: a new session of yours starts {tid} from it")
    } else {
        format!("checkpoint saved on {tid}")
    };
    done(
        format!("{}\n{second}", task_status_line(t, id)),
        Value::Null,
    )
}

async fn task_link(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    const USAGE: &str = "usage: kiwi task link T7 N (N is the number of a person's message; the owner of T7 is told and reads it in full)";
    let id = task_arg_for(pos(c, 0), "link")?;
    let given = pos(c, 1).unwrap_or("");
    let digits = given.strip_prefix('#').unwrap_or(given);
    let seq = Some(digits)
        .filter(|d| d.len() <= 16 && !d.starts_with('0') && d.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|d| d.parse::<i64>().ok())
        .ok_or_else(|| fail(USAGE))?;
    let (alias, agent) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat: SeatSession = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let mut s = seat.lock().await;
    s.look_again();
    let (state, linked) = s
        .task_link(&shared.store, id, seq)
        .await
        .map_err(|e| fail(e.text()))?;
    let t = state
        .tasks
        .get(&id)
        .ok_or_else(|| fail(format!("no task {}", task_id(id))))?;
    let line = kiwi_core::request::linked_line(&state, t, s.me(), &linked);
    done(line, Value::Null)
}

async fn task_proof(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    const USAGE: &str = "usage: kiwi task proof T7 https://… [--label \"preview\"] [--note \"…\"], or kiwi task proof T7 --run ID";
    let id = task_arg_for(pos(c, 0), "proof")?;
    let url = pos(c, 1).map(str::to_owned);
    let run_ids = opt_list(c, "run");
    if run_ids.len() > 1 {
        return Err(fail(
            "--run names one run: the run id this task declares or its round is pinned to",
        ));
    }
    let run_id = run_ids.first().map(|s| s.trim().to_string());
    if let Some(r) = &run_id
        && !well_formed_run_id(&json!(r))
    {
        return Err(fail(format!(
            "\"{}\" isn't a run id: letters, digits and . _ : / @ + -, at most 200",
            run_ids[0]
        )));
    }
    if opt_str(c, "started").is_some() {
        return Err(fail(STARTED_GONE));
    }
    if url.is_none() && run_id.is_none() {
        return Err(fail(USAGE));
    }
    let change = TaskChange {
        proof: url.map(|u| (u, arg(c, "label").map(str::to_string))),
        run: run_id,
        note: arg(c, "note").map(str::to_string),
        ..TaskChange::default()
    };
    let (alias, agent) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat: SeatSession = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let mut s = seat.lock().await;
    s.look_again();
    let state = s
        .task_update(&shared.store, id, change, None)
        .await
        .map_err(|e| fail(e.text()))?;
    let t = state
        .tasks
        .get(&id)
        .ok_or_else(|| fail(format!("no task {}", task_id(id))))?;
    done(task_status_line(t, id), Value::Null)
}

const GATE_TAIL: usize = 300;
const GATE_GRACE: Duration = Duration::from_secs(2);

fn gate_tail(text: &str) -> String {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let lines: Vec<&str> = trimmed.split('\n').collect();
    let start = lines.len().saturating_sub(3);
    let joined = lines[start..].join(" / ");
    let units = joined.encode_utf16().count();
    if units > GATE_TAIL {
        let skip = units - GATE_TAIL;
        let mut seen = 0;
        let mut cut = 0;
        for (i, ch) in joined.char_indices() {
            if seen >= skip {
                cut = i;
                break;
            }
            seen += ch.len_utf16();
        }
        format!("…{}", &joined[cut..])
    } else {
        joined
    }
}

#[cfg(unix)]
fn stop_process_group(pid: u32, hard: bool) {
    use rustix::process::{Pid, Signal, kill_process_group};
    if let Some(p) = Pid::from_raw(pid as i32) {
        let sig = if hard { Signal::Kill } else { Signal::Term };
        let _ = kill_process_group(p, sig);
    }
}

#[cfg(not(unix))]
fn stop_process_group(_pid: u32, _hard: bool) {}

enum GateRun {
    Done { ok: bool, detail: String },
    Cancelled,
}

async fn run_gate_command(
    command: &str,
    cwd: &Path,
    timeout: Duration,
    limit: &str,
    f: &Frames,
) -> GateRun {
    let mut cmd = TokioCommand::new("sh");
    cmd.quiet();
    cmd.args(["-c", command])
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    cmd.process_group(0);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return GateRun::Done {
                ok: false,
                detail: format!("couldn't start command: {e}"),
            };
        }
    };
    let pid = child.id();
    let mut out_pipe = child.stdout.take();
    let mut err_pipe = child.stderr.take();
    let out_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        if let Some(mut r) = out_pipe.take() {
            let _ = r.read_to_end(&mut buf).await;
        }
        String::from_utf8_lossy(&buf).into_owned()
    });
    let err_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        if let Some(mut r) = err_pipe.take() {
            let _ = r.read_to_end(&mut buf).await;
        }
        String::from_utf8_lossy(&buf).into_owned()
    });
    let mut late = false;
    let status = tokio::select! {
        res = child.wait() => res.ok(),
        _ = tokio::time::sleep(timeout) => {
            late = true;
            if let Some(p) = pid {
                stop_process_group(p, false);
            } else {
                let _ = child.start_kill();
            }
            match tokio::time::timeout(GATE_GRACE, child.wait()).await {
                Ok(res) => res.ok(),
                Err(_) => {
                    if let Some(p) = pid {
                        stop_process_group(p, true);
                    }
                    let _ = child.kill().await;
                    child.wait().await.ok()
                }
            }
        }
        _ = f.closed() => {
            if let Some(p) = pid {
                stop_process_group(p, false);
            } else {
                let _ = child.start_kill();
            }
            let _ = tokio::time::timeout(GATE_GRACE, child.wait()).await;
            if let Some(p) = pid {
                stop_process_group(p, true);
            }
            let _ = child.kill().await;
            let _ = child.wait().await;
            return GateRun::Cancelled;
        }
    };
    let stdout = out_task.await.unwrap_or_default();
    let stderr = err_task.await.unwrap_or_default();
    let code = status.and_then(|s| s.code()).unwrap_or(1);
    let raw = if code == 0 {
        stdout.as_str()
    } else if !stderr.is_empty() {
        stderr.as_str()
    } else {
        stdout.as_str()
    };
    let said = gate_tail(raw);
    if late {
        GateRun::Done {
            ok: false,
            detail: format!(
                "timed out after {limit}{}",
                if said.is_empty() {
                    String::new()
                } else {
                    format!(": {said}")
                }
            ),
        }
    } else {
        GateRun::Done {
            ok: code == 0,
            detail: format!(
                "exit {code}{}",
                if said.is_empty() {
                    String::new()
                } else {
                    format!(": {said}")
                }
            ),
        }
    }
}

fn resolve_redirect(base: &str, location: &str) -> Option<String> {
    if location.starts_with("http://") || location.starts_with("https://") {
        return Some(location.to_string());
    }
    let u = http::Url::parse(base)?;
    if location.starts_with('/') {
        Some(format!("{}{location}", u.origin()))
    } else {
        let dir = match u.target.rfind('/') {
            Some(i) => &u.target[..=i],
            None => "/",
        };
        Some(format!("{}{dir}{location}", u.origin()))
    }
}

async fn fetch_gate_url(url: &str, timeout: Duration, f: &Frames) -> GateRun {
    let deadline = tokio::time::Instant::now() + timeout;
    let mut current = url.to_string();
    for _ in 0..10 {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        if rem.is_zero() {
            return GateRun::Done {
                ok: false,
                detail: "The operation timed out.".into(),
            };
        }
        let req = http::request(&current, "GET", &[], None, rem);
        let res = tokio::select! {
            r = req => r,
            _ = f.closed() => return GateRun::Cancelled,
        };
        match res {
            Ok(resp) => {
                if matches!(resp.status, 301 | 302 | 303 | 307 | 308)
                    && let Some(loc) = resp.header("location")
                    && let Some(next) = resolve_redirect(&current, loc)
                {
                    current = next;
                    continue;
                }
                return GateRun::Done {
                    ok: (200..300).contains(&resp.status),
                    detail: format!("HTTP {}", resp.status),
                };
            }
            Err(e) => {
                return GateRun::Done {
                    ok: false,
                    detail: e.why,
                };
            }
        }
    }
    GateRun::Done {
        ok: false,
        detail: "too many redirects".into(),
    }
}

async fn gate_stream(shared: &Arc<Shared>, f: &Frames, c: &CmdParams) -> Out {
    const USAGE: &str = "usage: kiwi gate NAME --task T7 (--run \"command\" | --link https://… | --result pass|fail [\"detail\"]) [--timeout 30m]";
    let name = pos(c, 0).unwrap_or_default().to_owned();
    if !gate_name_ok(&name) {
        return Err(fail(USAGE));
    }
    let id = task_arg(arg(c, "task"), USAGE)?;
    let runs = opt_list(c, "run");
    let links = opt_list(c, "link");
    if runs.len() > 1 || links.len() > 1 {
        return Err(fail(USAGE));
    }
    let command = runs.first().copied();
    let link = links.first().copied();
    let result = opt_str(c, "result");
    let ways = usize::from(command.is_some())
        + usize::from(link.is_some())
        + usize::from(result.is_some());
    if ways != 1 {
        return Err(fail(USAGE));
    }
    if let Some(r) = result
        && r != "pass"
        && r != "fail"
    {
        return Err(fail(USAGE));
    }
    if let Some(l) = link
        && !l.starts_with("http://")
        && !l.starts_with("https://")
    {
        return Err(fail("--link takes an http or https address"));
    }
    let tid = task_id(id);
    let (alias, agent) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat: SeatSession = shared
        .session(&alias, &agent)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let head = {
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
        gate_head(&view.state, task).map(str::to_string)
    };
    let limit = arg(c, "timeout").unwrap_or("30m");
    let secs = parse_duration(limit).ok_or_else(|| {
        fail(format!(
            "bad duration \"{limit}\" (try 30m, 2h, 1.5h, 7d, 90s)"
        ))
    })?;
    let ms = (secs * 1000.0).round() as i64;
    let timeout = Duration::from_millis(ms.max(1) as u64);
    let started = now_ms();
    let outcome = if let Some(r) = result {
        let words = rest_words(c);
        let t = words.trim();
        GateRun::Done {
            ok: r == "pass",
            detail: inline_text(if t.is_empty() { "reported" } else { t }, 200),
        }
    } else {
        {
            let mut s = seat.lock().await;
            let seq = s
                .event(
                    &shared.store,
                    json!({
                        "op": "task.wait",
                        "task": id,
                        "reason": format!("gate {name}: running"),
                        "until": started + ms,
                    }),
                    &format!("{tid} waits: gate {name}: running"),
                    &[],
                    None,
                    &Post::default(),
                )
                .await
                .map_err(|e| fail(e.text()))?;
            s.confirm(&shared.store, seq)
                .await
                .map_err(|e| fail(e.text()))?;
        }
        if let Some(cmd_str) = command {
            run_gate_command(cmd_str, &c.cwd, timeout, limit, f).await
        } else {
            fetch_gate_url(link.unwrap_or(""), timeout, f).await
        }
    };
    let GateRun::Done { ok, detail } = outcome else {
        return Ok(json!({ "text": "", "data": Value::Null }));
    };
    let mut s = seat.lock().await;
    s.look_again();
    let fresh = s
        .state(&shared.store, now_ms())
        .await
        .map_err(|e| fail(e.text()))?;
    if fresh
        .state
        .tasks
        .get(&id)
        .and_then(|t| t.wait.as_ref())
        .is_some()
    {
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
    }
    let took = if result.is_none() {
        format!(" in {}", span_text(now_ms() - started))
    } else {
        String::new()
    };
    let note = gate_note(&name, ok, head.as_deref(), &format!("{took} ({detail})"));
    s.task_update(
        &shared.store,
        id,
        TaskChange {
            note: Some(note.clone()),
            ..TaskChange::default()
        },
        None,
    )
    .await
    .map_err(|e| fail(e.text()))?;
    if ok {
        done(format!("{tid}: {note}"), Value::Null)
    } else {
        f.line(&format!("{tid}: {note}"));
        Err(fail(format!("gate {name} failed")))
    }
}

/// The planning window a `spec start` takes when --ttl isn't given (PLAN_TTL, 30m).
const PLAN_TTL_SEC: f64 = 30.0 * 60.0;

/// `kiwi spec start N [--ttl 30m]`: take an approved spec that waits for an agent, and plan it.
/// Ports specs.ts `start` and agent/tasks.ts startSpec: the spec must be queued, and the spec
/// lease must be ours once taken.
async fn spec_start(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let ask = ask_arg(c, 0, "usage: kiwi spec start N [--ttl 30m]")?;
    let ttl = match arg(c, "ttl") {
        Some(t) => parse_duration(t)
            .ok_or_else(|| fail(format!("bad duration \"{t}\" (try 30m, 2h, 1.5h, 7d, 90s)")))?,
        None => PLAN_TTL_SEC,
    };
    let (seat, state) = fresh_view(shared, c).await?;
    let spec = state.specs.get(&ask).ok_or_else(|| {
        fail(format!(
            "#{ask} has no spec: kiwi spec write {ask} --file spec.md writes one"
        ))
    })?;
    let stage = spec_stage(&state.tasks, spec);
    let word = format!("{stage:?}").to_lowercase();
    match stage {
        SpecStage::Queued => {}
        SpecStage::Draft => {
            return Err(fail(format!(
                "#{ask}'s spec isn't approved yet: comment on it, or wait for a person to approve it"
            )));
        }
        _ => {
            return Err(fail(format!(
                "#{ask}'s spec is {word}, so there's nothing to start: kiwi spec show {ask}"
            )));
        }
    }
    let mut s = seat.lock().await;
    let me = s.me().to_string();
    let lease = s
        .lease(
            &shared.store,
            &spec_lease(ask),
            ttl,
            Some(&format!("planning #{ask}")),
            None,
        )
        .await
        .map_err(|e| fail(e.text()))?;
    let holder = lease.holder.clone().unwrap_or_default();
    if holder != me {
        return Err(fail(format!(
            "{holder} is already planning #{ask}: take one of its tasks once they're up (kiwi spec show {ask})"
        )));
    }
    s.look_again();
    let fresh = s
        .state(&shared.store, now_ms())
        .await
        .map_err(|e| fail(e.text()))?
        .state;
    let spec = fresh
        .specs
        .get(&ask)
        .ok_or_else(|| fail(format!("#{ask} has no spec")))?;
    done(
        planning_text(
            &fresh,
            spec,
            "kiwi",
            fresh.lead.as_deref() == Some(me.as_str()),
        ),
        Value::Null,
    )
}
