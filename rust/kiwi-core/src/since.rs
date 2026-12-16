//! Port of packages/core/src/since.ts: what moved on the board after a point, for
//! `kiwi since`.

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

use crate::clock::clock_of;
use crate::membership::inline_text;
use crate::mover::{MoveFor, Mover, mover_of, mover_text};
use crate::state::tasks::task_id;
use crate::state::types::{ChannelState, Task};
use crate::status::{status_of, status_word};
use crate::steps::span_text;
use crate::wire::{Message, TaskState};

/// `Row`: a task by id and title.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Row {
    pub task: i64,
    pub title: String,
}

/// A task that landed, and how ("done", "shipped in 1.2").
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Landed {
    pub task: i64,
    pub title: String,
    pub how: String,
}

/// A task quiet past the channel's quiet time, with whose move it is.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Stuck {
    pub task: i64,
    pub title: String,
    pub mover: String,
    pub quiet: i64,
}

/// The gate that holds the most open tasks (two or more).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Bottleneck {
    pub gate: String,
    pub tasks: Vec<i64>,
}

/// `Since`: what moved after message `from`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Since {
    pub from: i64,
    pub landed: Vec<Landed>,
    pub dropped: Vec<Row>,
    pub started: Vec<Row>,
    pub added: Vec<Row>,
    pub stuck: Vec<Stuck>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bottleneck: Option<Bottleneck>,
}

fn row(t: &Task) -> Row {
    Row {
        task: t.id,
        title: t.title.clone(),
    }
}

fn open(t: &Task) -> bool {
    t.state != TaskState::Done && t.archived != Some(true)
}

/// `seqAt`: the last message before time `at` (Unix ms, against each message's relay time,
/// else its own), as a sequence number; the last message's when none is that late.
pub fn seq_at(messages: &[Message], at: i64) -> i64 {
    for m in messages {
        if m.rts.unwrap_or(m.ts) >= at {
            return m.seq - 1;
        }
    }
    messages.last().map_or(0, |m| m.seq)
}

fn gate_key(m: &Mover) -> Option<String> {
    match m {
        Mover::Member(mm) => {
            if matches!(mm.move_, MoveFor::Work | MoveFor::Start) {
                return None;
            }
            let mut bare = mm.clone();
            bare.step = None;
            bare.why = None;
            Some(mover_text(&Mover::Member(bare)))
        }
        Mover::Waiting { owner, .. } => Some(format!("{owner}'s own queue")),
        Mover::Run { step, .. } => Some(format!("a run, step {step}")),
        Mover::Wait { reason, .. } => Some(reason.clone()),
        Mover::Hold { step, .. } => Some(format!("a held step, {step}")),
        Mover::Nobody { .. } => None,
    }
}

fn bottleneck_of(state: &ChannelState, now: i64) -> Option<Bottleneck> {
    let mut by: IndexMap<String, Vec<i64>> = IndexMap::new();
    for t in state.tasks.values() {
        if !open(t) {
            continue;
        }
        let key = mover_of(state, t, now)
            .as_ref()
            .and_then(gate_key)
            .filter(|k| !k.is_empty());
        if let Some(key) = key {
            by.entry(key).or_default().push(t.id);
        }
    }
    let mut best: Option<Bottleneck> = None;
    for (gate, mut tasks) in by {
        if tasks.len() >= 2 && best.as_ref().is_none_or(|b| tasks.len() > b.tasks.len()) {
            tasks.sort();
            best = Some(Bottleneck { gate, tasks });
        }
    }
    best
}

/// `sinceOf`: what moved after message `from`: tasks landed, dropped, started and added
/// since, the ones quiet past the channel's quiet time, and the gate holding most.
/// `messages` is the channel's log (TS passes what it read); `now` is the clock (TS
/// defaults it to `Date.now()`).
pub fn since_of(state: &ChannelState, messages: &[Message], from: i64, now: i64) -> Since {
    let mut started: Vec<f64> = Vec::new();
    for m in messages {
        let Some(ev) = m.ev.as_ref() else { continue };
        if m.seq <= from
            || ev.get("op").and_then(|v| v.as_str()) != Some("task.update")
            || ev.get("state").and_then(|v| v.as_str()) != Some("doing")
        {
            continue;
        }
        if let Some(task) = ev.get("task").and_then(|v| v.as_f64()) {
            started.push(task);
        }
    }
    let mut landed = Vec::new();
    let mut dropped = Vec::new();
    let mut added = Vec::new();
    let mut stuck = Vec::new();
    let mut started_rows = Vec::new();
    let mut tasks: Vec<&Task> = state.tasks.values().collect();
    tasks.sort_by_key(|t| t.id);
    for t in tasks {
        if t.state == TaskState::Done && t.closed_seq.unwrap_or(0) > from {
            if t.cancelled == Some(true) {
                dropped.push(row(t));
            } else {
                let s = status_of(state, t);
                landed.push(Landed {
                    task: t.id,
                    title: t.title.clone(),
                    how: status_word(s.status, s.release.as_deref()),
                });
            }
            continue;
        }
        if !open(t) {
            continue;
        }
        if t.id > from {
            added.push(row(t));
        } else if started.contains(&(t.id as f64)) {
            started_rows.push(row(t));
        }
        if let Some(clock) = clock_of(state, t, now) {
            if clock.quiet >= state.quiet_ms {
                stuck.push(Stuck {
                    task: t.id,
                    title: t.title.clone(),
                    mover: clock.mover,
                    quiet: clock.quiet,
                });
            }
        }
    }
    Since {
        from,
        landed,
        dropped,
        started: started_rows,
        added,
        stuck,
        bottleneck: bottleneck_of(state, now),
    }
}

fn title(task: i64, title: &str) -> String {
    format!("{} {}", task_id(task), inline_text(title, 60))
}

/// `sinceLines`: the `since` view, `label` naming the point ("2h", "#40").
pub fn since_lines(s: &Since, label: &str) -> Vec<String> {
    let mut lines = vec![format!("since {label} (after #{}):", s.from)];
    let mut list = |head: &str, rows: Vec<String>| {
        if !rows.is_empty() {
            lines.push(format!("  {head} ({}):", rows.len()));
            lines.extend(rows.into_iter().map(|r| format!("    {r}")));
        }
    };
    list(
        "landed",
        s.landed
            .iter()
            .map(|r| format!("{} · {}", title(r.task, &r.title), r.how))
            .collect(),
    );
    list(
        "started",
        s.started.iter().map(|r| title(r.task, &r.title)).collect(),
    );
    list(
        "new",
        s.added.iter().map(|r| title(r.task, &r.title)).collect(),
    );
    list(
        "stuck",
        s.stuck
            .iter()
            .map(|r| {
                format!(
                    "{} · {} quiet {}",
                    title(r.task, &r.title),
                    inline_text(&r.mover, 40),
                    span_text(r.quiet)
                )
            })
            .collect(),
    );
    list(
        "dropped",
        s.dropped.iter().map(|r| title(r.task, &r.title)).collect(),
    );
    if let Some(b) = &s.bottleneck {
        lines.push(format!(
            "  bottleneck: {} holds {}",
            inline_text(&b.gate, 160),
            b.tasks
                .iter()
                .map(|id| task_id(*id))
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    if lines.len() == 1 {
        lines.push("  nothing moved".to_owned());
    }
    lines
}

// since.test.ts
#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::fold::fold;
    use crate::state::types::Roster;
    use serde_json::{Value, json};

    const NOW: i64 = 10_000;

    struct Channel {
        roster: Roster,
        log: Vec<Message>,
    }

    impl Channel {
        fn new() -> Self {
            let seat = |name: &str, owner: bool, at: i64, kind: &str, role: Option<&str>| {
                serde_json::from_value(json!({
                    "name": name, "pk": format!("pk-{name}"), "owner": owner, "at": at,
                    "active": true, "kind": kind, "role": role,
                }))
                .unwrap()
            };
            Channel {
                roster: vec![
                    seat("jon", true, 0, "human", None),
                    seat("owl", false, 1, "agent", Some("lead")),
                    seat("win", false, 2, "agent", None),
                    seat("mac", false, 3, "agent", None),
                ],
                log: Vec::new(),
            }
        }

        fn say(&mut self, from: &str, kind: &str, body: &str, extra: Value) -> i64 {
            let seq = self.log.len() as i64 + 1;
            let mut m = json!({
                "v": 1, "id": format!("s{seq}"), "from": from, "kind": kind, "body": body,
                "ts": seq, "seq": seq, "rts": seq, "sigOk": true, "pk": format!("pk-{from}"),
            });
            for (k, v) in extra.as_object().unwrap() {
                m[k] = v.clone();
            }
            self.log.push(serde_json::from_value(m).unwrap());
            seq
        }

        fn ev(&mut self, from: &str, ev: Value) -> i64 {
            self.say(from, "event", "", json!({ "ev": ev }))
        }

        fn add(&mut self, title: &str, owner: Option<&str>) -> i64 {
            let mut ev = json!({ "op": "task.add", "title": title });
            if let Some(o) = owner {
                ev["owner"] = json!(o);
            }
            self.ev("owl", ev)
        }

        fn set(&mut self, from: &str, task: i64, state: &str) -> i64 {
            self.ev(
                from,
                json!({ "op": "task.update", "task": task, "state": state }),
            )
        }

        fn state(&self) -> ChannelState {
            fold(&self.log, &self.roster, NOW, None, None)
        }
    }

    fn ids<T>(rows: &[T], id: impl Fn(&T) -> i64) -> Vec<i64> {
        rows.iter().map(id).collect()
    }

    #[test]
    fn splits_what_moved_after_a_point_into_landed_started_new_and_dropped() {
        let mut c = Channel::new();
        let shipped = c.add("ship", Some("win"));
        let begun = c.add("begin", Some("mac"));
        let scrapped = c.add("scrap", Some("win"));
        let mark = c.log.len() as i64;
        c.set("win", shipped, "doing");
        c.set("win", shipped, "done");
        c.set("mac", begun, "doing");
        c.ev(
            "owl",
            json!({ "op": "task.update", "task": scrapped, "state": "cancelled", "note": "not needed" }),
        );
        let fresh = c.add("fresh", None);
        let s = since_of(&c.state(), &c.log, mark, NOW);
        assert_eq!(ids(&s.landed, |r| r.task), vec![shipped]);
        assert_eq!(ids(&s.started, |r| r.task), vec![begun]);
        assert_eq!(ids(&s.added, |r| r.task), vec![fresh]);
        assert_eq!(ids(&s.dropped, |r| r.task), vec![scrapped]);
        assert_eq!(s.landed[0].how, "done");
        let lines = since_lines(&s, "2h");
        assert_eq!(lines[0], format!("since 2h (after #{mark}):"));
        assert!(lines.contains(&format!("    T{begun} begin")));
    }

    #[test]
    fn names_the_gate_that_holds_the_most_tasks() {
        let mut c = Channel::new();
        let a = c.add("a", Some("win"));
        let b = c.add("b", Some("mac"));
        c.set("win", a, "doing");
        c.set("mac", b, "doing");
        let ask = c.say(
            "win",
            "ask",
            "Which one?",
            json!({ "to": ["jon"], "holds": [a, b] }),
        );
        let s = since_of(&c.state(), &c.log, 0, NOW);
        assert_eq!(
            s.bottleneck,
            Some(Bottleneck {
                gate: format!("jon to answer #{ask}"),
                tasks: vec![a, b],
            })
        );
    }

    #[test]
    fn a_quiet_channel_says_nothing_moved_and_a_time_maps_to_the_last_message_before_it() {
        let mut c = Channel::new();
        c.add("idle", Some("win"));
        let head = c.log.len() as i64;
        assert_eq!(
            since_lines(&since_of(&c.state(), &c.log, head, NOW), "1h"),
            vec![
                format!("since 1h (after #{head}):"),
                "  nothing moved".to_owned()
            ]
        );
        assert_eq!(seq_at(&c.log, 1), 0);
        assert_eq!(seq_at(&c.log, 99), head);
    }
}
