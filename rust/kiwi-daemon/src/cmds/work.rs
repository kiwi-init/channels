//! The `work` group of commands: see the table in `cmds/mod.rs`. Owned by the work porting thread.
//! Memory is ported here (packages/core/src/memory.ts, src/cli/commands/memory.ts); task commands
//! follow in later changes.

use super::{Out, arg, done, fail, fail_exit, pos};
use crate::session::lease::tagged;
use crate::session::send::{Post, SendError};
use crate::session::state::{Session, View};
use crate::session::tasks::{TaskAddOpts, TaskChange, branch_areas};
use crate::store::now_ms;
use crate::{Failure, SeatSession, Shared};
use kiwi_core::brief::peoples_facts;
use kiwi_core::checks::well_formed_run_id;
use kiwi_core::duration::parse_duration;
use kiwi_core::format::{looks_like_line, task_state_word};
use kiwi_core::membership::inline_text;
use kiwi_core::memory::{
    MEMORY_MAX, MemoryNote, is_topic, memory_index, memory_note, memory_of, near_topics, topic_of,
};
use kiwi_core::needs::{clean_needs_text, fits};
use kiwi_core::outcomes::{outcomes_line, outcomes_of, scores_of, scores_text};
use kiwi_core::request::{request_lines, task_words};
use kiwi_core::routing::{pick_for, task_areas, task_candidates};
use kiwi_core::routing_text::{format_candidates, reason_text};
use kiwi_core::schedules::{
    RAN_FACT, SCHEDULE_FACT, Schedule, edited_schedule, is_schedule_name, next_run, read_when,
    schedule_name_of, schedule_text, schedules_of, when_text,
};
use kiwi_core::state::asks::{Anchors, AskLookup, ask_refusal, may_name_goal};
use kiwi_core::state::compact::{unnamed_asks, unnamed_tasks};
use kiwi_core::state::people::is_person;
use kiwi_core::state::people::owner_of;
use kiwi_core::state::reset::no_reviewer;
use kiwi_core::state::specs::task_spec_refusal;
use kiwi_core::state::tasks::{open_round, parse_task_id, similar_open_tasks, task_id};
use kiwi_core::state::types::Fact;
use kiwi_core::state::types::{
    ChannelState, Compact, Member, StepDetector, StepRunSpec, StepSpec, StepWaitSpec, Task,
};
use kiwi_core::steps::{
    STEP_WORDS_MAX, STEPS_MAX, StepEdit, parse_span, steps_of_then, well_formed_step_id,
    well_formed_step_spec,
};
use kiwi_core::task_list::format_tasks;
use kiwi_core::task_show::{issue_link_text, step_lines};
use kiwi_core::wire::REVIEW_CHECK;
use kiwi_core::wire::TaskState;
use kiwi_ipc::CmdParams;
use kiwi_proto::event::is_landing;
use serde_json::{Value, json};
use std::sync::Arc;

const USAGE: &str =
    "usage: kiwi memory [TOPIC [TEXT | --file note.md | --append \"…\" | --clear] [--ttl 7d]]";
const NO_MEMORY: &str = "no project memory yet: save the first note with kiwi memory TOPIC --file note.md (or kiwi memory TOPIC \"…\")";

const EDIT_THEN_GONE: &str = "task edit no longer takes --then: a task lands by its steps, and the lead or a person changes them with kiwi task steps T7 (add, remove, move, by, skip)";
const ANCHORS: &str = "--ask N (the person's message #N it answers), --from T… (the task it comes from) or --issue N (a GitHub issue)";
const STEPS_USAGE: &str = "--then takes merge, release:tag, release:npm:PKG@RANGE, run or none, or the words of a step: repeat it for a list, each with its own --by NAME, --wait \"24h why\", --run ID --expect 2h or --answered N (the number of a question)";
const GOAL_USAGE: &str = "usage: kiwi goal N \"the goal in plain words\" (the person's message #N its tasks are filed under) · kiwi goal N --clear";
const STEPS_EDIT_USAGE: &str = "usage: kiwi task steps T7                                  its steps, with their ids\n       kiwi task steps T7 add \"words\" [--by NAME] [--wait \"24h why\"] [--run ID --expect 2h] [--answered N] [--before ID]\n       kiwi task steps T7 remove ID\n       kiwi task steps T7 move ID [--before ID]            to the end when --before is left out\n       kiwi task steps T7 by ID NAME|none                  who moves it (none: the task's lander)\n       kiwi task steps T7 skip ID \"why\"\n       kiwi task steps T7 wait ID 24h \"why\"\n       kiwi task steps T7 hold ID \"until X\"                 nothing delivers it until the hold is lifted\n       kiwi task steps T7 unhold ID                        lift the hold (the lead on duty or a person)\n       kiwi task steps T7 run ID RUN [--expect 2h]         the run it waits on\na person or the lead changes steps; a step's own mover may set its wait or its run";

pub async fn cmd(shared: &Arc<Shared>, c: &CmdParams) -> Option<Out> {
    let path: Vec<&str> = c.path.iter().map(String::as_str).collect();
    Some(match path.as_slice() {
        ["memory"] => memory(shared, c).await,
        ["memory", "set"] => memory_set(shared, c).await,
        ["memory", "clear"] => memory_clear(shared, c).await,
        ["note"] => note(shared, c).await,
        ["compact"] | ["memory", "compact"] => compact(shared, c).await,
        ["task"] | ["task", "list"] => task_list(shared, c).await,
        ["task", "outcomes"] => task_outcomes(shared, c).await,
        ["task", "show"] => task_show(shared, c).await,
        ["task", "add"] => task_add(shared, c).await,
        ["task", "who"] => task_who(shared, c).await,
        ["task", "edit"] => task_edit(shared, c).await,
        ["task", "goal"] => task_goal(shared, c).await,
        ["task", "steps"] => task_steps(shared, c).await,
        [
            "task",
            sub @ ("start" | "claim" | "done" | "note" | "cancel" | "drop" | "close" | "first"
            | "block" | "match" | "after"),
        ] => task_move(shared, c, sub).await,
        ["task", "delete"] => task_delete(shared, c).await,
        ["task", "assign" | "handoff"] => task_assign(shared, c).await,
        _ => return None,
    })
}

/// The seat this command runs as, and its open session.
async fn seat(shared: &Arc<Shared>, c: &CmdParams) -> Result<SeatSession, Failure> {
    let (alias, agent) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    shared
        .session(&alias, &agent)
        .ok_or_else(|| fail(format!("{agent} isn't in {alias}")))
}

/// The seat's folded view of the channel, read fresh.
async fn view_of(shared: &Arc<Shared>, seat: &SeatSession) -> Result<View, Failure> {
    let mut s = seat.lock().await;
    s.look_again();
    let view = s.state(&shared.store, now_ms()).await;
    Ok(s.for_caller(view.map_err(|e| fail(e.text()))?).await)
}

/// A boolean option that was given.
fn flag(c: &CmdParams, k: &str) -> bool {
    c.args.get(k).is_some_and(|v| v.as_bool() == Some(true))
}

fn notes_json(notes: &[MemoryNote]) -> Value {
    Value::Array(
        notes
            .iter()
            .map(|n| json!({ "topic": n.topic, "text": n.text, "by": n.by, "ts": n.ts }))
            .collect(),
    )
}

/// `kiwi memory`: the list, a read, or (with text) a save, like the TypeScript command.
async fn memory(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    if flag(c, "clear") {
        return memory_clear(shared, c).await;
    }
    if pos(c, 0).is_none() {
        if c.args.get("append").is_some() || flag(c, "ttl") || arg(c, "ttl").is_some() {
            return Err(fail(USAGE));
        }
        let seat = seat(shared, c).await?;
        let view = view_of(shared, &seat).await?;
        let notes = memory_of(&view.state.facts);
        if notes.is_empty() {
            return done(NO_MEMORY, json!({ "notes": [] }));
        }
        return done(
            memory_index(&notes, "kiwi").join("\n"),
            json!({ "notes": notes_json(&notes) }),
        );
    }
    memory_set(shared, c).await
}

/// `memory set TOPIC [VALUE]`: save a note (or `--append`, or read it when there is no text).
async fn memory_set(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let Some(raw) = pos(c, 0) else {
        return Err(fail(USAGE));
    };
    let topic = topic_of(raw);
    if !is_topic(&topic) {
        return Err(fail(format!(
            "\"{raw}\" can't be a topic: use letters, numbers and dashes, like release-flow; {USAGE}"
        )));
    }
    let setting = setting_named(raw, &topic);
    let seat = seat(shared, c).await?;

    if let Some(append) = c.args.get("append").and_then(Value::as_str) {
        let line = append.trim();
        if line.is_empty() {
            return Err(fail(format!("--append takes the text to add; {USAGE}")));
        }
        if let Some(setting) = setting {
            return Err(not_a_note(setting));
        }
        return append_to(shared, &seat, &topic, line, c).await;
    }
    let view = view_of(shared, &seat).await?;
    let had = memory_note(&view.state.facts, &topic);

    // The text: --file, else the words after the topic, else stdin (a note keeps its lines).
    let words: Vec<&str> = (1..).map_while(|i| pos(c, i)).collect();
    let file = arg(c, "file");
    if file.is_some() && !words.is_empty() {
        return Err(fail(format!(
            "give the note's text as words or as --file, not both; {USAGE}"
        )));
    }
    let text = match file {
        Some(file) => std::fs::read_to_string(c.cwd.join(file))
            .map_err(|e| fail(format!("can't read {file}: {e}")))?,
        None if !words.is_empty() => words.join(" "),
        None => arg(c, "value")
            .or_else(|| arg(c, "stdin"))
            .unwrap_or("")
            .to_string(),
    };
    let value = text.trim();
    if let Some(setting) = setting
        && (!value.is_empty() || had.is_none())
    {
        return Err(not_a_note(setting));
    }
    if !value.is_empty() {
        return save(shared, &seat, &topic, value, "saved", had, c).await;
    }
    if let Some(file) = file {
        return Err(fail(format!(
            "{file} is empty: nothing to save in \"{topic}\""
        )));
    }
    if arg(c, "ttl").is_some() {
        return Err(fail(
            "usage: kiwi memory TOPIC TEXT --ttl 7d (a note to keep for that long)",
        ));
    }
    read_note(&view, &topic)
}

/// `memory clear TOPIC`: forget a note.
/// `note KEY [VALUE]` (facts.ts `note`): a setting (flow, role.*, route.*) is kept under its key
/// as it is; any other key is a memory note.
async fn note(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let clear = c.args.get("clear").and_then(Value::as_bool) == Some(true);
    let Some(key) = pos(c, 0) else {
        if clear || arg(c, "ttl").is_some() {
            return Err(fail(
                "usage: kiwi note KEY --clear, or kiwi note KEY VALUE --ttl 7d",
            ));
        }
        return note_all(shared, c).await;
    };
    if !kiwi_core::memory::is_setting_key(key) {
        return if clear {
            memory_clear(shared, c).await
        } else {
            memory_set(shared, c).await
        };
    }
    let seat = seat(shared, c).await?;
    if clear {
        let view = view_of(shared, &seat).await?;
        if !view.state.facts.contains_key(key) {
            return Err(fail_exit(format!("no setting \"{key}\" to clear"), 2));
        }
        let mut s = seat.lock().await;
        let seq = s.del_fact(&shared.store, key).await;
        let seq = seq.map_err(|e| fail(e.text()))?;
        let cleared = s.confirm(&shared.store, seq).await;
        cleared.map_err(|e| fail(e.text()))?;
        return done(format!("cleared {key}"), Value::Null);
    }
    let value = pos(c, 1).unwrap_or("").to_owned();
    if !value.trim().is_empty() {
        let ttl = ttl_of(c)?;
        let mut s = seat.lock().await;
        let seq = s.set_fact(&shared.store, key, &value, ttl).await;
        let seq = seq.map_err(|e| fail(e.text()))?;
        let saved = s.confirm(&shared.store, seq).await;
        saved.map_err(|e| fail(e.text()))?;
        let shown = match arg(c, "ttl") {
            Some(t) => format!("{key} = {value} (for {t})"),
            None => format!("{key} = {value}"),
        };
        return done(shown, Value::Null);
    }
    if arg(c, "ttl").is_some() {
        return Err(fail(
            "usage: kiwi note KEY VALUE --ttl 7d (a value to keep for that long)",
        ));
    }
    let view = view_of(shared, &seat).await?;
    match view.state.facts.get(key) {
        Some(f) => done(f.value.clone(), Value::Null),
        None => Err(fail_exit(format!("no setting \"{key}\""), 2)),
    }
}

/// facts.ts `all`: the memory notes, then the settings kept under a key.
async fn note_all(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    use kiwi_core::format::{ago, clean_body, left};
    use kiwi_core::membership::inline_text;
    let seat = seat(shared, c).await?;
    let view = view_of(shared, &seat).await?;
    let now = crate::store::now_ms();
    let mut settings: Vec<_> = view
        .state
        .facts
        .values()
        .filter(|f| kiwi_core::memory::is_setting_key(&f.key))
        .cloned()
        .collect();
    settings.sort_by(|a, b| a.key.cmp(&b.key));
    let mut out = vec![];
    if !memory_of(&view.state.facts).is_empty() || settings.is_empty() {
        let listed = Box::pin(memory(shared, c)).await?;
        out.push(listed["text"].as_str().unwrap_or_default().to_string());
    }
    if !settings.is_empty() {
        let mut lines = vec!["settings:".to_string()];
        for f in &settings {
            let remain = f
                .expires
                .map(|e| format!(", {}", left(e, now)))
                .unwrap_or_default();
            let body = clean_body(&f.value);
            let mut ls = body.split('\n');
            let head = format!(
                "{} = {}  ({}, {}{remain})",
                inline_text(&f.key, 200),
                ls.next().unwrap_or(""),
                inline_text(&f.by, 40),
                ago(f.ts, now)
            );
            lines.push(format!("  {head}"));
            for l in ls {
                lines.push(format!("    │ {l}"));
            }
        }
        out.push(lines.join("\n"));
    }
    done(out.join("\n"), Value::Null)
}

async fn memory_clear(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let Some(raw) = pos(c, 0) else {
        return Err(fail(USAGE));
    };
    let topic = topic_of(raw);
    if !is_topic(&topic) {
        return Err(fail(format!(
            "\"{raw}\" can't be a topic: use letters, numbers and dashes, like release-flow; {USAGE}"
        )));
    }
    let seat = seat(shared, c).await?;
    let mut s = seat.lock().await;
    let key = change_note(shared, &mut s, &topic, "", |had| match had {
        Some(had) => Ok((
            json!({ "op": "fact.del", "key": had.key }),
            format!("unset {}", had.key),
            had.key,
        )),
        None => Err(match setting_named(raw, &topic) {
            Some(setting) => not_a_note(setting),
            None => fail_exit(format!("no memory note \"{topic}\" to forget"), 2),
        }),
    })
    .await?;
    done(
        format!("forgot memory note \"{topic}\""),
        json!({ "topic": topic, "key": key }),
    )
}

const NOTE_RACES: usize = 20;

async fn change_note<T>(
    shared: &Arc<Shared>,
    s: &mut Session,
    topic: &str,
    if_unsure: &str,
    change: impl Fn(Option<MemoryNote>) -> Result<(Value, String, T), Failure>,
) -> Result<T, Failure> {
    for _ in 0..=NOTE_RACES {
        s.look_again();
        let view = s.state(&shared.store, now_ms()).await;
        let state = view.map_err(|e| fail(e.text()))?.state;
        let (ev, body, told) = change(memory_note(&state.facts, topic))?;
        let post = Post {
            after: Some((state.head, now_ms())),
            ..Post::default()
        };
        match s.event(&shared.store, ev, &body, &[], None, &post).await {
            Ok(seq) => {
                let confirmed = s.confirm(&shared.store, seq).await;
                return confirmed.map(|_| told).map_err(|e| match &e {
                    SendError::Refused(_) => fail(format!("{}{if_unsure}", e.text())),
                    SendError::Rejected(why) => fail(why),
                });
            }
            Err(e) if tagged(&e, "MovedOn") => {}
            Err(SendError::Refused(r)) if r.stops_everybody() => {
                return Err(fail(format!("{}{if_unsure}", r.text())));
            }
            Err(e) => return Err(fail(e.text())),
        }
    }
    Err(fail(format!(
        "the channel kept moving, so memory note \"{topic}\" is as it was: try again"
    )))
}

fn setting_named<'a>(raw: &'a str, topic: &'a str) -> Option<&'a str> {
    [raw, topic]
        .into_iter()
        .find(|k| kiwi_core::memory::is_setting_key(k))
}

fn not_a_note(setting: &str) -> Failure {
    fail(format!(
        "\"{setting}\" is a setting, not a memory note: kiwi note {setting} reads and sets it"
    ))
}

async fn append_to(
    shared: &Arc<Shared>,
    seat: &SeatSession,
    topic: &str,
    line: &str,
    c: &CmdParams,
) -> Out {
    let ttl = ttl_of(c)?;
    let key = format!("memory.{topic}");
    let mut s = seat.lock().await;
    let if_unsure = format!(
        "; the text may be in the note already: read kiwi memory {topic} before you add it again"
    );
    let (chars, had) = change_note(shared, &mut s, topic, &if_unsure, |had| {
        let value = match &had {
            Some(h) => format!("{}\n{line}", h.text.trim_end_matches('\n')),
            None => line.to_string(),
        };
        let chars = length_of(topic, &value)?;
        let mut ev = json!({ "op": "fact.set", "key": key, "value": value });
        if let Some(ttl) = ttl {
            ev["ttl"] = json!(ttl);
        }
        Ok((ev, format!("{key} = {value}"), (chars, had)))
    })
    .await?;
    let verb = if had.is_some() { "added to" } else { "saved" };
    if let Some(old) = had.filter(|h| h.key != key) {
        let unsure = |e: SendError| fail(format!("{}{if_unsure}", e.text()));
        let seq = s.del_fact(&shared.store, &old.key).await.map_err(unsure)?;
        s.confirm(&shared.store, seq).await.map_err(unsure)?;
    }
    said_saved(verb, topic, chars, ttl, c)
}

fn length_of(topic: &str, value: &str) -> Result<usize, Failure> {
    let chars = value.encode_utf16().count();
    match chars > MEMORY_MAX {
        true => Err(fail(format!(
            "\"{topic}\" would be {chars} characters, over the {MEMORY_MAX} a note holds: split it into narrower topics"
        ))),
        false => Ok(chars),
    }
}

fn ttl_of(c: &CmdParams) -> Result<Option<i64>, Failure> {
    let Some(raw) = arg(c, "ttl") else {
        return Ok(None);
    };
    match parse_duration(raw).map_err(fail)? {
        secs if secs <= 0 => Err(fail(format!(
            "--ttl {raw} would forget it at once: say how long to keep it (try 30m, 2h, 7d), or leave --ttl out to keep it"
        ))),
        secs => Ok(Some(secs)),
    }
}

fn said_saved(verb: &str, topic: &str, chars: usize, ttl: Option<i64>, c: &CmdParams) -> Out {
    let for_part = arg(c, "ttl").map(|t| format!(", for {t}"));
    let for_part = for_part.unwrap_or_default();
    done(
        format!("{verb} memory note \"{topic}\" ({chars} characters{for_part})"),
        json!({ "topic": topic, "key": format!("memory.{topic}"), "characters": chars, "ttl": ttl }),
    )
}

/// Print one note, or fail with the topics that are close to the one asked for.
fn read_note(view: &View, topic: &str) -> Out {
    let notes = memory_of(&view.state.facts);
    if let Some(n) = notes.iter().find(|n| n.topic == topic) {
        return done(
            n.text.clone(),
            json!({ "topic": n.topic, "text": n.text, "by": n.by, "ts": n.ts }),
        );
    }
    let topics: Vec<String> = notes.iter().map(|n| n.topic.clone()).collect();
    let near = near_topics(topic, &topics, 3);
    let hint = if near.is_empty() {
        String::new()
    } else {
        format!("; did you mean {}?", near.join(", "))
    };
    Err(fail_exit(
        format!("no memory note \"{topic}\" yet{hint}: kiwi memory lists them"),
        2,
    ))
}

/// Write `memory.TOPIC`, dropping the note's old key when it was saved under one.
async fn save(
    shared: &Arc<Shared>,
    seat: &SeatSession,
    topic: &str,
    value: &str,
    verb: &str,
    had: Option<MemoryNote>,
    c: &CmdParams,
) -> Out {
    let chars = length_of(topic, value)?;
    let ttl = ttl_of(c)?;
    let key = format!("memory.{topic}");
    let mut s = seat.lock().await;
    let mut seq = s
        .set_fact(&shared.store, &key, value, ttl)
        .await
        .map_err(|e| fail(e.text()))?;
    if let Some(old) = had.filter(|h| h.key != key) {
        seq = s
            .del_fact(&shared.store, &old.key)
            .await
            .map_err(|e| fail(e.text()))?;
    }
    s.confirm(&shared.store, seq)
        .await
        .map_err(|e| fail(e.text()))?;
    said_saved(verb, topic, chars, ttl, c)
}
/// wire.rs MAX_SUMMARY: the longest summary a compaction proposal may carry, in characters.
const MAX_SUMMARY: usize = 8000;

/// The text `kiwi compact` shows when no summary is given: the folded compaction, the pending
/// proposal, or how to propose one. Like TypeScript's compact command, with a blank line
/// between the two parts.
pub fn compact_status(compact: Option<&Compact>, proposal: Option<&Compact>) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(c) = compact {
        parts.push(format!(
            "compacted through #{} by {}:\n{}",
            c.through, c.by, c.summary
        ));
    }
    if let Some(p) = proposal {
        let lead = if compact.is_some() { "\n" } else { "" };
        parts.push(format!(
            "{lead}proposed by {}, through #{}, waiting on the owner:\n{}",
            p.by, p.through, p.summary
        ));
    }
    if parts.is_empty() {
        return "not compacted: kiwi compact --file summary.md proposes a summary for the owner to approve".into();
    }
    parts.join("\n")
}

/// Why a summary is refused, or `None` when it may be proposed: it must be filled, within
/// MAX_SUMMARY characters, and name every open task (`T7`) and open question (`#123`).
pub fn summary_refusal(
    summary: &str,
    unnamed_tasks: &[i64],
    unnamed_asks: &[i64],
) -> Option<String> {
    if summary.trim().is_empty() {
        return Some("write the summary: what happened, what's decided, and every open task (T7) and open question (#123) by its id".into());
    }
    if summary.trim().encode_utf16().count() > MAX_SUMMARY {
        return Some(format!("a summary is at most {MAX_SUMMARY} characters"));
    }
    if unnamed_tasks.is_empty() && unnamed_asks.is_empty() {
        return None;
    }
    let left: Vec<String> = unnamed_tasks
        .iter()
        .map(|id| format!("T{id}"))
        .chain(unnamed_asks.iter().map(|seq| format!("#{seq}")))
        .collect();
    Some(format!(
        "the summary must name everything still open; it leaves out {}",
        left.join(", ")
    ))
}

/// `kiwi compact [--file summary.md | SUMMARY]`: show the compaction, or propose one for the
/// owner to approve (the owner's approval is an event of its own).
async fn compact(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    if arg(c, "file").is_some() && pos(c, 0).is_some() {
        return Err(fail(
            "give the summary as words or as --file, not both: usage: kiwi compact [--file summary.md | \"summary\"]",
        ));
    }
    let text = match arg(c, "file") {
        Some(f) => {
            let path = c.cwd.join(f);
            std::fs::read_to_string(&path).map_err(|_| fail(format!("no file {f}")))?
        }
        None => c
            .args
            .get("_")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .unwrap_or_default(),
    };
    let seat = seat(shared, c).await?;
    if text.trim().is_empty() {
        let view = view_of(shared, &seat).await?;
        let st = &view.state;
        let data = json!({
            "compact": st.compact.as_ref().map(compact_json),
            "compactProposal": st.compact_proposal.as_ref().map(compact_json),
        });
        return done(
            compact_status(st.compact.as_ref(), st.compact_proposal.as_ref()),
            data,
        );
    }
    let summary = text.trim();
    let mut s = seat.lock().await;
    s.look_again();
    let view = s
        .state(&shared.store, now_ms())
        .await
        .map_err(|e| fail(e.text()))?;
    let tasks = unnamed_tasks(summary, view.state.tasks.values(), None);
    let asks = unnamed_asks(summary, view.state.open_asks.iter().map(|m| m.seq));
    if let Some(why) = summary_refusal(summary, &tasks, &asks) {
        return Err(fail(why));
    }
    let through = view.state.head;
    let to: Vec<String> = owner_of(&view.state.members).into_iter().collect();
    let ev = json!({ "op": "compact.propose", "summary": summary, "through": through });
    let body = format!("proposed compacting the history through #{through}");
    let seq = s
        .event(&shared.store, ev, &body, &to, None, &Post::default())
        .await
        .map_err(|e| fail(e.text()))?;
    s.confirm(&shared.store, seq)
        .await
        .map_err(|e| fail(e.text()))?;
    done(
        format!(
            "proposed #{seq}: folds the history through #{through} once the owner approves it ({})",
            inline_text(&text, 80)
        ),
        json!({ "seq": seq, "through": through }),
    )
}

fn compact_json(c: &Compact) -> Value {
    json!({ "summary": c.summary, "through": c.through, "by": c.by, "at": c.at, "seq": c.seq })
}

async fn task_list(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    if flag(c, "global") {
        let cfg = crate::hooks::config::load(&shared.home).map_err(fail)?;
        let mut aliases: Vec<String> = cfg
            .get("channels")
            .and_then(Value::as_object)
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default();
        aliases.sort();
        if aliases.is_empty() {
            return Err(fail("no channels yet (see: kiwi join)"));
        }
        let named = arg(c, "as")
            .or_else(|| c.env.get("CHANNELS_AS").and_then(Value::as_str))
            .or_else(|| c.env.get("KIWI_AS").and_then(Value::as_str))
            .filter(|s| !s.is_empty());
        let mut seated: Vec<(String, String)> = Vec::new();
        for alias in &aliases {
            let me = named.map(str::to_string).or_else(|| {
                let mut dir = Some(c.cwd.as_path());
                while let Some(d) = dir {
                    let here: Vec<String> =
                        crate::hooks::config::seats_at(&cfg, &d.to_string_lossy())
                            .iter()
                            .filter(|b| {
                                b.get("alias").and_then(Value::as_str) == Some(alias.as_str())
                            })
                            .filter_map(|b| b.get("as").and_then(Value::as_str).map(str::to_string))
                            .collect();
                    if here.len() == 1 {
                        return Some(here[0].clone());
                    }
                    if !here.is_empty() {
                        return None;
                    }
                    dir = d.parent();
                }
                None
            });
            if let Some(m) = me {
                seated.push((alias.clone(), m));
            }
        }
        if seated.is_empty() {
            return Err(fail(
                "--global needs to know who you are: pass --as NAME, or run it from your bound folder",
            ));
        }
        let mut out: Vec<String> = Vec::new();
        for (alias, me) in seated {
            let Some(seat) = shared.session(&alias, &me) else {
                continue;
            };
            let room = seat.lock().await.access.room.clone();
            let view = view_of(shared, &seat).await?;
            let owner = if flag(c, "mine") {
                Some(me.as_str())
            } else {
                arg(c, "owner")
            };
            let check = format!("{REVIEW_CHECK}/{room}");
            let lines = format_tasks(
                &view.state,
                &check,
                flag(c, "all"),
                owner,
                now_ms(),
                Some(&me),
            );
            seat.lock()
                .await
                .read_board(&shared.store, &view.state, &lines)
                .await;
            if lines == "no tasks" {
                out.push(format!("## {alias} — no tasks"));
            } else {
                out.push(format!("## {alias}"));
                out.push(
                    lines
                        .split('\n')
                        .map(|l| format!("  {l}"))
                        .collect::<Vec<_>>()
                        .join("\n"),
                );
            }
        }
        return done(out.join("\n"), Value::Null);
    }
    let seat = seat(shared, c).await?;
    let me = seat.lock().await.me().to_string();
    let room = seat.lock().await.access.room.clone();
    let view = view_of(shared, &seat).await?;
    let owner = if flag(c, "mine") {
        Some(me.as_str())
    } else {
        arg(c, "owner")
    };
    let check = format!("{REVIEW_CHECK}/{room}");
    let text = format_tasks(
        &view.state,
        &check,
        flag(c, "all"),
        owner,
        now_ms(),
        Some(&me),
    );
    seat.lock()
        .await
        .read_board(&shared.store, &view.state, &text)
        .await;
    done(text, Value::Null)
}

async fn task_outcomes(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let seat = seat(shared, c).await?;
    let view = view_of(shared, &seat).await?;
    let outcomes = outcomes_of(&view.state, &view.messages);
    let scores = scores_of(&outcomes);
    done(
        scores_text(&scores),
        json!({ "outcomes": outcomes, "scores": scores }),
    )
}

fn read_text_file(cwd: &std::path::Path, file: &str) -> Result<String, Failure> {
    let path = cwd.join(file);
    std::fs::read_to_string(&path)
        .map(|s| s.strip_suffix('\n').unwrap_or(&s).to_string())
        .map_err(|e| fail(format!("can't read {file}: {e}")))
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

#[derive(Default)]
struct StepGroup {
    words: String,
    by: Option<String>,
    wait: Option<String>,
    run: Option<String>,
    expect: Option<String>,
    answered: Option<String>,
}

enum LandedOpt {
    Default,
    None,
    Steps(Vec<StepSpec>),
}

fn parse_wait_arg(raw: &str) -> Option<(i64, String)> {
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    let mut i = 0;
    while i < bytes.len() && i < 4 && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i == 0 || i >= bytes.len() || !matches!(bytes[i], b'm' | b'h' | b'd') {
        return None;
    }
    let span_str = &trimmed[..=i];
    let rest = &trimmed[i + 1..];
    let mut sep_end = 0;
    for (idx, ch) in rest.char_indices() {
        if ch.is_whitespace() || ch == ':' || ch == ',' {
            sep_end = idx + ch.len_utf8();
        } else {
            break;
        }
    }
    if sep_end == 0 {
        return None;
    }
    let reason = rest[sep_end..].trim();
    if reason.is_empty() {
        return None;
    }
    let ms = parse_span(span_str)?;
    Some((ms, reason.to_string()))
}

fn parse_ask_ref(raw: &str) -> Option<i64> {
    let s = raw.strip_prefix('#').unwrap_or(raw);
    if s.is_empty() || s.len() > 15 {
        return None;
    }
    let mut chars = s.bytes();
    if !matches!(chars.next(), Some(b'1'..=b'9')) || !chars.all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse().ok()
}

fn spec_of(g: &StepGroup) -> Result<Vec<StepSpec>, String> {
    let plain = g.by.is_none()
        && g.wait.is_none()
        && g.run.is_none()
        && g.expect.is_none()
        && g.answered.is_none();
    if g.words == "none" {
        return Err(
            "--then none stands alone: it means no steps, so approval finishes the task".into(),
        );
    }
    if plain && is_landing(&g.words) {
        return Ok(steps_of_then(&g.words));
    }
    if g.words.encode_utf16().count() > STEP_WORDS_MAX {
        return Err(format!(
            "a step's words are at most {STEP_WORDS_MAX} characters"
        ));
    }
    let waited = match g.wait.as_deref() {
        None => None,
        Some(w) => match parse_wait_arg(w) {
            Some(pair) => Some(pair),
            None => {
                return Err(
                    "--wait takes how long and why: --wait \"24h soak in hml\" (m, h or d)".into(),
                );
            }
        },
    };
    if g.run.is_some() && g.expect.is_none() {
        return Err("a step that waits on a run says how long it should take: --expect 2h".into());
    }
    let expected = match g.expect.as_deref() {
        None => None,
        Some(e) => match parse_span(e) {
            Some(ms) => Some(ms),
            None => return Err("--expect takes how long the run should take: 30m, 2h or 1d".into()),
        },
    };
    if g.expect.is_some() && g.by.is_none() {
        return Err("a step that waits on a run names who is behind it: --by NAME".into());
    }
    if let Some(r) = g.run.as_deref()
        && !well_formed_run_id(&json!(r))
    {
        return Err(format!(
            "\"{r}\" isn't a run id: letters, digits and . _ : / @ + -, at most 200"
        ));
    }
    let ask = match g.answered.as_deref() {
        None => None,
        Some(a) => match parse_ask_ref(a) {
            Some(n) => Some(n),
            None => {
                return Err(
                    "--answered takes a question's number: the step ends when it is answered with its first option"
                        .into(),
                );
            }
        },
    };
    if ask.is_some() && g.words == "merge" {
        return Err(
            "a merge step ends when its PR merges: put --answered on a step of its own".into(),
        );
    }
    let detector = if g.words == "merge" {
        Some(StepDetector::PrMerged)
    } else {
        ask.map(|a| StepDetector::Answered { ask: a })
    };
    let spec = StepSpec {
        words: g.words.clone(),
        by: g.by.clone(),
        detector,
        wait: waited.map(|(ms, reason)| StepWaitSpec {
            reason,
            ms,
            until: None,
        }),
        run: expected.map(|exp| StepRunSpec {
            id: g.run.clone(),
            expected: exp,
            due: None,
        }),
    };
    let val = serde_json::to_value(&spec).unwrap_or(Value::Null);
    if well_formed_step_spec(&val) {
        Ok(vec![spec])
    } else {
        Err(format!(
            "\"{}\" isn't a step: one line of words, a member's name for --by",
            g.words
        ))
    }
}

fn landing_from_options(c: &CmdParams) -> Result<LandedOpt, String> {
    let mut pairs: Vec<(String, String)> = Vec::new();
    if let Some(arr) = c.args.get("options-in-order").and_then(Value::as_array) {
        for item in arr {
            if let Some(pair) = item.as_array()
                && pair.len() == 2
                && let (Some(k), Some(v)) = (pair[0].as_str(), pair[1].as_str())
            {
                pairs.push((k.to_string(), v.to_string()));
            }
        }
    } else {
        for key in ["then", "by", "wait", "run", "expect", "answered"] {
            if let Some(arr) = c.args.get(key).and_then(Value::as_array) {
                for v in arr {
                    if let Some(s) = v.as_str() {
                        pairs.push((key.to_string(), s.to_string()));
                    }
                }
            }
        }
    }
    let mut groups: Vec<StepGroup> = Vec::new();
    for (name, value) in pairs {
        let said = value.trim().to_string();
        if name == "then" {
            if said.is_empty() {
                return Err(STEPS_USAGE.into());
            }
            groups.push(StepGroup {
                words: said,
                ..StepGroup::default()
            });
            continue;
        }
        if !matches!(name.as_str(), "by" | "wait" | "run" | "expect" | "answered") {
            continue;
        }
        let Some(last) = groups.last_mut() else {
            return Err(format!("--{name} goes after the --then it belongs to"));
        };
        let slot = match name.as_str() {
            "by" => &mut last.by,
            "wait" => &mut last.wait,
            "run" => &mut last.run,
            "expect" => &mut last.expect,
            _ => &mut last.answered,
        };
        if slot.is_some() {
            return Err(format!("--{name} is given once per --then"));
        }
        *slot = Some(said);
    }
    if groups.is_empty() {
        return Ok(LandedOpt::Default);
    }
    if groups.len() == 1
        && groups[0].words == "none"
        && groups[0].by.is_none()
        && groups[0].wait.is_none()
        && groups[0].run.is_none()
        && groups[0].expect.is_none()
        && groups[0].answered.is_none()
    {
        return Ok(LandedOpt::None);
    }
    let mut steps = Vec::new();
    for g in &groups {
        steps.extend(spec_of(g)?);
    }
    if steps.len() > STEPS_MAX {
        return Err(format!("a task lands by at most {STEPS_MAX} steps"));
    }
    Ok(LandedOpt::Steps(steps))
}

fn opt_str<'a>(c: &'a CmdParams, k: &str) -> Option<&'a str> {
    c.args.get(k).and_then(Value::as_str)
}

fn pos_words(c: &CmdParams, skip: usize) -> String {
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

fn parse_positive_seq(raw: &str) -> Option<i64> {
    let s = raw.trim().strip_prefix('#').unwrap_or(raw.trim());
    s.parse::<i64>().ok().filter(|n| *n > 0)
}

async fn task_add(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let seat = seat(shared, c).await?;
    let me = seat.lock().await.me().to_string();
    let raw_ask = opt_str(c, "ask").or_else(|| opt_str(c, "re"));
    let re = match raw_ask {
        None => None,
        Some(r) => Some(
            parse_positive_seq(r).ok_or_else(|| fail("--ask takes a message number: --ask 18"))?,
        ),
    };
    let from = match opt_str(c, "from") {
        None => None,
        Some(r) => Some(parse_task_id(r).ok_or_else(|| fail("--from takes a task: --from T72"))?),
    };
    let issue_opt = opt_str(c, "issue");
    let now = view_of(shared, &seat).await?.state;
    let older = seat.lock().await.saved_places();
    let look = AskLookup::over(&now, &older);
    if let Some(unfiled) = ask_refusal(
        &now,
        &look,
        &me,
        Anchors {
            re,
            from,
            issue: issue_opt.is_some(),
        },
        ANCHORS,
    ) {
        return Err(fail(unfiled));
    }
    if let Some(unspecced) = task_spec_refusal(&now, &look, re, from) {
        return Err(fail(unspecced));
    }
    let start = flag(c, "start");
    let owner_opt = opt_str(c, "owner");
    if start && owner_opt.is_some_and(|o| o.trim() != me) {
        return Err(fail("--start takes the task yourself: leave out --owner"));
    }
    let body_opt = opt_str(c, "body");
    let file_opt = opt_str(c, "file");
    let detail_opt = opt_str(c, "detail");
    let given = usize::from(body_opt.is_some())
        + usize::from(file_opt.is_some())
        + usize::from(detail_opt.is_some());
    if given > 1 {
        return Err(fail(
            "give the task's body once: --body \"…\", --file spec.md or --detail \"…\"",
        ));
    }
    let body = if let Some(file) = file_opt {
        let text = read_text_file(&c.cwd, file)?;
        if text.trim().is_empty() {
            return Err(fail(format!("{file} is empty")));
        }
        Some(text.trim().to_string())
    } else {
        body_opt.or(detail_opt).map(str::to_string)
    };
    let landed = landing_from_options(c).map_err(fail)?;
    let (steps, no_steps) = match landed {
        LandedOpt::Default => (None, false),
        LandedOpt::None => (None, true),
        LandedOpt::Steps(s) => (Some(s), false),
    };
    let lander = opt_str(c, "lander")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let review = opt_str(c, "review").map(str::to_string);
    let owner = owner_opt.map(str::to_string);

    if let Some(issue_ref) = issue_opt {
        let words = pos_words(c, 0);
        let title_opt = (!words.is_empty()).then_some(words.as_str());
        let opts = TaskAddOpts {
            detail: body,
            owner,
            review,
            re,
            issue: None,
            from,
            steps,
            no_steps,
            lander,
            needs: Vec::new(),
        };
        let mut s = seat.lock().await;
        let made = s
            .task_from_issue(&shared.store, issue_ref, title_opt, opts)
            .await
            .map_err(|e| fail(e.text()))?;
        let how = if start {
            let st = s
                .task_claim(&shared.store, made.id)
                .await
                .map_err(|e| fail(e.text()))?;
            st.tasks
                .get(&made.id)
                .map(|t| format!(", {} @{me}", task_state_word(t)))
                .unwrap_or_default()
        } else {
            String::new()
        };
        s.look_again();
        let after = s
            .state(&shared.store, now_ms())
            .await
            .map_err(|e| fail(e.text()))?
            .state;
        return done(
            format!(
                "added {} from {}: {}{how}\n{}",
                task_id(made.id),
                made.issue,
                made.title,
                issue_link_text(&after)
            ),
            Value::Null,
        );
    }

    let words = pos_words(c, 0);
    let title = if file_opt.is_some() || (!words.is_empty() && words != "-") {
        words
    } else {
        arg(c, "stdin")
            .map(|s| s.strip_suffix('\n').unwrap_or(s).to_string())
            .unwrap_or_default()
    };
    if title.trim().is_empty() {
        return Err(fail(
            "usage: kiwi task add \"title\" --ask N|--from T…|--issue N [--body \"the spec\" | --file spec.md] [--owner NAME | --start] [--review NAME|any] [--then merge|release:tag|release:npm:PKG@RANGE|run|none|\"a step\" …] [--lander NAME] [--force]",
        ));
    }
    let stderr_warn = opt_str(c, "after").map(|_| {
        "kiwi: --after is gone (tasks don't wait on anything now); put it in the body (--body)\n"
            .to_string()
    });
    let needs = match opt_str(c, "needs") {
        None => Vec::new(),
        Some(n) => clean_needs_text(n),
    };
    let like: Vec<i64> = similar_open_tasks(&now, &title)
        .into_iter()
        .map(|t| t.id)
        .collect();
    if !like.is_empty() && !flag(c, "force") {
        return Err(fail(format!(
            "not added: \"{title}\" {}, still open. If it's a different task, run the same command again with --force",
            looks_like_line(&like)
        )));
    }
    let opts = TaskAddOpts {
        detail: body,
        owner,
        review,
        re,
        issue: None,
        from,
        steps,
        no_steps,
        lander,
        needs,
    };
    let mut s = seat.lock().await;
    let id = s
        .task_add(&shared.store, &title, opts)
        .await
        .map_err(|e| fail(e.text()))?;
    let how = if start {
        let st = s
            .task_claim(&shared.store, id)
            .await
            .map_err(|e| fail(e.text()))?;
        st.tasks
            .get(&id)
            .map(|t| format!(", {} @{me}", task_state_word(t)))
            .unwrap_or_default()
    } else {
        String::new()
    };
    let mut lines = vec![format!("added {}{how}", task_id(id))];
    if !like.is_empty() {
        lines.push(format!(
            "added anyway (--force): {}",
            looks_like_line(&like)
        ));
    }
    s.look_again();
    let added = s
        .state(&shared.store, now_ms())
        .await
        .map_err(|e| fail(e.text()))?
        .state;
    let filed = added.tasks.get(&id);
    if let Some(unreviewed) = filed.and_then(|t| no_reviewer_warning(&added.members, t)) {
        lines.push(unreviewed);
    }
    let ask = filed.and_then(|t| t.ask);
    if let Some(goal_str) = opt_str(c, "goal") {
        match ask {
            None => lines.push(format!(
                "no goal named: {} isn't filed under a person's message",
                task_id(id)
            )),
            Some(a) => {
                let head = s
                    .name_goal(&shared.store, a, Some(goal_str))
                    .await
                    .map_err(|e| fail(e.text()))?;
                let named = head.get("goal").and_then(Value::as_str).unwrap_or("");
                lines.push(format!("goal of #{a}: {named}"));
            }
        }
    } else if let Some(a) = ask
        && let Some(head) = added.ask_heads.get(&a)
        && head.goal.as_deref().is_none_or(str::is_empty)
        && may_name_goal(&added, &me, head)
    {
        lines.push(format!(
            "hint: #{a} has no goal yet. The task is added; to name a goal for the board: kiwi goal {a} \"0.27.7: …\""
        ));
    }
    let mut reply = json!({ "text": lines.join("\n"), "data": Value::Null });
    if let Some(w) = stderr_warn {
        reply["stderr"] = json!(w);
    }
    Ok(reply)
}

async fn task_who(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let raw = pos(c, 0).ok_or_else(|| fail("usage: kiwi task who T<id>"))?;
    let id =
        parse_task_id(raw).ok_or_else(|| fail(format!("\"{raw}\" isn't a task id (like T12)")))?;
    let seat = seat(shared, c).await?;
    let view = view_of(shared, &seat).await?;
    let t = view
        .state
        .tasks
        .get(&id)
        .ok_or_else(|| fail(format!("no task {}", task_id(id))))?;
    let candidates = task_candidates(&view.state, id);
    let scores = scores_of(&outcomes_of(&view.state, &view.messages));
    let learned = outcomes_line(&scores, &task_areas(&view.state, t));
    let mut parts = vec![format_candidates(t, &candidates, Some(&view.state))];
    if !learned.is_empty() {
        parts.push(learned);
    }
    done(parts.join("\n"), Value::Null)
}

async fn task_edit(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let raw = pos(c, 0).ok_or_else(|| fail("usage: kiwi task edit T<id>"))?;
    let id =
        parse_task_id(raw).ok_or_else(|| fail(format!("\"{raw}\" isn't a task id (like T12)")))?;
    let seat = seat(shared, c).await?;
    let now = view_of(shared, &seat).await?.state;
    let t = now
        .tasks
        .get(&id)
        .cloned()
        .ok_or_else(|| fail(format!("no task {}", task_id(id))))?;
    let body_opt = opt_str(c, "body");
    let file_opt = opt_str(c, "file");
    if body_opt.is_some() && file_opt.is_some() {
        return Err(fail(
            "give the new body once: --body \"…\" or --file spec.md",
        ));
    }
    let detail = if let Some(file) = file_opt {
        let text = read_text_file(&c.cwd, file)?;
        if text.trim().is_empty() {
            return Err(fail(format!("{file} is empty")));
        }
        Some(text.trim().to_string())
    } else {
        body_opt.map(|b| b.trim().to_string())
    };
    let title = opt_str(c, "title")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if c.args
        .get("then")
        .and_then(Value::as_array)
        .is_some_and(|a| !a.is_empty())
    {
        return Err(fail(EDIT_THEN_GONE));
    }
    let owner_opt = opt_str(c, "owner");
    let lander_opt = opt_str(c, "lander");
    let review_opt = opt_str(c, "review");
    let needs_opt = opt_str(c, "needs");
    let goal_opt = opt_str(c, "goal");

    let stays = review_opt.and_then(|_| open_round(&t));
    let stays_note = match stays {
        Some(r) => match r.at.as_deref().filter(|a| !a.is_empty()) {
            Some(a) => format!("round {} stays open at {a}", r.n),
            None => format!("round {} stays open at no commit", r.n),
        },
        None => String::new(),
    };
    let mut has_change = false;
    let mut change = TaskChange::default();
    if let Some(ref tt) = title {
        change.title = Some(tt.clone());
        has_change = true;
    }
    if let Some(ref d) = detail {
        change.detail = Some(d.clone());
        has_change = true;
    }
    if let Some(o) = owner_opt {
        let v = o.trim();
        change.owner = Some((!v.is_empty()).then(|| v.to_string()));
        has_change = true;
    }
    if let Some(l) = lander_opt {
        let v = l.trim();
        change.lander = Some((!v.is_empty()).then(|| v.to_string()));
        has_change = true;
    }
    if let Some(r) = review_opt {
        change.review = Some((!r.is_empty()).then(|| r.to_string()));
        if !stays_note.is_empty() {
            change.note = Some(stays_note.clone());
        }
        has_change = true;
    }
    if let Some(n) = needs_opt {
        change.needs = Some(clean_needs_text(n));
        has_change = true;
    }
    if !has_change && goal_opt.is_none() {
        return Err(fail(
            "usage: kiwi task edit T7 [--title \"…\"] [--body \"…\" | --file spec.md] [--owner NAME] [--lander NAME] [--review NAME|any] [--needs xcode,gpu] [--goal \"…\"]",
        ));
    }
    let mut s = seat.lock().await;
    let mut lines: Vec<String> = Vec::new();
    if has_change {
        let after_state = s
            .task_update(&shared.store, id, change, None)
            .await
            .map_err(|e| fail(e.text()))?;
        let after = after_state
            .tasks
            .get(&id)
            .ok_or_else(|| fail(format!("no task {}", task_id(id))))?;
        let mut what: Vec<String> = Vec::new();
        if title.is_some() {
            what.push("title".into());
        }
        if detail.is_some() {
            what.push("body".into());
        }
        if owner_opt.is_some() {
            what.push(format!(
                "owner ({})",
                after.owner.as_deref().unwrap_or("nobody")
            ));
        }
        if lander_opt.is_some() {
            what.push(format!(
                "lander ({})",
                after
                    .lander
                    .as_deref()
                    .or(after.owner.as_deref())
                    .unwrap_or("its owner")
            ));
        }
        if needs_opt.is_some() {
            let ns = after
                .needs
                .as_ref()
                .filter(|v| !v.is_empty())
                .map(|v| v.join(", "))
                .unwrap_or_else(|| "none".into());
            what.push(format!("needs ({ns})"));
        }
        if review_opt.is_some() {
            let who = match after.review.as_deref() {
                Some("*") => "anyone who hasn't worked on it",
                Some(r) if !r.is_empty() => r,
                _ => "nobody",
            };
            let suffix = if stays_note.is_empty() {
                String::new()
            } else {
                format!("; {stays_note}")
            };
            what.push(format!("reviewer ({who}{suffix})"));
        }
        lines.push(format!(
            "edited {}'s {}: {}",
            task_id(id),
            what.join(", "),
            inline_text(&after.title, 200)
        ));
    }
    if let Some(goal_str) = goal_opt {
        let Some(ask) = t.ask else {
            return Err(fail(format!(
                "{} isn't filed under a person's message, so it has no goal to name",
                task_id(id)
            )));
        };
        let head = s
            .name_goal(&shared.store, ask, Some(goal_str))
            .await
            .map_err(|e| fail(e.text()))?;
        let named = head.get("goal").and_then(Value::as_str).unwrap_or("");
        lines.push(format!("goal of #{ask}: {named}"));
    }
    done(lines.join("\n"), Value::Null)
}

async fn task_goal(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let raw = pos(c, 0).unwrap_or("");
    let ask = parse_positive_seq(raw).ok_or_else(|| fail(GOAL_USAGE))?;
    let clear = flag(c, "clear");
    let words = pos_words(c, 1);
    let name: Option<String> = if clear {
        None
    } else {
        let trimmed = words.trim();
        if trimmed.is_empty() {
            return Err(fail(GOAL_USAGE));
        }
        Some(trimmed.to_string())
    };
    let seat = seat(shared, c).await?;
    let mut s = seat.lock().await;
    s.look_again();
    let head = s
        .name_goal(&shared.store, ask, name.as_deref())
        .await
        .map_err(|e| fail(e.text()))?;
    let goal_text = head
        .get("goal")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let text = match goal_text {
        Some(g) => format!("#{ask}'s goal: {g}"),
        None => format!("#{ask} is headed by its own words again"),
    };
    done(text, Value::Null)
}

fn shown_steps(state: &ChannelState, id: i64) -> String {
    let t = state.tasks.get(&id);
    let lines = t
        .map(|task| step_lines(state, task, now_ms()))
        .unwrap_or_default();
    if lines.is_empty() {
        format!(
            "{} has no landing steps: it finishes on approval",
            task_id(id)
        )
    } else {
        let head = match t {
            Some(task) if task.state == TaskState::Landing => {
                format!("{} is landing", task_id(id))
            }
            Some(task) => format!("{} is {}", task_id(id), task.state.as_str()),
            None => format!("{} is gone", task_id(id)),
        };
        let mut all = vec![head];
        all.extend(lines);
        all.join("\n")
    }
}

fn first_opt_in_array<'a>(c: &'a CmdParams, key: &str) -> Option<&'a str> {
    c.args
        .get(key)
        .and_then(Value::as_array)
        .and_then(|a| a.first())
        .and_then(Value::as_str)
}

fn step_edit_from_args(c: &CmdParams) -> Result<StepEdit, String> {
    let words: Vec<&str> = c
        .args
        .get("_")
        .and_then(Value::as_array)
        .map(|a| a.iter().skip(1).filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let verb = words.first().copied().unwrap_or("");
    let before = opt_str(c, "before").map(str::trim);
    if let Some(b) = before
        && !well_formed_step_id(&json!(b))
    {
        return Err(format!("\"{b}\" isn't a step id"));
    }
    if verb == "add" {
        let w = words[1..].join(" ");
        let w = w.trim();
        if w.is_empty() {
            return Err(STEPS_EDIT_USAGE.into());
        }
        let g = StepGroup {
            words: w.to_string(),
            by: first_opt_in_array(c, "by").map(|s| s.trim().to_string()),
            wait: opt_str(c, "wait").map(str::to_string),
            run: first_opt_in_array(c, "run").map(|s| s.trim().to_string()),
            expect: opt_str(c, "expect").map(str::to_string),
            answered: first_opt_in_array(c, "answered").map(|s| s.trim().to_string()),
        };
        let made = spec_of(&g)?;
        if made.len() != 1 {
            return Err(format!(
                "\"{w}\" stands for more than one step: add them one at a time"
            ));
        }
        return Ok(StepEdit::Add {
            step: made.into_iter().next().unwrap(),
            before: before.map(str::to_string),
        });
    }
    let sid = words.get(1).map(|s| s.trim()).unwrap_or("");
    if sid.is_empty() || !well_formed_step_id(&json!(sid)) {
        return Err(STEPS_EDIT_USAGE.into());
    }
    let rest = if words.len() > 2 {
        words[2..].join(" ").trim().to_string()
    } else {
        String::new()
    };
    match verb {
        "remove" => Ok(StepEdit::Remove {
            id: sid.to_string(),
        }),
        "move" => Ok(StepEdit::Move {
            id: sid.to_string(),
            before: before.map(str::to_string),
        }),
        "by" => {
            if rest.is_empty() {
                Err(STEPS_EDIT_USAGE.into())
            } else {
                Ok(StepEdit::By {
                    id: sid.to_string(),
                    by: (rest != "none").then_some(rest),
                })
            }
        }
        "skip" => {
            if rest.is_empty() {
                Err("a skipped step says why: kiwi task steps T7 skip ID \"why\"".into())
            } else {
                Ok(StepEdit::Skip {
                    id: sid.to_string(),
                    why: rest,
                })
            }
        }
        "wait" => {
            let ms = words.get(2).and_then(|s| parse_span(s));
            let reason = if words.len() > 3 {
                words[3..].join(" ").trim().to_string()
            } else {
                String::new()
            };
            match (ms, !reason.is_empty()) {
                (Some(ms), true) => Ok(StepEdit::Wait {
                    id: sid.to_string(),
                    reason,
                    ms,
                }),
                _ => Err(
                    "a wait says how long and why: kiwi task steps T7 wait ID 24h \"why\"".into(),
                ),
            }
        }
        "hold" => {
            if rest.is_empty() {
                Err(
                    "a hold says until what: kiwi task steps T7 hold ID \"until the release notes are in\""
                        .into(),
                )
            } else {
                Ok(StepEdit::Hold {
                    id: sid.to_string(),
                    reason: rest,
                })
            }
        }
        "unhold" => Ok(StepEdit::Unhold {
            id: sid.to_string(),
        }),
        "run" => {
            let run_id = words.get(2).map(|s| s.trim()).unwrap_or("");
            if run_id.is_empty() || !well_formed_run_id(&json!(run_id)) {
                return Err(STEPS_EDIT_USAGE.into());
            }
            let expected = match opt_str(c, "expect") {
                None => None,
                Some(e) => match parse_span(e) {
                    Some(ms) => Some(ms),
                    None => {
                        return Err(
                            "--expect takes how long the run should take: 30m, 2h or 1d".into()
                        );
                    }
                },
            };
            Ok(StepEdit::Run {
                id: sid.to_string(),
                run: run_id.to_string(),
                expected,
            })
        }
        _ => Err(STEPS_EDIT_USAGE.into()),
    }
}

async fn task_steps(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let raw = pos(c, 0).ok_or_else(|| fail("usage: kiwi task steps T<id>"))?;
    let id =
        parse_task_id(raw).ok_or_else(|| fail(format!("\"{raw}\" isn't a task id (like T12)")))?;
    let seat = seat(shared, c).await?;
    if pos(c, 1).is_none() {
        let view = view_of(shared, &seat).await?;
        let Some(task) = view.state.tasks.get(&id) else {
            return Err(fail(format!("no task {}", task_id(id))));
        };
        let s = seat.lock().await;
        s.read_steps(&shared.store, &view.state, task).await;
        return done(shown_steps(&view.state, id), Value::Null);
    }
    let edit = step_edit_from_args(c).map_err(fail)?;
    let mut s = seat.lock().await;
    s.look_again();
    let state = s
        .task_steps(&shared.store, id, edit)
        .await
        .map_err(|e| fail(e.text()))?;
    if let Some(task) = state.tasks.get(&id) {
        s.read_steps(&shared.store, &state, task).await;
    }
    done(shown_steps(&state, id), Value::Null)
}

async fn task_move(shared: &Arc<Shared>, c: &CmdParams, sub: &str) -> Out {
    if matches!(sub, "match" | "after") {
        return Err(fail(format!(
            "kiwi task {sub} is gone: tasks don't wait on or match anything now. Pick what you can do from the board (kiwi task)"
        )));
    }
    let raw = pos(c, 0).ok_or_else(|| fail(format!("usage: kiwi task {sub} T<id>")))?;
    let id =
        parse_task_id(raw).ok_or_else(|| fail(format!("\"{raw}\" isn't a task id (like T12)")))?;
    let rest: Vec<&str> = c
        .args
        .get("_")
        .and_then(Value::as_array)
        .map(|a| a.iter().skip(1).filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let words = rest.join(" ");
    let note = if words.is_empty() {
        arg(c, "note").map(str::to_string)
    } else {
        Some(words)
    };
    let seat = seat(shared, c).await?;
    let me = seat.lock().await.me().to_string();
    let before = view_of(shared, &seat).await?;
    let owned_by_me =
        before.state.tasks.get(&id).and_then(|t| t.owner.as_deref()) == Some(me.as_str());
    let areas = if sub == "done" {
        branch_areas(id, before.state.branch_prefix.as_deref(), &c.cwd)
    } else {
        None
    };
    let mut s = seat.lock().await;
    let state = if (sub == "start" || sub == "claim") && !owned_by_me {
        let claimed = s
            .task_claim(&shared.store, id)
            .await
            .map_err(|e| fail(e.text()))?;
        match note.clone() {
            Some(n) => s
                .task_update(
                    &shared.store,
                    id,
                    TaskChange {
                        note: Some(n),
                        ..TaskChange::default()
                    },
                    None,
                )
                .await
                .map_err(|e| fail(e.text()))?,
            None => claimed,
        }
    } else if sub == "claim" {
        s.task_claim(&shared.store, id)
            .await
            .map_err(|e| fail(e.text()))?
    } else if sub == "first" {
        let first_state = s
            .task_first(&shared.store, id)
            .await
            .map_err(|e| fail(e.text()))?;
        match note.clone() {
            Some(n) => s
                .task_update(
                    &shared.store,
                    id,
                    TaskChange {
                        note: Some(n),
                        ..TaskChange::default()
                    },
                    None,
                )
                .await
                .map_err(|e| fail(e.text()))?,
            None => first_state,
        }
    } else {
        let change = match sub {
            "drop" => TaskChange {
                owner: Some(None),
                note: note.clone(),
                ..TaskChange::default()
            },
            "close" => TaskChange {
                state: Some("done".into()),
                close: Some(
                    note.clone()
                        .filter(|n| !n.trim().is_empty())
                        .ok_or_else(|| {
                            fail(
                                "usage: kiwi task close T7 \"why it's done without landing\" (a person or the lead)",
                            )
                        })?,
                ),
                ..TaskChange::default()
            },
            "start" => TaskChange {
                state: Some("doing".into()),
                note: note.clone(),
                ..TaskChange::default()
            },
            "done" => TaskChange {
                state: Some("done".into()),
                note: note.clone(),
                areas,
                ..TaskChange::default()
            },
            "cancel" => TaskChange {
                state: Some("cancelled".into()),
                note: note.clone(),
                ..TaskChange::default()
            },
            "block" => TaskChange {
                note: Some(match note.as_deref() {
                    Some(n) if !n.is_empty() => format!("blocked: {n}"),
                    _ => "blocked".into(),
                }),
                ..TaskChange::default()
            },
            _ => TaskChange {
                note: Some(note.clone().ok_or_else(|| {
                    fail("usage: kiwi task note T7 \"…\"")
                })?),
                ..TaskChange::default()
            },
        };
        s.task_update(&shared.store, id, change, None)
            .await
            .map_err(|e| fail(e.text()))?
    };
    let t = state
        .tasks
        .get(&id)
        .ok_or_else(|| fail(format!("no task {}", task_id(id))))?;
    let agent = !state.members.get(&me).is_none_or(is_person);
    let mut said = Vec::new();
    if matches!(sub, "start" | "claim")
        && agent
        && let Ok(view) = s.state(&shared.store, now_ms()).await
    {
        let known = s.words_for(t, &view.messages, &view.state).await;
        let words = task_words(&view.state, t, &me, &known);
        said = request_lines(&words, &view.state, &me, now_ms(), "kiwi");
    }
    moved_text(t, id, sub, said)
}

/// The line a task move ends with: `T7 doing @ann: title`, and for `done` the folders it changed.
fn moved_text(t: &kiwi_core::state::types::Task, id: i64, sub: &str, said: Vec<String>) -> Out {
    let tid = kiwi_core::state::tasks::task_id(id);
    let owner = t
        .owner
        .as_deref()
        .filter(|o| !o.is_empty())
        .map(|o| format!(" @{o}"))
        .unwrap_or_default();
    let mut lines = vec![format!(
        "{tid} {}{owner}: {}",
        task_state_word(t),
        kiwi_core::membership::inline_text(&t.title, 200)
    )];
    lines.extend(said);
    if sub == "done" && !t.areas.as_ref().is_none_or(|a| a.is_empty()) {
        let areas = t.areas.clone().unwrap_or_default().join(", ");
        lines.push(format!("folders it changed (for kiwi task who): {areas}"));
    }
    done(lines.join("\n"), Value::Null)
}

/// `kiwi task delete T7 [why]`: take a task off the board; history keeps one line saying so.
async fn task_delete(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let (id, rest) = task_arg(c, "delete")?;
    let why = if rest.is_empty() {
        arg(c, "note").map(str::to_string)
    } else {
        Some(rest)
    };
    let seat = seat(shared, c).await?;
    let mut s = seat.lock().await;
    s.look_again();
    s.task_delete(&shared.store, id, why.as_deref())
        .await
        .map_err(|e| fail(e.text()))?;
    done(
        format!(
            "deleted {}: it's off the board, and the history keeps one line saying so",
            kiwi_core::state::tasks::task_id(id)
        ),
        Value::Null,
    )
}

/// The task id in the first positional, and the words after it (joined).
fn task_arg(c: &CmdParams, sub: &str) -> Result<(i64, String), Failure> {
    let raw = pos(c, 0).ok_or_else(|| fail(format!("usage: kiwi task {sub} T<id>")))?;
    let id =
        parse_task_id(raw).ok_or_else(|| fail(format!("\"{raw}\" isn't a task id (like T12)")))?;
    let rest = c
        .args
        .get("_")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .skip(1)
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(" ")
        })
        .unwrap_or_default();
    Ok((id, rest))
}

/// `kiwi task assign T7 [NAME [next…]]` (or handoff): hand a task to NAME, or to the agent
/// routing picks when no name is given. `--first` puts it before their other tasks.
async fn task_assign(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let (id, rest) = task_arg(c, "assign")?;
    let tid = kiwi_core::state::tasks::task_id(id);
    let explicit = pos(c, 1).map(str::to_string);
    // With a name given, the words after it are the handoff's note; without one, all of them are.
    let next_words = if explicit.is_some() {
        rest.split_once(' ')
            .map(|(_, after)| after.to_string())
            .unwrap_or_default()
    } else {
        rest.clone()
    };
    let next = if next_words.is_empty() {
        arg(c, "note").map(str::to_string)
    } else {
        Some(next_words)
    };
    let seat = seat(shared, c).await?;
    let view = view_of(shared, &seat).await?;
    let (top, to) = match &explicit {
        Some(name) => (None, name.clone()),
        None => {
            let candidates = task_candidates(&view.state, id);
            let top = pick_for(&candidates).cloned();
            let needed = view
                .state
                .tasks
                .get(&id)
                .and_then(|t| t.needs.clone())
                .unwrap_or_default();
            if !needed.is_empty() && candidates.is_empty() {
                return Err(fail(format!(
                    "no agent here has what {tid} needs ({}): kiwi invite --needs {} --task {tid} offers one",
                    needed.join(", "),
                    needed.join(",")
                )));
            }
            let name = top.as_ref().map(|c| c.name.clone()).ok_or_else(|| {
                fail(format!(
                    "nobody free has {tid}'s context (kiwi task who {tid}): name someone, kiwi task assign {tid} NAME"
                ))
            })?;
            (top, name)
        }
    };
    let lacks: Vec<String> = view
        .state
        .tasks
        .get(&id)
        .and_then(|t| t.needs.as_deref())
        .filter(|n| !n.is_empty())
        .map(|n| {
            let card = view
                .state
                .members
                .get(&to)
                .and_then(|m| m.card.as_ref())
                .map(|c| &c.card);
            fits(card, n).missing
        })
        .unwrap_or_default();
    let mut s = seat.lock().await;
    let state = s
        .task_handoff(&shared.store, id, &to, next.as_deref(), flag(c, "first"))
        .await
        .map_err(|e| fail(e.text()))?;
    let t = state
        .tasks
        .get(&id)
        .ok_or_else(|| fail(format!("no task {tid}")))?;
    let owner = t.owner.clone().unwrap_or_default();
    let before = if flag(c, "first") {
        ", before their other tasks"
    } else {
        ""
    };
    let why = top
        .map(|c| {
            format!(
                ": {}",
                c.whys
                    .iter()
                    .map(reason_text)
                    .collect::<Vec<_>>()
                    .join("; ")
            )
        })
        .unwrap_or_default();
    let hint = if next.is_some() {
        ""
    } else {
        " (add where it stands next time: kiwi task assign T7 NAME \"…\")"
    };
    let mut reply = json!({
        "text": format!("{tid} is {owner}'s now{before}{why}{hint}"),
        "data": Value::Null
    });
    if !lacks.is_empty() {
        reply["stderr"] = json!(format!(
            "kiwi: {to}'s machine doesn't say it has {}, which {tid} needs\n",
            lacks.join(", ")
        ));
    }
    Ok(reply)
}

/// `kiwi task show T<id>`: one task in full. Text is formatTask's; data is the task as TS --json.
async fn task_show(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let raw = pos(c, 0).ok_or_else(|| fail("usage: kiwi task show T<id>"))?;
    let id = kiwi_core::state::tasks::parse_task_id(raw)
        .ok_or_else(|| fail(format!("\"{raw}\" isn't a task id (like T12)")))?;
    let seat = seat(shared, c).await?;
    let view = view_of(shared, &seat).await?;
    let task = view
        .state
        .tasks
        .get(&id)
        .ok_or_else(|| fail(format!("no task {}", kiwi_core::state::tasks::task_id(id))))?;
    let mut s = seat.lock().await;
    let me = s.me().to_string();
    let known = s.words_for(task, &view.messages, &view.state).await;
    s.read_task(&shared.store, &view.state, task).await;
    drop(s);
    let text = kiwi_core::task_show::format_task(&view.state, task, now_ms(), &known, Some(&me));
    let mut data = serde_json::to_value(task).unwrap_or(Value::Null);
    data["words"] = json!(task_words(&view.state, task, &me, &known));
    done(text, data)
}

const SCHEDULE_REACH: &str = "This works for an orchestrator that Kiwi started. One started by hand in a terminal is reached while a session of it listens (Claude Code, Pi or MiMo). It is told each run once: if that session is closed before the work is done, the run is lost.";

const SCHEDULE_USAGE: &str = "usage: kiwi schedule [NAME --when \"weekdays 09:00\" [--tz America/Sao_Paulo] \"what to do\" | NAME --tz ZONE | NAME --pause | NAME --resume | NAME --clear]";

fn exit_with(msg: String, exit: i64) -> Out {
    Ok(json!({ "text": "", "stderr": format!("{msg}\n"), "exit": exit }))
}

fn local_zone() -> String {
    jiff::tz::TimeZone::system()
        .iana_name()
        .unwrap_or("UTC")
        .to_owned()
}

fn stamp(t: i64, tz: &str) -> String {
    let Ok(ts) = jiff::Timestamp::from_millisecond(t) else {
        return String::new();
    };
    let Ok(zone) = jiff::tz::TimeZone::get(tz) else {
        return String::new();
    };
    ts.to_zoned(zone).strftime("%a %-d %b, %H:%M").to_string()
}

fn has_zone_word(text: &str) -> bool {
    text.split_whitespace()
        .any(|w| w.get(..3).is_some_and(|p| p.eq_ignore_ascii_case("tz=")))
}

fn strip_zone(text: &str) -> String {
    match text.rfind(" tz=") {
        Some(i) => text[..i].to_owned(),
        None => text.to_owned(),
    }
}

fn fact_value(fact: Option<&Fact>) -> Option<&str> {
    fact.map(|f| f.value.as_str())
}

fn schedule_line(s: &Schedule, ran: Option<&str>, now: i64) -> String {
    let next = if s.off { None } else { next_run(&s.when, now) };
    let prompt: String = s
        .prompt
        .lines()
        .next()
        .unwrap_or("")
        .chars()
        .take(120)
        .collect();
    let mut head = format!("  {}: {}", s.name, when_text(&s.when));
    if s.off {
        head.push_str(" (paused)");
    } else if let Some(n) = next {
        head.push_str(&format!(" · next {}", stamp(n.due, s.when.tz())));
    }
    if let Some(l) = ran {
        head.push_str(&format!(" · last ran {l}"));
    }
    format!("{head}\n      {prompt}")
}

async fn write_fact(
    shared: &Arc<Shared>,
    seat: &SeatSession,
    key: &str,
    value: &str,
) -> Result<(), Failure> {
    let mut s = seat.lock().await;
    let seq = s
        .set_fact(&shared.store, key, value, None)
        .await
        .map_err(|e| fail(e.text()))?;
    s.confirm(&shared.store, seq)
        .await
        .map(|_| ())
        .map_err(|e| fail(e.text()))
}

pub async fn schedule(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let Some(raw) = pos(c, 0) else {
        if arg(c, "when").is_some() || flag(c, "clear") || flag(c, "pause") || flag(c, "resume") {
            return Err(fail(SCHEDULE_USAGE));
        }
        return schedule_list(shared, c).await;
    };
    let name = schedule_name_of(raw);
    if !is_schedule_name(&name) {
        return Err(fail(format!(
            "\"{raw}\" can't name a scheduled task: use letters, numbers and dashes; {SCHEDULE_USAGE}"
        )));
    }
    let (alias, me) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat = shared
        .session(&alias, &me)
        .ok_or_else(|| fail(format!("{me} isn't in {alias}")))?;
    let view = view_of(shared, &seat).await?;
    let state = &view.state;
    let allowed =
        state.members.get(&me).is_some_and(is_person) || state.lead.as_deref() == Some(me.as_str());
    if !allowed {
        return Err(fail(format!(
            "only the orchestrator ({}) or a person sets scheduled tasks",
            state.lead.as_deref().unwrap_or("no lead yet")
        )));
    }
    let key = format!("{SCHEDULE_FACT}{name}");
    let ran_key = format!("{RAN_FACT}{name}");
    let was = schedules_of(&state.facts.0)
        .into_iter()
        .find(|x| x.name == name);
    let now = now_ms();

    if flag(c, "clear") {
        if was.is_none() {
            return exit_with(format!("no scheduled task \"{name}\""), 2);
        }
        let mut s = seat.lock().await;
        let mut seq = s
            .del_fact(&shared.store, &key)
            .await
            .map_err(|e| fail(e.text()))?;
        if state.facts.0.contains_key(&ran_key) {
            seq = s
                .del_fact(&shared.store, &ran_key)
                .await
                .map_err(|e| fail(e.text()))?;
        }
        s.confirm(&shared.store, seq)
            .await
            .map_err(|e| fail(e.text()))?;
        return done(
            format!("removed scheduled task \"{name}\""),
            json!({ "name": name, "removed": true }),
        );
    }

    if flag(c, "pause") || flag(c, "resume") {
        let Some(w) = was.clone() else {
            return exit_with(format!("no scheduled task \"{name}\""), 2);
        };
        let paused = flag(c, "pause");
        let (value, text) = if paused {
            (
                schedule_text(&w.when, &w.prompt, true),
                format!("paused \"{name}\""),
            )
        } else {
            (
                schedule_text(&w.when, &w.prompt, false),
                format!("\"{name}\" runs again: {}", when_text(&w.when)),
            )
        };
        write_fact(shared, &seat, &key, &value).await?;
        return done(text, json!({ "name": name, "paused": paused }));
    }

    let prompt = pos(c, 1)
        .or_else(|| arg(c, "stdin"))
        .unwrap_or("")
        .trim()
        .to_owned();
    let tz_opt = arg(c, "tz");
    let asked = match (arg(c, "when"), tz_opt, &was) {
        (Some(w), _, _) => Some(w.to_owned()),
        (None, Some(_), Some(w)) => Some(strip_zone(&when_text(&w.when))),
        _ => None,
    };
    let Some(asked) = asked else {
        return match &was {
            Some(w) if prompt.is_empty() => {
                let line = schedule_line(w, fact_value(state.facts.0.get(&ran_key)), now);
                let head = line.lines().next().unwrap_or_default();
                let all = w.prompt.lines().map(|l| format!("      {l}"));
                let all: Vec<String> = [head.to_owned()].into_iter().chain(all).collect();
                done(all.join("\n"), json!({ "name": name }))
            }
            Some(_) => Err(fail(SCHEDULE_USAGE)),
            None => exit_with(format!("no scheduled task \"{name}\": {SCHEDULE_USAGE}"), 2),
        };
    };

    let zoned = has_zone_word(&asked);
    if zoned && tz_opt.is_some() {
        return Err(fail(format!(
            "give the zone once, with --tz or with tz= in --when; {SCHEDULE_USAGE}"
        )));
    }
    let tz = match (tz_opt, &was) {
        (Some(z), _) => z.to_owned(),
        (None, Some(w)) if !zoned && !w.when.tz().is_empty() => w.when.tz().to_owned(),
        _ => local_zone(),
    };
    let spec = if zoned {
        asked.clone()
    } else {
        format!("{asked} tz={tz}")
    };
    let Some(when) = read_when(&spec, "UTC") else {
        let shown = if zoned {
            asked.clone()
        } else {
            format!("{asked} --tz {tz}")
        };
        return Err(fail(format!(
            "--when takes daily 09:00, weekdays 09:00, weekends 10:30, mon,wed,fri 14:00 or hourly :15 (and --tz takes a zone like America/Sao_Paulo); not \"{shown}\""
        )));
    };
    let prompt_for = if prompt.is_empty() {
        was.as_ref().map(|w| w.prompt.clone()).unwrap_or_default()
    } else {
        prompt
    };
    let edit = edited_schedule(was.as_ref().map(|w| w.off), when, &prompt_for)
        .map_err(|why| fail(format!("{why}; {SCHEDULE_USAGE}")))?;
    write_fact(
        shared,
        &seat,
        &key,
        &schedule_text(&edit.when, &edit.prompt, edit.off),
    )
    .await?;

    let when_s = when_text(&edit.when);
    if edit.off {
        return done(
            format!(
                "updated \"{name}\": {when_s}, still paused (kiwi schedule {name} --resume runs it again)"
            ),
            json!({ "name": name, "when": when_s, "off": true }),
        );
    }
    let next = next_run(&edit.when, now);
    let next_part = next
        .as_ref()
        .map(|r| format!(", next {}", stamp(r.due, edit.when.tz())))
        .unwrap_or_default();
    done(
        format!(
            "{} \"{name}\": {when_s}{next_part}. The orchestrator runs it when it's due. {SCHEDULE_REACH}",
            if was.is_some() {
                "updated"
            } else {
                "scheduled"
            }
        ),
        json!({ "name": name, "when": when_s, "next_at": next.map(|r| r.due), "off": false }),
    )
}

async fn schedule_list(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let seat = seat(shared, c).await?;
    let view = view_of(shared, &seat).await?;
    let facts = &view.state.facts.0;
    let all = schedules_of(facts);
    let trusted_facts = peoples_facts(&view.state);
    let trusted = schedules_of(&*trusted_facts);
    let now = now_ms();
    let shown: Vec<&Schedule> = all
        .iter()
        .filter(|x| trusted.iter().any(|t| t.name == x.name))
        .collect();
    let ignored: Vec<&Schedule> = all
        .iter()
        .filter(|x| !trusted.iter().any(|t| t.name == x.name))
        .collect();
    if all.is_empty() {
        return done(
            format!(
                "no scheduled tasks yet: add one with {}",
                SCHEDULE_USAGE.trim_start_matches("usage: ")
            ),
            json!({ "tasks": [] }),
        );
    }
    let mut block = vec![format!(
        "scheduled tasks ({}; the orchestrator runs each one when it's due):",
        shown.len()
    )];
    block.extend(shown.iter().map(|s| {
        schedule_line(
            s,
            fact_value(facts.get(&format!("{RAN_FACT}{}", s.name))),
            now,
        )
    }));
    block.push(SCHEDULE_REACH.to_owned());
    if !ignored.is_empty() {
        block.push("set by someone who isn't a person in this channel or the orchestrator, so never run (kiwi schedule NAME --clear removes one):".to_owned());
        block.extend(ignored.iter().map(|x| {
            let by = facts
                .get(&format!("{SCHEDULE_FACT}{}", x.name))
                .map(|f| f.by.as_str())
                .unwrap_or("?");
            format!("  {} (by {by})", x.name)
        }));
    }
    done(
        block.join("\n"),
        json!({ "tasks": shown.iter().map(|s| s.name.clone()).collect::<Vec<_>>() }),
    )
}
