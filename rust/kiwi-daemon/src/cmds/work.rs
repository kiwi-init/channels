//! The `work` group of commands: see the table in `cmds/mod.rs`. Owned by the work porting thread.
//! Memory is ported here (packages/core/src/memory.ts, src/cli/commands/memory.ts); task commands
//! follow in later changes.

use super::{Out, arg, done, fail, fail_exit, pos};
use crate::session::seat_for;
use crate::session::send::Post;
use crate::session::state::View;
use crate::session::tasks::TaskChange;
use crate::store::now_ms;
use crate::{Failure, SeatSession, Shared};
use kiwi_core::duration::parse_duration;
use kiwi_core::format::task_state_word;
use kiwi_core::membership::inline_text;
use kiwi_core::memory::{
    MEMORY_MAX, MemoryNote, is_topic, memory_index, memory_note, memory_of, near_topics, topic_of,
};
use kiwi_core::routing::{pick_for, task_candidates};
use kiwi_core::routing_text::reason_text;
use kiwi_core::state::compact::{unnamed_asks, unnamed_tasks};
use kiwi_core::state::people::owner_of;
use kiwi_core::state::tasks::parse_task_id;
use kiwi_core::state::types::Compact;
use kiwi_core::task_list::format_tasks;
use kiwi_core::wire::REVIEW_CHECK;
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
        ["compact"] => compact(shared, c).await,
        ["task"] | ["task", "list"] => task_list(shared, c).await,
        ["task", "show"] => task_show(shared, c).await,
        [
            "task",
            sub @ ("start" | "done" | "note" | "cancel" | "drop" | "close"),
        ] => task_move(shared, c, sub).await,
        ["task", "delete"] => task_delete(shared, c).await,
        ["task", "assign" | "handoff"] => task_assign(shared, c).await,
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
    let seat = seat(shared, c)?;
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

/// `kiwi task` and `kiwi task list`: the board of open tasks (`--all` for done ones too,
/// `--owner NAME` or `--mine` to narrow it). Text only, as the TypeScript command prints it.
async fn task_list(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    if flag(c, "global") {
        return Err(fail("kiwi task --global isn't in the Rust daemon yet"));
    }
    let seat = seat(shared, c)?;
    let me = seat.lock().await.me().to_string();
    let room = seat.lock().await.access.room.clone();
    let view = view_of(shared, &seat).await?;
    let owner = if flag(c, "mine") {
        Some(me.as_str())
    } else {
        arg(c, "owner")
    };
    let check = format!("{REVIEW_CHECK}/{room}");
    let text = format_tasks(&view.state, &check, flag(c, "all"), owner, now_ms());
    done(text, Value::Null)
}

/// `kiwi task start|done|note|cancel T7 [note]`: one move on a task, as tasks.ts makes it. Taking
/// a task you don't own claims it first; `note` needs the words to say.
async fn task_move(shared: &Arc<Shared>, c: &CmdParams, sub: &str) -> Out {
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
    let seat = seat(shared, c)?;
    let me = seat.lock().await.me().to_string();
    let before = view_of(shared, &seat).await?;
    let owned_by_me =
        before.state.tasks.get(&id).and_then(|t| t.owner.as_deref()) == Some(me.as_str());
    let mut s = seat.lock().await;
    let state = if sub == "start" && !owned_by_me {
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
    } else {
        let change = match sub {
            "drop" => TaskChange {
                owner: Some(None),
                note: note.clone(),
                ..TaskChange::default()
            },
            "close" => TaskChange {
                state: Some("done".into()),
                close: Some(note.clone().ok_or_else(|| {
                    fail(format!("usage: kiwi task close {} \"why it's done without landing\" (a person or the lead)", kiwi_core::state::tasks::task_id(id)))
                })?),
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
                ..TaskChange::default()
            },
            "cancel" => TaskChange {
                state: Some("cancelled".into()),
                note: note.clone(),
                ..TaskChange::default()
            },
            _ => TaskChange {
                note: Some(note.clone().ok_or_else(|| {
                    fail(format!(
                        "usage: kiwi task note {} \"…\"",
                        kiwi_core::state::tasks::task_id(id)
                    ))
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
        .ok_or_else(|| fail(format!("no task {}", kiwi_core::state::tasks::task_id(id))))?;
    moved_text(t, id, sub)
}

/// The line a task move ends with: `T7 doing @ann: title`, and for `done` the folders it changed.
fn moved_text(t: &kiwi_core::state::types::Task, id: i64, sub: &str) -> Out {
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
    let seat = seat(shared, c)?;
    let mut s = seat.lock().await;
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
    let seat = seat(shared, c)?;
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
    done(
        format!("{tid} is {owner}'s now{before}{why}{hint}"),
        Value::Null,
    )
}

/// `kiwi task show T<id>`: one task in full. Text is formatTask's; data is the task as TS --json.
async fn task_show(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let raw = pos(c, 0).ok_or_else(|| fail("usage: kiwi task show T<id>"))?;
    let id = kiwi_core::state::tasks::parse_task_id(raw)
        .ok_or_else(|| fail(format!("\"{raw}\" isn't a task id (like T12)")))?;
    let seat = seat(shared, c)?;
    let view = view_of(shared, &seat).await?;
    let task = view
        .state
        .tasks
        .get(&id)
        .ok_or_else(|| fail(format!("no task {}", kiwi_core::state::tasks::task_id(id))))?;
    let text = kiwi_core::task_show::format_task(&view.state, task, now_ms(), &view.messages);
    done(text, serde_json::to_value(task).unwrap_or(Value::Null))
}
