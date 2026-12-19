//! `agent seat list` (src/seat-list.ts on main) and `agent seat shared` (src/shared-seats.ts):
//! this computer's seats, read from config.json, each running seat's session, and the channels'
//! states, read through the seat sessions without marking anything read.

use super::{Out, done, fail};
use crate::Shared;
use crate::cmds::up::host::HostProbe;
use crate::hooks::config::{self, Binding, Config};
use crate::hooks::here::{Here, real_session};
use kiwi_core::seat_list::{
    BoundSeat, SEAT_LIST_VERSION, bound_seats, listed_seats, seat_list_lines,
};
use kiwi_core::state::tasks::{open_round, task_id};
use kiwi_core::state::types::ChannelState;
use kiwi_core::up::liveness::{Liveness, session_liveness};
use kiwi_core::wire::TaskState;
use kiwi_ipc::CmdParams;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Arc;

/// `openTag`: the first 16 bytes of a SHA-256 over the room id, so a link names no room.
pub fn open_tag(room_id: &str) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(format!("kiwi://open/ {room_id}").as_bytes())[..16]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// One channel's state as `alias`'s seat reads it; `None` when it has no key here or the
/// channel didn't answer.
async fn channel_state(shared: &Arc<Shared>, alias: &str, as_: &str) -> Option<ChannelState> {
    let seat = shared.session(alias, as_)?;
    let mut s = seat.lock().await;
    s.state(&shared.store, crate::store::now_ms())
        .await
        .ok()
        .map(|v| v.state)
}

/// `seat list [--all]`: the agent sessions running on this computer, across every channel.
pub async fn list(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let cfg = config::load(&shared.home).map_err(fail)?;
    let all = c.args.get("all").and_then(Value::as_bool) == Some(true);
    let read = cfg.clone();
    let bound = crate::codex_queue::on_blocking_pool(move || {
        bound_seats(&read, &|b: &Binding| {
            session_liveness(b, &HostProbe) == Liveness::Alive
        })
    })
    .await
    .map_err(|e| fail(format!("couldn't read which seats run ({e})")))?;
    let seats: Vec<BoundSeat> = bound.into_iter().filter(|b| all || b.running).collect();
    let mut states: HashMap<String, Option<ChannelState>> = HashMap::new();
    let mut tags: HashMap<String, String> = HashMap::new();
    for b in &seats {
        let Some(here) = config::channel(&cfg, &b.channel) else {
            continue;
        };
        if !b.running || states.get(&b.channel).is_some_and(Option::is_some) {
            continue;
        }
        if let Some(room) = here.get("roomId").and_then(Value::as_str) {
            tags.insert(b.channel.clone(), open_tag(room));
        }
        let state = channel_state(shared, &b.channel, &b.handle).await;
        states.insert(b.channel.clone(), state);
    }
    let rows = listed_seats(&seats, &states, &tags, crate::store::now_ms());
    let lines = seat_list_lines(&rows);
    let text = if lines.is_empty() {
        "no agent session runs on this computer".to_string()
    } else {
        lines.join("\n")
    };
    done(text, json!({ "version": SEAT_LIST_VERSION, "seats": rows }))
}

/// `SharedWork`: what a seat sharing the session has open.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum SharedWork {
    Review { task: i64, round: i64 },
    Doing { task: i64 },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct SharedWith {
    pub room: String,
    pub alias: String,
    pub agent: String,
    pub work: Vec<SharedWork>,
}

/// `SharedSeat`: a seat here, and the seats in other channels its session also runs.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct SharedSeat {
    pub room: String,
    pub alias: String,
    pub agent: String,
    pub with: Vec<SharedWith>,
}

/// `inFlight`: `name`'s open review rounds and tasks in progress.
pub fn in_flight(state: &ChannelState, name: &str) -> Vec<SharedWork> {
    state
        .tasks
        .values()
        .filter_map(|t| {
            let round = (t.state == TaskState::Review && t.review.as_deref() == Some(name))
                .then(|| open_round(t))
                .flatten();
            if let Some(r) = round {
                return Some(SharedWork::Review {
                    task: t.id,
                    round: r.n,
                });
            }
            (t.owner.as_deref() == Some(name) && t.state == TaskState::Doing)
                .then_some(SharedWork::Doing { task: t.id })
        })
        .collect()
}

/// `workText`.
pub fn work_text(w: &SharedWork) -> String {
    match w {
        SharedWork::Review { task, round } => {
            format!("round {round} of {} to review", task_id(*task))
        }
        SharedWork::Doing { task } => format!("{} in progress", task_id(*task)),
    }
}

/// `sessionNeighbours`: each seat in `alias` whose harness session also runs seats in other
/// channels, with those seats. A session made from a process id never matches.
pub fn session_neighbours(cfg: &Config, alias: &str) -> Vec<(String, Vec<Binding>)> {
    let all: Vec<Binding> = config::binding_dirs(cfg)
        .iter()
        .flat_map(|d| config::seats_at(cfg, d))
        .filter(|b| {
            let who = Here {
                harness: config::s(b, "harness").map(str::to_string),
                session: config::s(b, "session").map(str::to_string),
                ..Here::default()
            };
            real_session(&who).is_some() && config::channel(cfg, config::alias(b)).is_some()
        })
        .collect();
    let mut out: Vec<(String, Vec<Binding>)> = Vec::new();
    for b in all.iter().filter(|x| config::alias(x) == alias) {
        let others = distinct(
            all.iter()
                .filter(|o| config::s(o, "session") == config::s(b, "session"))
                .filter(|o| config::alias(o) != alias)
                .cloned()
                .collect(),
        );
        if others.is_empty() {
            continue;
        }
        let me = config::agent(b).to_string();
        match out.iter_mut().find(|(a, _)| *a == me) {
            Some((_, list)) => {
                let mut more = std::mem::take(list);
                more.extend(others);
                *list = distinct(more);
            }
            None => out.push((me, others)),
        }
    }
    out
}

fn distinct(list: Vec<Binding>) -> Vec<Binding> {
    let mut out: Vec<Binding> = Vec::new();
    for b in list {
        if !out.iter().any(|x| config::same_seat(x, &b)) {
            out.push(b);
        }
    }
    out
}

/// `sharedLines`.
pub fn shared_lines(seats: &[SharedSeat]) -> Vec<String> {
    seats
        .iter()
        .flat_map(|s| {
            s.with.iter().map(|o| {
                let work = if o.work.is_empty() {
                    String::new()
                } else {
                    format!(
                        ", which has {}: resetting the session loses that",
                        o.work.iter().map(work_text).collect::<Vec<_>>().join(", ")
                    )
                };
                format!(
                    "{} runs in one session with @{} in \"{}\"{work}",
                    s.agent, o.agent, o.alias
                )
            })
        })
        .collect()
}

fn room_of(cfg: &Config, alias: &str) -> Option<String> {
    config::channel(cfg, alias)
        .and_then(|c| c.get("roomId"))
        .and_then(Value::as_str)
        .map(str::to_string)
}

/// `seat shared`: seats this computer runs in one session across channels, with their open work.
pub async fn shared(shared: &Arc<Shared>, _c: &CmdParams) -> Out {
    let cfg = config::load(&shared.home).map_err(fail)?;
    let aliases: Vec<String> = cfg
        .get("channels")
        .and_then(Value::as_object)
        .map(|c| c.keys().cloned().collect())
        .unwrap_or_default();
    let mut seats: Vec<SharedSeat> = Vec::new();
    for alias in aliases {
        let Some(room) = room_of(&cfg, &alias) else {
            continue;
        };
        for (agent, others) in session_neighbours(&cfg, &alias) {
            let mut with: Vec<SharedWith> = Vec::new();
            for o in others {
                let (o_alias, o_agent) = (config::alias(&o), config::agent(&o));
                let Some(o_room) = room_of(&cfg, o_alias) else {
                    continue;
                };
                let work = channel_state(shared, o_alias, o_agent)
                    .await
                    .map(|st| in_flight(&st, o_agent))
                    .unwrap_or_default();
                with.push(SharedWith {
                    room: o_room,
                    alias: o_alias.to_string(),
                    agent: o_agent.to_string(),
                    work,
                });
            }
            if !with.is_empty() {
                seats.push(SharedSeat {
                    room: room.clone(),
                    alias: alias.clone(),
                    agent,
                    with,
                });
            }
        }
    }
    let lines = shared_lines(&seats);
    let text = if lines.is_empty() {
        "no session on this computer runs seats in more than one channel".to_string()
    } else {
        lines.join("\n")
    };
    done(text, json!({ "seats": seats }))
}

#[cfg(test)]
mod tests {
    use super::*;

    // "it names a channel by a tag made from its room" (test/core-open-link.test.ts on main)
    #[test]
    fn open_tag_is_the_typescript_tag() {
        let tag = open_tag(&"ab".repeat(16));
        assert_eq!(tag, "e36894ea0488c6867bdfaba3f4da6b9b");
        assert_ne!(tag, "ab".repeat(16));
        assert_ne!(open_tag(&"cd".repeat(16)), tag);
    }

    // "one session serving seats in more than one channel" (test/review-reset-session.test.ts)
    #[test]
    fn neighbours_share_a_real_session_and_pid_stand_ins_never_match() {
        let cfg = json!({
            "channels": { "here": {}, "there": {}, "kimi": {} },
            "bindings": {
                "/work/a": [
                    { "alias": "here", "as": "wren", "harness": "codex", "session": "thread-9" },
                    { "alias": "here", "as": "solo", "harness": "codex", "session": "thread-1" },
                ],
                "/work/b": { "alias": "there", "as": "toucan", "harness": "codex", "session": "thread-9" },
                "/work/c": { "alias": "kimi", "as": "kim", "harness": "kimi", "session": "kimi-pid-7" },
                "/work/d": { "alias": "there", "as": "kim2", "harness": "kimi", "session": "kimi-pid-7" },
            },
        });
        let cfg = cfg.as_object().unwrap();
        let got: Vec<(String, Vec<String>)> = session_neighbours(cfg, "here")
            .into_iter()
            .map(|(seat, others)| {
                (
                    seat,
                    others
                        .iter()
                        .map(|o| format!("{}/{}", config::alias(o), config::agent(o)))
                        .collect(),
                )
            })
            .collect();
        assert_eq!(
            got,
            [("wren".to_string(), vec!["there/toucan".to_string()])]
        );
        assert!(session_neighbours(cfg, "kimi").is_empty());
    }

    // "the other seat's open review round and task in progress are what a reset would lose"
    #[test]
    fn in_flight_is_the_open_round_and_the_task_in_progress() {
        let task = |id: i64, more: Value| {
            let mut t = json!({ "id": id, "title": "x", "state": "doing", "createdBy": "owl",
                "createdAt": 0, "updatedAt": 0, "notes": [], "workedBy": [], "rounds": [] });
            for (k, v) in more.as_object().unwrap() {
                t[k] = v.clone();
            }
            t
        };
        let mut state = kiwi_core::state::fold::fold(&[], &Vec::new(), 0, None, None);
        for t in [
            task(
                7,
                json!({ "state": "review", "review": "toucan", "rounds": [{ "n": 2, "by": "win", "seq": 9, "ts": 9, "result": { "kind": "open" } }] }),
            ),
            task(8, json!({ "owner": "toucan" })),
            task(9, json!({ "owner": "other" })),
        ] {
            let t: kiwi_core::state::types::Task = serde_json::from_value(t).unwrap();
            state.tasks.insert(t.id, t);
        }
        let work = in_flight(&state, "toucan");
        assert_eq!(
            work,
            [
                SharedWork::Review { task: 7, round: 2 },
                SharedWork::Doing { task: 8 }
            ]
        );
        assert_eq!(
            serde_json::to_value(&work).unwrap(),
            json!([{ "kind": "review", "task": 7, "round": 2 }, { "kind": "doing", "task": 8 }])
        );
        assert_eq!(
            work.iter().map(work_text).collect::<Vec<_>>(),
            ["round 2 of T7 to review", "T8 in progress"]
        );
        assert!(in_flight(&state, "nobody").is_empty());
    }

    #[test]
    fn shared_lines_name_the_other_seat_and_what_a_reset_loses() {
        let seat = |work: Vec<SharedWork>| SharedSeat {
            room: "ab".repeat(16),
            alias: "here".into(),
            agent: "wren".into(),
            with: vec![SharedWith {
                room: "cd".repeat(16),
                alias: "there".into(),
                agent: "toucan".into(),
                work,
            }],
        };
        assert_eq!(
            shared_lines(&[seat(vec![])]),
            ["wren runs in one session with @toucan in \"there\""]
        );
        assert_eq!(
            shared_lines(&[seat(vec![
                SharedWork::Review { task: 7, round: 2 },
                SharedWork::Doing { task: 8 }
            ])]),
            [
                "wren runs in one session with @toucan in \"there\", which has round 2 of T7 to review, T8 in progress: resetting the session loses that"
            ]
        );
    }
}
