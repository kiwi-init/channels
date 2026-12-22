use super::resolve;
use super::send::{Post, SendError, event_payload, random_b64};
use super::shown::round_of;
use super::state::{Session, View};
use crate::hooks::config as cfgf;
use crate::hooks::here;
use crate::hooks::seats;
use crate::hooks::snapshot;
use crate::store::{Store, now_ms};
use kiwi_core::room_rules::is_person;
use kiwi_core::state::assignments::{assignment_of, seen_by};
use kiwi_core::state::tasks::task_id;
use kiwi_core::state::types::{ChannelState, Task};
use kiwi_core::task_place::{TaskPlace, is_task_place};
use kiwi_core::wire::TaskState;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};

const RECORDS: &str = "holds";
const NUMBERED_OPS: [&str; 9] = [
    "task.update",
    "task.claim",
    "task.wait",
    "task.wait.end",
    "task.snapshot",
    "task.landed",
    "task.steps",
    "task.first",
    "task.delete",
];
const NOTE_FIELDS: [&str; 3] = ["op", "task", "note"];

#[derive(Clone, Debug)]
pub enum Caller {
    Command {
        env: Map<String, Value>,
        cwd: PathBuf,
        reads: Option<i64>,
    },
    Hook {
        session: Option<String>,
    },
    Loop,
}

impl Caller {
    pub fn of(c: &kiwi_ipc::CmdParams) -> Caller {
        let reads = c.env.get(kiwi_ipc::READS).and_then(Value::as_str);
        Caller::Command {
            env: c.env.clone(),
            cwd: c.cwd.clone(),
            reads: reads.and_then(|n| n.parse().ok()),
        }
    }
}

tokio::task_local! {
    static CALLER: Caller;
}

pub async fn called_by<F: Future>(caller: Caller, work: F) -> F::Output {
    CALLER.scope(caller, Box::pin(work)).await
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Stage {
    Asked { on: Option<i64> },
    Held { number: i64 },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Holder {
    session: Option<String>,
    hold: String,
    path: Option<String>,
    stage: Stage,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Left {
    number: i64,
    path: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Record {
    alias: String,
    sessions: Vec<String>,
    holder: Option<Holder>,
    left: Vec<Left>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Who {
    Session { id: String, serves: bool },
    Unknown,
    Loop,
}

impl Who {
    fn session(&self) -> Option<&str> {
        match self {
            Who::Session { id, .. } => Some(id),
            Who::Unknown | Who::Loop => None,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Next {
    Stamp(i64),
    Hold { id: String, on: i64 },
    Claim { id: String },
    Refuse(String),
}

fn rejected(t: impl Into<String>) -> SendError {
    SendError::Rejected(t.into())
}

fn owned_by(task: &Task, me: &str) -> bool {
    task.owner.as_deref() == Some(me)
}

fn free(task: &Task) -> bool {
    task.owner.as_deref().is_none_or(str::is_empty)
}

fn plain_note(ev: &Value) -> bool {
    ev["op"] == "task.update"
        && ev.get("note").is_some()
        && ev
            .as_object()
            .is_some_and(|e| e.keys().all(|k| NOTE_FIELDS.contains(&k.as_str())))
}

fn accepted_hold(view: &View, me: &str, hold: &str) -> Option<i64> {
    view.messages
        .iter()
        .find(|m| {
            m.from == me
                && m.ev
                    .as_ref()
                    .and_then(|e| e.get("hold"))
                    .and_then(Value::as_str)
                    == Some(hold)
                && !view.state.rejected.contains_key(&m.seq)
        })
        .map(|m| m.seq)
}

impl Record {
    fn held(&mut self, session: Option<&str>) {
        if let Some(s) = session
            && !self.sessions.iter().any(|x| x == s)
        {
            self.sessions.push(s.to_string());
        }
    }

    fn leave(&mut self, number: i64, path: Option<String>) {
        self.left.push(Left { number, path });
    }

    fn ask(&mut self, who: &Who, path: Option<String>, on: Option<i64>) -> String {
        let id = random_b64(16);
        self.holder = Some(Holder {
            session: who.session().map(str::to_string),
            hold: id.clone(),
            path,
            stage: Stage::Asked { on },
        });
        id
    }

    fn settle(&mut self, task: &Task, current: Option<i64>, accepted: Option<i64>) -> bool {
        let Some(holder) = self.holder.clone() else {
            return false;
        };
        let mine = task.assigned.as_ref().and_then(|a| a.hold.as_deref()) == Some(&holder.hold);
        match (holder.stage, current) {
            (Stage::Held { number }, Some(now)) if number == now => false,
            (Stage::Held { number }, _) => {
                self.holder = None;
                self.leave(number, holder.path);
                false
            }
            (Stage::Asked { .. }, Some(now)) if mine => {
                self.held(holder.session.as_deref());
                if let Some(h) = &mut self.holder {
                    h.stage = Stage::Held { number: now };
                }
                false
            }
            (Stage::Asked { .. }, _) if accepted.is_some() => {
                self.held(holder.session.as_deref());
                self.holder = None;
                if let Some(number) = accepted {
                    self.leave(number, holder.path);
                }
                true
            }
            (Stage::Asked { on }, now) if on.is_some() && on != now => {
                self.holder = None;
                true
            }
            (Stage::Asked { .. }, _) => false,
        }
    }
}

fn with_whom(task: &Task, numbered: i64) -> String {
    let id = task_id(task.id);
    match task.owner.as_deref().filter(|o| !o.is_empty()) {
        Some(o) => format!(
            "{id} is with {o} since #{}",
            task.assigned.as_ref().map_or(numbered, |a| a.since)
        ),
        None => format!("{id} is with nobody now"),
    }
}

struct Ask<'a> {
    task: &'a Task,
    numbered: i64,
    me: &'a str,
    computer: &'a str,
    op: &'a str,
    path: Option<String>,
    accepted: Option<i64>,
    read: Result<(), String>,
}

fn next(record: &mut Record, ask: Ask, who: &Who) -> Next {
    let Ask { task, numbered, .. } = ask;
    let id = task_id(task.id);
    let current = assignment_of(Some(numbered), task).filter(|_| owned_by(task, ask.me));
    if record.settle(task, current, ask.accepted) {
        return Next::Refuse(format!(
            "{}: it moved on before this session had it, so nothing was sent",
            with_whom(task, numbered)
        ));
    }
    if let (Some(now), Some(holder)) = (current, record.holder.clone())
        && matches!(holder.stage, Stage::Held { .. })
    {
        let binds = ask.read.is_ok()
            && holder.session.is_none()
            && matches!(who, Who::Session { id, serves: true } if !record.sessions.contains(id));
        if binds {
            let session = who.session().map(str::to_string);
            record.held(session.as_deref());
            if let Some(h) = &mut record.holder {
                h.session = session;
            }
        }
        if binds || (*who != Who::Unknown && holder.session.as_deref() == who.session()) {
            return Next::Stamp(now);
        }
    }
    if ask.op == "task.snapshot" {
        return Next::Refuse(format!("{id} is held by another session"));
    }
    match who {
        Who::Unknown => {
            return Next::Refuse(format!(
                "this command doesn't say which agent session it comes from, and {id} only takes work from the session that holds it: run it from the agent's own session"
            ));
        }
        Who::Session { id: s, .. } if record.sessions.contains(s) => {
            return Next::Refuse(format!(
                "{}, and this session held it before: start a new session to work on it again",
                with_whom(task, numbered)
            ));
        }
        Who::Session { serves: false, .. } => {
            return Next::Refuse(format!(
                "this session doesn't serve as {}, so it can't take {id}",
                ask.me
            ));
        }
        Who::Loop if ask.op != "task.claim" => {
            return Next::Refuse(format!("{id} is held by a session, not by the loop"));
        }
        Who::Session { .. } | Who::Loop => {}
    }
    let pending = record
        .holder
        .as_ref()
        .filter(|h| {
            h.session.as_deref() == who.session() && h.stage == (Stage::Asked { on: current })
        })
        .map(|h| h.hold.clone());
    let Some(on) = current else {
        let id = pending.unwrap_or_else(|| record.ask(who, ask.path, None));
        return Next::Claim { id };
    };
    if record.holder.is_none()
        && let Some(held) = task.assigned.as_ref().filter(|a| a.hold.is_some())
        && held.place.as_ref().map(|p| p.computer.as_str()) != Some(ask.computer)
    {
        let computer = held
            .place
            .as_ref()
            .map_or("another computer", |p| &p.computer);
        return Next::Refuse(format!(
            "{id} is held by {}'s session on {computer}: ask the lead to assign it again to move it here",
            ask.me
        ));
    }
    if let Err(why) = ask.read {
        return Next::Refuse(why);
    }
    if let Some(Holder {
        stage: Stage::Held { number },
        path,
        ..
    }) = record.holder.clone()
    {
        record.leave(number, path);
    }
    let id = pending.unwrap_or_else(|| record.ask(who, ask.path, Some(on)));
    Next::Hold { id, on }
}

fn speaks(holder: &Holder, who: &Who, current: i64) -> bool {
    let same = match who {
        Who::Session { id, .. } => holder.session.as_deref() == Some(id),
        Who::Loop => holder.session.is_none(),
        Who::Unknown => false,
    };
    same && holder.stage == (Stage::Held { number: current })
}

fn started_at() -> Option<i64> {
    CALLER
        .try_with(|c| match c {
            Caller::Command { reads, .. } => *reads,
            Caller::Hook { .. } | Caller::Loop => Some(i64::MAX),
        })
        .ok()
        .flatten()
}

pub(super) fn gives_a_task(ev: &Value) -> bool {
    match ev["op"].as_str() {
        Some("task.add" | "task.claim") => true,
        Some("task.update") => ev.get("owner").is_some(),
        _ => false,
    }
}

fn judges(ev: &Value) -> bool {
    ev["op"] == "task.update"
        && matches!(ev["state"].as_str(), Some("done" | "landing"))
        && ev.get("close").is_none()
        && ev.get("round").is_none()
}

fn undated(task: i64) -> SendError {
    let id = task_id(task);
    rejected(format!(
        "this command doesn't say what its session had read when it was started, so nothing was sent: update the `kiwi` command if it's older than the running daemon, read {id} with `kiwi task show {id}`, then run it again"
    ))
}

fn reread(what: &str, task: i64) -> SendError {
    let id = task_id(task);
    rejected(format!(
        "{what}. This session hasn't read it since, so nothing was sent: read it with `kiwi task show {id}`, then decide again"
    ))
}

async fn who_calls(home: &Path, alias: &str, me: &str) -> (Who, Option<PathBuf>) {
    let (env, cwd) = match CALLER.try_with(Clone::clone) {
        Ok(Caller::Command { env, cwd, .. }) => (env, cwd),
        Ok(Caller::Hook { session: Some(id) }) => return (Who::Session { id, serves: true }, None),
        Ok(Caller::Loop) => return (Who::Loop, None),
        Ok(Caller::Hook { session: None }) | Err(_) => return (Who::Unknown, None),
    };
    let (home, alias, me) = (home.to_path_buf(), alias.to_string(), me.to_string());
    let who = crate::codex_queue::on_blocking_pool(move || {
        let id = resolve::session_in(&env)
            .or_else(|| seats::token_key(&env).map(|k| format!("seat-{k}")));
        match (id, cfgf::load(&home)) {
            (Some(id), Ok(cfg)) => {
                let serves = seats::serves(&cfg, &alias, &me, &id, &env);
                Who::Session { id, serves }
            }
            _ => Who::Unknown,
        }
    })
    .await
    .unwrap_or(Who::Unknown);
    (who, Some(cwd))
}

async fn place_at(cwd: Option<&Path>) -> Option<TaskPlace> {
    let tree = snapshot::tree_at(&cwd?.to_string_lossy()).await?;
    let place = TaskPlace {
        computer: here::hostname(),
        path: tree.path,
        branch: tree.branch,
        head: tree.head,
    };
    serde_json::to_value(&place)
        .is_ok_and(|v| is_task_place(&v))
        .then_some(place)
}

impl Session {
    fn hold_key(&self, task: i64) -> String {
        format!("{}/{}/{task}", self.access.room, self.me())
    }

    fn hold_record(&self, store: &Store, task: i64) -> Result<Record, SendError> {
        let unread = |why: String| {
            rejected(format!(
                "couldn't read which session holds {} ({why}): nothing was sent",
                task_id(task)
            ))
        };
        match store.doc(RECORDS, &self.hold_key(task)) {
            Ok(None) => Ok(Record::default()),
            Ok(Some(v)) => serde_json::from_value(v).map_err(|e| unread(e.to_string())),
            Err(e) => Err(unread(e.to_string())),
        }
    }

    fn keep_hold(&self, store: &Store, task: i64, record: &Record) -> Result<(), SendError> {
        let record = Record {
            alias: self.alias.clone(),
            ..record.clone()
        };
        serde_json::to_value(record)
            .map_err(|e| e.to_string())
            .and_then(|v| {
                store
                    .put_doc(RECORDS, &self.hold_key(task), &v)
                    .map_err(|e| e.to_string())
            })
            .map_err(|e| {
                rejected(format!(
                    "couldn't save which session holds {} ({e}): nothing was sent",
                    task_id(task)
                ))
            })
    }

    pub(super) async fn numbered(
        &mut self,
        store: &Store,
        mut ev: Value,
    ) -> Result<Value, SendError> {
        let op = ev["op"].as_str().unwrap_or("").to_string();
        let Some(id) = ev["task"]
            .as_i64()
            .filter(|_| NUMBERED_OPS.contains(&op.as_str()))
        else {
            return Ok(ev);
        };
        let view = self.state(store, crate::store::now_ms()).await?;
        let me = self.me().to_string();
        let (Some(numbered), Some(task)) = (view.state.numbered, view.state.tasks.get(&id)) else {
            return Ok(ev);
        };
        if view.state.members.get(&me).is_some_and(is_person) || ev.get("on").is_some() {
            return Ok(ev);
        }
        if owned_by(task, &me) && (plain_note(&ev) || task.state == TaskState::Done) {
            if let Some(on) = self.speaks_on(store, &view.state, Some(id)).await {
                ev["on"] = json!(on);
            }
            return Ok(ev);
        }
        if !owned_by(task, &me) {
            if op == "task.snapshot" {
                return Ok(ev);
            }
            ev = self.seen(store, numbered, task, ev).await?;
            if op != "task.claim" || !free(task) {
                return Ok(ev);
            }
        }
        let mut record = self.hold_record(store, id)?;
        let before = record.clone();
        let (who, cwd) = who_calls(&self.home, &self.alias, &me).await;
        let place = place_at(cwd.as_deref()).await;
        let read = match (&who, self.started(store)) {
            (Who::Session { id: session, .. }, Some(started))
                if !self
                    .looks(store, session)
                    .saw_number(numbered, task, started) =>
            {
                Err(reread(&with_whom(task, numbered), id).text())
            }
            (Who::Session { .. }, None) => Err(undated(id).text()),
            _ => Ok(()),
        };
        let ask = Ask {
            read,
            task,
            numbered,
            me: &me,
            computer: &here::hostname(),
            op: &op,
            path: place.as_ref().map(|p| p.path.clone()),
            accepted: record
                .holder
                .as_ref()
                .and_then(|h| accepted_hold(&view, &me, &h.hold)),
        };
        let step = next(&mut record, ask, &who);
        if record != before {
            self.keep_hold(store, id, &record)?;
        }
        let on = match step {
            Next::Refuse(why) => return Err(rejected(why)),
            Next::Stamp(on) => on,
            Next::Claim { id: hold } => {
                ev["hold"] = json!(hold);
                if let Some(p) = place {
                    ev["place"] = json!(p);
                }
                return Ok(ev);
            }
            Next::Hold { id: hold, on } => {
                self.take_hold(store, id, record, &hold, on, place).await?
            }
        };
        ev["on"] = json!(on);
        Ok(ev)
    }

    pub(super) async fn calling_session(&self) -> Option<String> {
        let (who, _) = who_calls(&self.home, &self.alias, self.me()).await;
        who.session().map(str::to_string)
    }

    fn started(&self, store: &Store) -> Option<i64> {
        started_at().filter(|n| *n == i64::MAX || *n <= self.reads_kept(store))
    }

    async fn seen(
        &self,
        store: &Store,
        numbered: i64,
        task: &Task,
        mut ev: Value,
    ) -> Result<Value, SendError> {
        let note = plain_note(&ev);
        let (who, _) = who_calls(&self.home, &self.alias, self.me()).await;
        let looks = match &who {
            Who::Loop => None,
            Who::Session { id, .. } => Some(self.looks(store, id)),
            Who::Unknown if note => return Ok(ev),
            Who::Unknown => {
                return Err(rejected(format!(
                    "this command doesn't say which agent session it comes from, so Kiwi can't tell what that session last read of {}: run it from the agent's own session",
                    task_id(task.id)
                )));
            }
        };
        let Some(started) = self.started(store) else {
            return match note {
                true => Ok(ev),
                false => Err(undated(task.id)),
            };
        };
        if looks
            .as_ref()
            .is_some_and(|l| !l.saw(numbered, task, started))
        {
            return match note {
                true => Ok(ev),
                false => Err(reread(&with_whom(task, numbered), task.id)),
            };
        }
        ev["seen"] = json!(seen_by(numbered, task));
        let open = round_of(task);
        if judges(&ev) && (open.is_some() || task.review.is_some()) {
            let read = match &looks {
                Some(l) => l.round(task.id, started),
                None => open.clone(),
            };
            let Some(round) = read.filter(|r| Some(r) == open.as_ref()) else {
                let id = task_id(task.id);
                let what = match open {
                    Some(r) => format!(
                        "round {} of {id} is open at {}",
                        r.n,
                        r.at.as_deref().unwrap_or("no commit")
                    ),
                    None => format!("{id} has no review round open"),
                };
                return Err(reread(&what, task.id));
            };
            ev["round"] = json!(round.n);
            if let Some(at) = round.at {
                ev["at"] = json!(at);
            }
        }
        Ok(ev)
    }

    pub(super) async fn speaks_on(
        &self,
        store: &Store,
        state: &ChannelState,
        about: Option<i64>,
    ) -> Option<i64> {
        let task = state.tasks.get(&about?)?;
        let me = self.me();
        let current = assignment_of(state.numbered, task).filter(|_| owned_by(task, me))?;
        let mut record = self.hold_record(store, task.id).ok()?;
        if matches!(record.holder.as_ref()?.stage, Stage::Asked { .. }) {
            record.settle(task, Some(current), None);
            let held = record.holder.as_ref()?.stage == (Stage::Held { number: current });
            if !held || self.keep_hold(store, task.id, &record).is_err() {
                return None;
            }
        }
        let holder = record.holder?;
        let (who, _) = who_calls(&self.home, &self.alias, me).await;
        speaks(&holder, &who, current).then_some(current)
    }

    async fn take_hold(
        &mut self,
        store: &Store,
        task: i64,
        mut record: Record,
        hold: &str,
        on: i64,
        place: Option<TaskPlace>,
    ) -> Result<i64, SendError> {
        let mut ev = json!({ "op": "task.hold", "task": task, "on": on, "hold": hold });
        if let Some(p) = place {
            ev["place"] = json!(p);
        }
        let body = format!("a session took {}", task_id(task));
        let payload = event_payload(self.me(), ev, &body, &[], None, crate::store::now_ms());
        let seq = self.send(store, payload, &Post::default()).await?;
        let state = match self.confirm(store, seq).await {
            Ok(state) => state,
            Err(SendError::Rejected(why)) => {
                record.holder = None;
                self.keep_hold(store, task, &record)?;
                return Err(SendError::Rejected(why));
            }
            Err(e) => return Err(e),
        };
        let me = self.me().to_string();
        let Some(t) = state.tasks.get(&task) else {
            return Err(rejected(format!("no task {}", task_id(task))));
        };
        let current = assignment_of(state.numbered, t).filter(|_| owned_by(t, &me));
        record.settle(t, current, Some(seq));
        self.keep_hold(store, task, &record)?;
        match record.holder {
            Some(Holder {
                stage: Stage::Held { number },
                ..
            }) => Ok(number),
            _ => Err(rejected(format!(
                "{}: it moved on before this command, so nothing else was sent",
                with_whom(t, on)
            ))),
        }
    }

    pub async fn save_left_work(&mut self, store: &Store) {
        let prefix = format!("{}/{}/", self.access.room, self.me());
        let open: Vec<(i64, Record)> = store
            .doc_keys(RECORDS)
            .unwrap_or_default()
            .iter()
            .filter_map(|k| k.strip_prefix(&prefix)?.parse().ok())
            .filter_map(|t| Some((t, self.hold_record(store, t).ok()?)))
            .filter(|(_, r)| r.holder.is_some() || !r.left.is_empty())
            .collect();
        if open.is_empty() {
            return;
        }
        let Ok(view) = self.state(store, crate::store::now_ms()).await else {
            return;
        };
        let me = self.me().to_string();
        for (id, mut record) in open {
            let before = record.clone();
            match view.state.tasks.get(&id) {
                Some(task) if view.state.numbered.is_some() => {
                    let current =
                        assignment_of(view.state.numbered, task).filter(|_| owned_by(task, &me));
                    let accepted = record
                        .holder
                        .as_ref()
                        .and_then(|h| accepted_hold(&view, &me, &h.hold));
                    record.settle(task, current, accepted);
                    let mut kept = vec![];
                    for left in std::mem::take(&mut record.left) {
                        if !self.save_left(store, task, &left).await {
                            kept.push(left);
                        }
                    }
                    record.left = kept;
                }
                _ => {
                    record.holder = None;
                    record.left.clear();
                }
            }
            if record != before {
                let _ = self.keep_hold(store, id, &record);
            }
        }
    }

    async fn save_left(&mut self, store: &Store, task: &Task, left: &Left) -> bool {
        let past = task
            .past
            .iter()
            .flatten()
            .find(|p| p.seq == left.number && p.owner == self.me() && p.late.is_none());
        let Some(past) = past else { return true };
        let path = past
            .snapshot
            .as_ref()
            .map(|s| s.path.clone())
            .or_else(|| left.path.clone());
        let Some(path) = path.filter(|p| Path::new(p).is_dir()) else {
            return true;
        };
        let Some(facts) = snapshot::facts_at(&path).await else {
            return false;
        };
        let name = format!("refs/kiwi/left/{}-{}", task_id(task.id), left.number);
        if !snapshot::mark(&path, &name, &facts.head).await {
            return false;
        }
        if past
            .snapshot
            .as_ref()
            .is_some_and(|old| snapshot::same_as(old, &facts))
            || task.state == TaskState::Done
        {
            return true;
        }
        let mut ev = snapshot::event_of(task.id, &facts);
        ev["on"] = json!(left.number);
        let body = format!("{}: the work left in {path}", task_id(task.id));
        let payload = event_payload(self.me(), ev, &body, &[], None, crate::store::now_ms());
        self.send(store, payload, &Post::default()).await.is_ok()
    }
}

pub fn seats_with_open_holds(store: &Store) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = store
        .doc_keys(RECORDS)
        .unwrap_or_default()
        .iter()
        .filter_map(|key| {
            let record: Record = serde_json::from_value(store.doc(RECORDS, key).ok()??).ok()?;
            let me = key.rsplit('/').nth(1)?.to_string();
            (record.holder.is_some() || !record.left.is_empty()).then_some((record.alias, me))
        })
        .collect();
    out.sort();
    out.dedup();
    out
}

#[cfg(test)]
#[path = "holds_tests.rs"]
mod tests;
