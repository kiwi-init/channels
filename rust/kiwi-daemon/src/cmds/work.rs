//! The `work` group of commands: see the table in `cmds/mod.rs`. Owned by the work porting thread.
//! Memory is ported here (packages/core/src/memory.ts, src/cli/commands/memory.ts); task commands
//! follow in later changes.

use super::{Out, arg, done, fail, pos};
use crate::session::seat_for;
use crate::session::state::View;
use crate::store::now_ms;
use crate::{Failure, SeatSession, Shared};
use kiwi_core::duration::parse_duration;
use kiwi_core::memory::{
    MEMORY_MAX, MemoryNote, is_topic, memory_index, memory_note, memory_of, near_topics, topic_of,
};
use kiwi_ipc::CmdParams;
use serde_json::{Value, json};
use std::sync::Arc;

const USAGE: &str =
    "usage: kiwi memory [TOPIC [TEXT | --file note.md | --append \"…\"] [--ttl 7d]]";
const NO_MEMORY: &str = "no project memory yet: save the first note with kiwi memory TOPIC --file note.md (or kiwi memory TOPIC \"…\")";

/// Answer this group's paths; `None` for any other path.
pub async fn cmd(shared: &Arc<Shared>, c: &CmdParams) -> Option<Out> {
    let path: Vec<&str> = c.path.iter().map(String::as_str).collect();
    Some(match path.as_slice() {
        ["memory"] => memory(shared, c).await,
        ["memory", "set"] => memory_set(shared, c).await,
        ["memory", "clear"] => memory_clear(shared, c).await,
        _ => return None,
    })
}

/// The seat this command runs as, and its open session.
fn seat(shared: &Arc<Shared>, c: &CmdParams) -> Result<SeatSession, Failure> {
    let (alias, agent) = seat_for(&shared.home, &c.args, &c.env, &c.cwd).map_err(fail)?;
    shared
        .session(&alias, &agent)
        .ok_or_else(|| fail(format!("{agent} isn't in {alias}")))
}

/// The seat's folded view of the channel, read fresh.
async fn view_of(shared: &Arc<Shared>, seat: &SeatSession) -> Result<View, Failure> {
    let mut s = seat.lock().await;
    s.look_again();
    s.state(&shared.store, now_ms())
        .await
        .map_err(|e| fail(e.text()))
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
        let seat = seat(shared, c)?;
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
    let seat = seat(shared, c)?;
    let view = view_of(shared, &seat).await?;
    let had = memory_note(&view.state.facts, &topic);

    if let Some(append) = c.args.get("append").and_then(Value::as_str) {
        let line = append.trim();
        if line.is_empty() {
            return Err(fail(format!("--append takes the text to add; {USAGE}")));
        }
        let (value, verb) = match &had {
            Some(h) => (
                format!("{}\n{line}", h.text.trim_end_matches('\n')),
                "added to",
            ),
            None => (line.to_string(), "saved"),
        };
        return save(shared, &seat, &topic, &value, verb, had, c).await;
    }

    let value = pos(c, 1).or_else(|| arg(c, "value")).unwrap_or("").trim();
    if !value.is_empty() {
        return save(shared, &seat, &topic, value, "saved", had, c).await;
    }
    if let Some(file) = arg(c, "file") {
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
    let seat = seat(shared, c)?;
    let view = view_of(shared, &seat).await?;
    let Some(had) = memory_note(&view.state.facts, &topic) else {
        return Err(fail(format!("no memory note \"{topic}\" to forget")));
    };
    let mut s = seat.lock().await;
    let seq = s
        .del_fact(&shared.store, &had.key)
        .await
        .map_err(|e| fail(e.text()))?;
    s.confirm(&shared.store, seq)
        .await
        .map_err(|e| fail(e.text()))?;
    done(
        format!("forgot memory note \"{topic}\""),
        json!({ "topic": topic, "key": had.key }),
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
    Err(fail(format!(
        "no memory note \"{topic}\" yet{hint}: kiwi memory lists them"
    )))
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
    let chars = value.encode_utf16().count();
    if chars > MEMORY_MAX {
        return Err(fail(format!(
            "\"{topic}\" would be {chars} characters, over the {MEMORY_MAX} a note holds: split it into narrower topics"
        )));
    }
    let ttl_raw = arg(c, "ttl");
    let ttl = match ttl_raw {
        None => None,
        Some(raw) => {
            let secs = parse_duration(raw).map_err(fail)?;
            if secs <= 0 {
                return Err(fail(format!(
                    "--ttl {raw} would forget it at once: say how long to keep it (try 30m, 2h, 7d), or leave --ttl out to keep it"
                )));
            }
            Some(secs)
        }
    };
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
    let for_part = ttl_raw.map(|t| format!(", for {t}")).unwrap_or_default();
    done(
        format!("{verb} memory note \"{topic}\" ({chars} characters{for_part})"),
        json!({ "topic": topic, "key": key, "characters": chars, "ttl": ttl }),
    )
}
