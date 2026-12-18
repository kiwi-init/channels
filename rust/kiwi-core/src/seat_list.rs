//! Port of src/seat-list.ts (main, #2865 and #2871): this computer's bound seats and what each
//! is doing. The daemon reads config.json, the sessions' liveness and each channel's state.

use std::collections::HashMap;

use serde::Serialize;
use serde_json::{Map, Value};

use crate::agent_states::{AgentDoing, Gate, agent_json, agent_states};
use crate::open_link::{OpenItem, open_link};
use crate::state::tasks::task_id;
use crate::state::types::{ChannelState, Role};
use crate::up::plan::primary;
use crate::up::{Record, has_channel, n, placed, s};

/// `SEAT_LIST_VERSION`.
pub const SEAT_LIST_VERSION: i64 = 1;

/// `BoundSeat`: one seat, the folder of the record that stands for it, and whether it runs.
#[derive(Clone, Debug, PartialEq)]
pub struct BoundSeat {
    pub channel: String,
    pub handle: String,
    pub folder: String,
    pub seat: Record,
    pub running: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SeatDoing {
    Working,
    Waiting,
    Idle,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ListedTask {
    pub id: String,
    pub title: String,
}

/// `ListedSeat`: one row of `seat list --json`.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ListedSeat {
    pub channel: String,
    pub handle: String,
    pub folder: String,
    pub harness: Option<String>,
    pub model: Option<String>,
    pub pid: Option<i64>,
    pub session: Option<String>,
    pub running: bool,
    pub role: Option<Role>,
    pub state: Option<SeatDoing>,
    pub task: Option<ListedTask>,
    pub gate: Option<Value>,
    pub link: Option<String>,
    pub stale: bool,
}

/// A seat record with its folder (`Placed`), and whether its session runs.
type Seen = ((String, Record), bool);

/// `boundSeats`: one seat per channel and handle, by the rule `kiwi up` uses; a seat of a
/// channel this computer left is out.
pub fn bound_seats(cfg: &Map<String, Value>, live: &dyn Fn(&Record) -> bool) -> Vec<BoundSeat> {
    let mut order: Vec<(String, String)> = Vec::new();
    let mut groups: HashMap<(String, String), Vec<Seen>> = HashMap::new();
    for (dir, b) in placed(cfg) {
        let (Some(alias), Some(as_)) = (s(&b, "alias"), s(&b, "as")) else {
            continue;
        };
        if !has_channel(cfg, alias) {
            continue;
        }
        let key = (alias.to_string(), as_.to_string());
        if !groups.contains_key(&key) {
            order.push(key.clone());
        }
        let running = live(&b);
        groups.entry(key).or_default().push(((dir, b), running));
    }
    order
        .into_iter()
        .filter_map(|key| {
            let group = groups.remove(&key)?;
            let running = group.iter().any(|(_, r)| *r);
            let same: Vec<(String, Record)> = group
                .into_iter()
                .filter(|(_, r)| *r == running)
                .map(|(p, _)| p)
                .collect();
            if same.is_empty() {
                return None;
            }
            let (folder, seat) = primary(&same).clone();
            Some(BoundSeat {
                channel: key.0,
                handle: key.1,
                folder,
                seat,
                running,
            })
        })
        .collect()
}

struct Work {
    state: Option<SeatDoing>,
    task: Option<ListedTask>,
    gate: Option<Value>,
    link: Option<String>,
}

const NO_WORK: Work = Work {
    state: None,
    task: None,
    gate: None,
    link: None,
};

fn work(state: &ChannelState, handle: &str, tag: Option<&str>, now: i64) -> Work {
    let Some(mine) = agent_states(state, |_| true, now)
        .into_iter()
        .find(|a| a.name == handle)
    else {
        return NO_WORK;
    };
    let (doing, id) = match &mine.state {
        AgentDoing::Working { task } => (SeatDoing::Working, *task),
        AgentDoing::Waiting { task, .. } => (SeatDoing::Waiting, *task),
        AgentDoing::Idle => (SeatDoing::Idle, 0),
        AgentDoing::Away => return NO_WORK,
    };
    let gate = match agent_json(&mine).get("gate") {
        None | Some(Value::Null) => None,
        Some(g) => Some(g.clone()),
    };
    let task = (id != 0)
        .then(|| state.tasks.get(&id))
        .flatten()
        .map(|t| ListedTask {
            id: task_id(id),
            title: t.title.clone(),
        });
    let item = match &mine.state {
        AgentDoing::Waiting {
            gate: Gate::Decision { ask, .. },
            ..
        } => Some(OpenItem::Ask(*ask)),
        _ if task.is_some() => Some(OpenItem::Task(id)),
        _ => None,
    };
    Work {
        state: Some(doing),
        task,
        gate,
        link: tag.zip(item).map(|(tag, item)| open_link(tag, Some(item))),
    }
}

/// `listedSeats`: `states` holds each channel's state, `None` for one that didn't answer;
/// `tags` holds each channel's `kiwi://open` tag.
pub fn listed_seats(
    seats: &[BoundSeat],
    states: &HashMap<String, Option<ChannelState>>,
    tags: &HashMap<String, String>,
    now: i64,
) -> Vec<ListedSeat> {
    seats
        .iter()
        .map(|b| {
            let state = if b.running {
                states.get(&b.channel).and_then(Option::as_ref)
            } else {
                None
            };
            let role = state
                .and_then(|st| st.members.get(&b.handle))
                .and_then(|m| m.persona.as_ref())
                .map(|p| p.role);
            let w = state.map_or(NO_WORK, |st| {
                work(st, &b.handle, tags.get(&b.channel).map(String::as_str), now)
            });
            ListedSeat {
                channel: b.channel.clone(),
                handle: b.handle.clone(),
                folder: b.folder.clone(),
                harness: s(&b.seat, "harness").map(str::to_string),
                model: s(&b.seat, "model").map(str::to_string),
                pid: n(&b.seat, "pid"),
                session: s(&b.seat, "session").map(str::to_string),
                running: b.running,
                role,
                state: w.state,
                task: w.task,
                gate: w.gate,
                link: w.link,
                stale: b.running && state.is_none(),
            }
        })
        .collect()
}

fn doing(s: &ListedSeat) -> String {
    if !s.running {
        return "not running".into();
    }
    let Some(state) = s.state.filter(|_| !s.stale) else {
        return "running, its channel didn't say what it's doing".into();
    };
    let task = s.task.as_ref().map_or_else(
        || "a task".to_string(),
        |t| format!("{} \"{}\"", t.id, t.title),
    );
    match state {
        SeatDoing::Idle => "idle".into(),
        SeatDoing::Working => format!("working on {task}"),
        SeatDoing::Waiting => format!(
            "waiting on {task} for {}",
            s.gate
                .as_ref()
                .and_then(|g| g.get("text"))
                .and_then(Value::as_str)
                .unwrap_or("something")
        ),
    }
}

/// `seatListLines`.
pub fn seat_list_lines(seats: &[ListedSeat]) -> Vec<String> {
    seats
        .iter()
        .map(|s| {
            let pid = s
                .pid
                .filter(|p| *p != 0)
                .map(|p| format!(" (pid {p})"))
                .unwrap_or_default();
            format!("@{} in \"{}\"{pid}: {}", s.handle, s.channel, doing(s))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::fold::fold;
    use crate::state::types::Roster;
    use crate::wire::Message;
    use serde_json::json;

    const NOW: i64 = 10_000;
    const TAG: &str = "e36894ea0488c6867bdfaba3f4da6b9b";

    struct Channel {
        log: Vec<Message>,
    }

    impl Channel {
        fn new() -> Channel {
            Channel { log: Vec::new() }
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

        fn add(&mut self, owner: &str, title: &str) -> i64 {
            self.ev(
                "owl",
                json!({ "op": "task.add", "title": title, "owner": owner }),
            )
        }

        fn start(&mut self, from: &str, task: i64) {
            self.ev(
                from,
                json!({ "op": "task.update", "task": task, "state": "doing" }),
            );
        }

        fn state(&self) -> ChannelState {
            let roster: Roster = serde_json::from_value(json!([
                { "name": "jon", "pk": "pk-jon", "owner": true, "at": 0, "active": true, "kind": "human" },
                { "name": "owl", "pk": "pk-owl", "owner": false, "at": 1, "active": true, "kind": "agent", "role": "lead" },
                { "name": "win", "pk": "pk-win", "owner": false, "at": 2, "active": true, "kind": "agent" },
                { "name": "mac", "pk": "pk-mac", "owner": false, "at": 3, "active": true, "kind": "agent" },
            ]))
            .unwrap();
            fold(&self.log, &roster, NOW, None, None)
        }
    }

    fn seat(as_: &str, alias: &str, pid: i64) -> Value {
        json!({ "alias": alias, "as": as_, "harness": "claude", "session": format!("session-{as_}"), "pid": pid })
    }

    fn cfg() -> Map<String, Value> {
        let v = json!({
            "channels": {
                "here": { "roomId": "ab".repeat(16), "relay": "https://relay.example" },
                "there": { "roomId": "cd".repeat(16), "relay": "https://relay.example" },
            },
            "bindings": {
                "/home/dev/code/app": [seat("win", "here", 101), seat("mac", "here", 102)],
                "/home/dev/code/site": seat("owl", "there", 103),
                "/home/dev/code/gone": seat("zed", "closed", 104),
            },
        });
        v.as_object().unwrap().clone()
    }

    fn live(dead: &'static [i64]) -> impl Fn(&Record) -> bool {
        move |b: &Record| !n(b, "pid").is_some_and(|p| dead.contains(&p))
    }

    fn tags() -> HashMap<String, String> {
        HashMap::from([("here".to_string(), TAG.to_string())])
    }

    fn here(state: Option<ChannelState>) -> HashMap<String, Option<ChannelState>> {
        HashMap::from([("here".to_string(), state)])
    }

    fn json_of(s: &ListedSeat) -> Value {
        serde_json::to_value(s).unwrap()
    }

    // "come from every folder, with the folder and whether the session still runs; a seat of a
    // channel this computer left is out"
    #[test]
    fn seats_come_from_every_folder() {
        let seats = bound_seats(&cfg(), &live(&[102]));
        let got: Vec<(&str, &str, bool)> = seats
            .iter()
            .map(|s| (s.folder.as_str(), s.handle.as_str(), s.running))
            .collect();
        assert_eq!(
            got,
            [
                ("/home/dev/code/app", "win", true),
                ("/home/dev/code/app", "mac", false),
                ("/home/dev/code/site", "owl", true),
            ]
        );
    }

    // "a seat bound in two folders is listed once: the record that runs, else the newest"
    #[test]
    fn a_seat_bound_twice_is_listed_once() {
        let with_at = |as_: &str, pid: i64, at: i64| {
            let mut v = seat(as_, "here", pid);
            v["at"] = json!(at);
            v
        };
        let twice = json!({
            "channels": cfg()["channels"],
            "bindings": {
                "/home/dev/code": with_at("win", 201, 5),
                "/home/dev/code/app": [with_at("win", 202, 2), with_at("mac", 203, 1)],
                "/home/dev/code/old": with_at("mac", 204, 9),
            },
        });
        let seats = bound_seats(twice.as_object().unwrap(), &live(&[201, 203, 204]));
        let got: Vec<(&str, &str, Option<i64>, bool)> = seats
            .iter()
            .map(|s| {
                (
                    s.handle.as_str(),
                    s.folder.as_str(),
                    n(&s.seat, "pid"),
                    s.running,
                )
            })
            .collect();
        assert_eq!(
            got,
            [
                ("win", "/home/dev/code/app", Some(202), true),
                ("mac", "/home/dev/code/old", Some(204), false),
            ]
        );
    }

    // "working names the task and its title; idle names none"
    #[test]
    fn working_names_the_task_and_idle_none() {
        let mut c = Channel::new();
        let t = c.add("win", "ship the list");
        c.start("win", t);
        let out = listed_seats(
            &bound_seats(&cfg(), &live(&[])),
            &here(Some(c.state())),
            &tags(),
            NOW,
        );
        assert_eq!(
            json_of(&out[0]),
            json!({
                "channel": "here",
                "handle": "win",
                "folder": "/home/dev/code/app",
                "harness": "claude",
                "model": null,
                "pid": 101,
                "session": "session-win",
                "running": true,
                "role": null,
                "state": "working",
                "task": { "id": format!("T{t}"), "title": "ship the list" },
                "gate": null,
                "link": format!("kiwi://open/{TAG}?task=T{t}"),
                "stale": false,
            })
        );
        let mac = json_of(&out[1]);
        assert_eq!(
            (
                &mac["handle"],
                &mac["state"],
                &mac["task"],
                &mac["gate"],
                &mac["link"],
                &mac["stale"]
            ),
            (
                &json!("mac"),
                &json!("idle"),
                &Value::Null,
                &Value::Null,
                &Value::Null,
                &json!(false)
            )
        );
    }

    // "waiting on a person's decision carries the ask and who answers it"
    #[test]
    fn waiting_on_a_decision_carries_the_ask() {
        let mut c = Channel::new();
        let t = c.add("win", "pick a name");
        c.start("win", t);
        let ask = c.say(
            "win",
            "ask",
            "seat list or seats?",
            json!({ "to": ["jon"], "holds": [t] }),
        );
        let out = listed_seats(
            &bound_seats(&cfg(), &live(&[])),
            &here(Some(c.state())),
            &tags(),
            NOW,
        );
        let win = json_of(&out[0]);
        assert_eq!(win["state"], "waiting");
        assert_eq!(
            win["task"],
            json!({ "id": format!("T{t}"), "title": "pick a name" })
        );
        assert_eq!(win["gate"]["kind"], "decision");
        assert_eq!(win["gate"]["ask"], ask);
        assert_eq!(win["gate"]["by"], "jon");
        assert_eq!(win["link"], format!("kiwi://open/{TAG}?ask={ask}"));
        assert!(
            win["gate"]["text"]
                .as_str()
                .unwrap()
                .contains(&format!("#{ask}"))
        );
    }

    // "a running seat whose channel didn't answer is stale, with no state; one that isn't
    // running is neither"
    #[test]
    fn a_channel_that_didnt_answer_is_stale() {
        let out = listed_seats(
            &bound_seats(&cfg(), &live(&[102])),
            &here(None),
            &tags(),
            NOW,
        );
        let row = |i: usize| {
            let v = json_of(&out[i]);
            (
                v["handle"].clone(),
                v["channel"].clone(),
                v["running"].clone(),
                v["state"].clone(),
                v["task"].clone(),
                v["stale"].clone(),
            )
        };
        assert_eq!(
            row(0),
            (
                json!("win"),
                json!("here"),
                json!(true),
                Value::Null,
                Value::Null,
                json!(true)
            )
        );
        assert_eq!(
            row(1),
            (
                json!("mac"),
                json!("here"),
                json!(false),
                Value::Null,
                Value::Null,
                json!(false)
            )
        );
        assert_eq!(
            row(2),
            (
                json!("owl"),
                json!("there"),
                json!(true),
                Value::Null,
                Value::Null,
                json!(true)
            )
        );
    }

    // "a seat whose member left the channel has no state"
    #[test]
    fn a_seat_whose_member_left_has_no_state() {
        let mut c = Channel::new();
        c.say("owl", "msg", "hello", json!({}));
        let gone = json!({
            "channels": cfg()["channels"],
            "bindings": { "/home/dev/code/app": seat("zed", "here", 105) },
        });
        let out = listed_seats(
            &bound_seats(gone.as_object().unwrap(), &live(&[])),
            &here(Some(c.state())),
            &tags(),
            NOW,
        );
        let zed = json_of(&out[0]);
        assert_eq!(
            (
                &zed["handle"],
                &zed["running"],
                &zed["state"],
                &zed["stale"]
            ),
            (&json!("zed"), &json!(true), &Value::Null, &json!(false))
        );
    }

    // "nothing in the output but what the contract names: no key, no room id, no relay"
    #[test]
    fn only_the_contract_fields() {
        let c = Channel::new();
        let out = listed_seats(
            &bound_seats(&cfg(), &live(&[])),
            &here(Some(c.state())),
            &tags(),
            NOW,
        );
        let mut want = vec![
            "channel", "folder", "gate", "handle", "harness", "link", "model", "pid", "role",
            "running", "session", "stale", "state", "task",
        ];
        want.sort();
        for s in &out {
            let v = json_of(s);
            let mut keys: Vec<&str> = v.as_object().unwrap().keys().map(String::as_str).collect();
            keys.sort();
            assert_eq!(keys, want);
        }
        let text = serde_json::to_string(&out).unwrap();
        assert!(!text.contains("relay.example"));
        assert!(!text.contains(&"ab".repeat(16)));
    }

    // "say who, where, the process and what it's doing"
    #[test]
    fn the_lines_a_person_reads() {
        let mut c = Channel::new();
        let t = c.add("win", "ship the list");
        c.start("win", t);
        let lines = seat_list_lines(&listed_seats(
            &bound_seats(&cfg(), &live(&[103])),
            &here(Some(c.state())),
            &tags(),
            NOW,
        ));
        assert_eq!(
            lines,
            [
                format!("@win in \"here\" (pid 101): working on T{t} \"ship the list\""),
                "@mac in \"here\" (pid 102): idle".to_string(),
                "@owl in \"there\" (pid 103): not running".to_string(),
            ]
        );
    }
}
