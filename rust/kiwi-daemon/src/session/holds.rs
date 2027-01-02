use super::person_decides::Asked;
use super::resolve;
use super::send::{Post, SendError, event_payload, random_b64};
use super::shown::Looked;
use super::shown::round_of;
use super::shown::{Looks, Started, UnknownStart};
use super::state::{Session, View};
use crate::hooks::config as cfgf;
use crate::hooks::here;
use crate::hooks::procs;
use crate::hooks::seats;
use crate::hooks::snapshot;
use crate::store::Store;
use kiwi_core::membership::inline_text;
use kiwi_core::room_rules::is_person;
use kiwi_core::state::asks::put_to;
use kiwi_core::state::assignments::{
    PAST_ASSIGNMENTS_KEPT, assignment_of, decides, ends, landing_step, seen_by,
};
use kiwi_core::state::fold::Ev;
use kiwi_core::state::tasks::{lander_of, task_id};
use kiwi_core::state::types::{ChannelState, LandingStep, StepEnd, StepProgress, Task};
use kiwi_core::steps::{current_step, landed_step_refusal, step_by_id, step_text};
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
const SESSION: &str = "This session hasn't";
const WORDS_SHOWN: i64 = 80;
const NOTE_FIELDS: [&str; 3] = ["op", "task", "note"];

#[derive(Clone, Debug)]
pub enum Caller {
    Command {
        env: Map<String, Value>,
        cwd: PathBuf,
        reads: Option<String>,
        stated: Option<String>,
        asked: Asked,
        looked: Looked,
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
            reads: reads.map(str::to_string),
            stated: c
                .args
                .get("seen")
                .and_then(Value::as_str)
                .map(str::to_string),
            asked: Asked::default(),
            looked: Looked::default(),
        }
    }

    pub(crate) fn looked(&self) -> Option<&Looked> {
        match self {
            Caller::Command { looked, .. } => Some(looked),
            Caller::Hook { .. } | Caller::Loop => None,
        }
    }

    pub(super) fn stated(&self) -> Option<&str> {
        match self {
            Caller::Command { stated, .. } => stated.as_deref(),
            Caller::Hook { .. } | Caller::Loop => None,
        }
    }

    pub(super) fn terminal(&self) -> Option<String> {
        let Caller::Command { env, .. } = self else {
            return None;
        };
        let terminal = env.get(kiwi_ipc::TERMINAL)?.as_str()?;
        Some(format!("terminal {terminal}"))
    }

    pub fn question(&self) -> Option<kiwi_ipc::Question> {
        match self {
            Caller::Command { asked, .. } => asked.take(),
            Caller::Hook { .. } | Caller::Loop => None,
        }
    }
}

tokio::task_local! {
    static CALLER: Caller;
}

pub(super) fn caller() -> Option<Caller> {
    CALLER.try_with(Clone::clone).ok()
}

pub async fn called_by<F: Future>(caller: Caller, work: F) -> F::Output {
    CALLER.scope(caller, Box::pin(work)).await
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Holder {
    session: Option<String>,
    hold: String,
    path: Option<String>,
    number: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Attempt {
    session: Option<String>,
    hold: String,
    path: Option<String>,
    on: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Left {
    number: i64,
    session: Option<String>,
    path: Option<String>,
    saved: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Record {
    sessions: Vec<String>,
    holder: Option<Holder>,
    asked: Vec<Attempt>,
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

    fn leave(&mut self, holder: Holder) {
        self.left.push(Left {
            number: holder.number,
            session: holder.session,
            path: holder.path,
            saved: false,
        });
        let over = self.left.len().saturating_sub(PAST_ASSIGNMENTS_KEPT);
        self.left.drain(..over);
    }

    fn ask(&mut self, who: &Who, path: Option<String>, on: Option<i64>) -> String {
        let hold = random_b64(16);
        self.asked.push(Attempt {
            session: who.session().map(str::to_string),
            hold: hold.clone(),
            path,
            on,
        });
        hold
    }

    fn accept(&mut self, number: i64, attempt: Attempt) {
        self.held(attempt.session.as_deref());
        let before = self.holder.replace(Holder {
            session: attempt.session,
            hold: attempt.hold,
            path: attempt.path,
            number,
        });
        if let Some(before) = before {
            self.leave(before);
        }
    }

    fn close(&mut self, accepted: impl Fn(&str) -> Option<i64>) {
        for attempt in std::mem::take(&mut self.asked) {
            if let Some(number) = accepted(&attempt.hold) {
                self.accept(number, attempt);
            }
        }
        if let Some(holder) = self.holder.take() {
            self.leave(holder);
        }
    }

    fn settle(
        &mut self,
        task: &Task,
        current: Option<i64>,
        accepted: impl Fn(&str) -> Option<i64>,
    ) -> Vec<Attempt> {
        let shown = shown_hold(task);
        let mut lost = Vec::new();
        for attempt in std::mem::take(&mut self.asked) {
            let taken = current.filter(|_| shown == Some(&attempt.hold));
            if let Some(number) = taken.or_else(|| accepted(&attempt.hold)) {
                self.accept(number, attempt.clone());
                if taken.is_none() {
                    lost.push(attempt);
                }
            } else if attempt.on == current {
                self.asked.push(attempt);
            } else if attempt.on.is_some() {
                lost.push(attempt);
            }
        }
        if let Some(holder) = self.holder.take_if(|h| Some(h.number) != current) {
            self.leave(holder);
        }
        lost
    }

    fn holding(&self, task: &Task, current: i64) -> Option<Option<&str>> {
        let shown = shown_hold(task);
        let won = self.asked.iter().find(|a| shown == Some(&a.hold));
        let held = self.holder.as_ref().filter(|h| h.number == current);
        won.map(|a| &a.session)
            .or(held.map(|h| &h.session))
            .map(Option::as_deref)
    }
}

fn shown_hold(task: &Task) -> Option<&str> {
    task.assigned.as_ref()?.hold.as_deref()
}

pub(super) fn with_whom(task: &Task, numbered: i64) -> String {
    let id = task_id(task.id);
    match task.owner.as_deref().filter(|o| !o.is_empty()) {
        Some(o) => format!(
            "{id} is with {o} since #{}",
            task.assigned.as_ref().map_or(numbered, |a| a.since)
        ),
        None => format!("{id} is with nobody now"),
    }
}

fn ref_part(alias: &str, room: &str) -> String {
    let clean = |s: &str| -> String {
        s.chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
            .collect()
    };
    let room: String = room.chars().take(8).collect();
    format!("{}-{}", clean(alias), clean(&room))
}

struct Ask<'a, F> {
    task: &'a Task,
    numbered: i64,
    me: &'a str,
    computer: &'a str,
    op: &'a str,
    path: Option<String>,
    accepted: F,
}

fn next<F: Fn(&str) -> Option<i64>>(record: &mut Record, ask: Ask<F>, who: &Who) -> Next {
    let Ask { task, numbered, .. } = ask;
    let id = task_id(task.id);
    let current = assignment_of(Some(numbered), task).filter(|_| owned_by(task, ask.me));
    let lost = record.settle(task, current, ask.accepted);
    if lost.iter().any(|a| a.session.as_deref() == who.session()) {
        return Next::Refuse(format!(
            "{}: it moved on before this session had it, so nothing was sent",
            with_whom(task, numbered)
        ));
    }
    if let (Some(now), Some(holder)) = (current, record.holder.clone()) {
        let binds = ask.op != "task.snapshot"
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
            if let Some(h) = record.holder.as_mut().filter(|h| h.path.is_none()) {
                h.path = ask.path;
            }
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
        .asked
        .iter()
        .find(|a| a.session.as_deref() == who.session() && a.on == current)
        .map(|a| a.hold.clone());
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
            "{id} is held by {me}'s session on {computer}. To move it here, the lead first frees it with `kiwi task drop {id}`, then gives it to {me} again",
            me = ask.me
        ));
    }
    let id = pending.unwrap_or_else(|| record.ask(who, ask.path, Some(on)));
    Next::Hold { id, on }
}

fn speaks(holding: Option<&str>, who: &Who) -> bool {
    match who {
        Who::Session { id, .. } => holding == Some(id),
        Who::Loop => holding.is_none(),
        Who::Unknown => false,
    }
}

pub(super) fn started(store: &Store) -> Started {
    CALLER
        .try_with(|c| match c {
            Caller::Command { reads, .. } => store.reads.started(reads.as_deref()),
            Caller::Hook { .. } | Caller::Loop => store.reads.now(),
        })
        .unwrap_or(Started::Unknown(UnknownStart::Unsaid))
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

enum Known {
    Now,
    Read { looks: Looks, reads: i64 },
    Nothing,
}

impl Known {
    fn printed(&self, task: i64) -> bool {
        match self {
            Known::Read { looks, .. } => looks.printed(task),
            Known::Now | Known::Nothing => true,
        }
    }
}

fn seen(numbered: i64, task: &Task, mut ev: Value, known: &Known) -> Result<Value, SendError> {
    let open = round_of(task);
    let read = match known {
        Known::Nothing => return Ok(ev),
        Known::Now => open.clone(),
        Known::Read { looks, reads } => looks.round(task.id, *reads),
    };
    let printed = known.printed(task.id);
    ev["seen"] = json!(seen_by(numbered, task));
    if !judges(&ev) || (open.is_none() && task.review.is_none()) {
        return Ok(ev);
    }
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
        return Err(reread(SESSION, &what, task.id, printed));
    };
    ev["round"] = json!(round.n);
    if let Some(at) = round.at {
        ev["at"] = json!(at);
    }
    Ok(ev)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SaidFor {
    ThisStep,
    EndedStep,
}

fn at_step(task: &Task, mut ev: Value, known: &Known) -> Result<Value, SendError> {
    if !ends(&Ev(&ev)) {
        return Ok(ev);
    }
    let open = landing_step(task);
    let shown = match known {
        Known::Nothing => return Ok(ev),
        Known::Now => open.map(|s| s.id.as_str()),
        Known::Read { looks, reads } => looks.landing_shown(task.id, *reads).flatten(),
    };
    let printed = known.printed(task.id);
    if shown != open.map(|s| s.id.as_str()) {
        let id = task_id(task.id);
        let what = match open {
            Some(step) => format!("{id} is at step {} now", words_of(step)),
            None => format!("{id} has no landing step open now"),
        };
        return Err(reread(SESSION, &what, task.id, printed));
    }
    if let Some(step) = shown {
        ev["step"] = json!(step);
    }
    Ok(ev)
}

pub(super) fn words_of(step: &LandingStep) -> String {
    step_text(&step.id, &inline_text(&step.words, WORDS_SHOWN))
}

fn ended_by(step: &LandingStep) -> Option<(&str, bool)> {
    let StepProgress::Ended { end } = &step.progress else {
        return None;
    };
    Some(match end {
        StepEnd::Said { by, .. } => (by, true),
        StepEnd::Detected { by, .. } | StepEnd::Skipped { by, .. } | StepEnd::Landed { by, .. } => {
            (by, false)
        }
    })
}

pub(super) fn unknown_start(start: UnknownStart, home: &Path, task: i64) -> SendError {
    let id = task_id(task);
    rejected(match start {
        UnknownStart::BeforeRestart => format!(
            "Kiwi restarted since this session read {id}, so nothing was sent: read it with `kiwi task show {id}`, then decide again"
        ),
        UnknownStart::Unreadable => format!(
            "`kiwi` can't read {} here, so it can't tell what this session had read of {id}, and nothing was sent: reading {id} again won't help until `kiwi` may read that file",
            kiwi_ipc::reads_path(home).display()
        ),
        UnknownStart::Unsaid => format!(
            "this command doesn't say what this session had read when it was started, so nothing was sent: update the `kiwi` command if it's older than the running daemon, read {id} with `kiwi task show {id}`, then run it again"
        ),
    })
}

pub(super) fn never_printed(task: i64) -> String {
    format!(
        "Kiwi never heard that {} was printed here, so it doesn't count as read. This `kiwi` command is older than the running daemon, or its output was cut off: update `kiwi` first",
        task_id(task)
    )
}

pub(super) fn reread(who: &str, what: &str, task: i64, printed: bool) -> SendError {
    let id = task_id(task);
    if !printed {
        return rejected(format!(
            "{what}, and nothing was sent. {}, then read {id} with `kiwi task show {id}` and decide again",
            never_printed(task)
        ));
    }
    rejected(format!(
        "{what}. {who} read it since, so nothing was sent: read it with `kiwi task show {id}`, then decide again"
    ))
}

pub(super) async fn agent_calls() -> bool {
    let Some(Caller::Command { env, .. }) = caller() else {
        return false;
    };
    crate::codex_queue::on_blocking_pool(move || resolve::agent_in(&env))
        .await
        .unwrap_or(true)
}

fn by_hand_only(me: &str, what: &str) -> SendError {
    rejected(format!(
        "an agent runs this command, and only {me} {what} here, so nothing was sent: {me} does it in their own terminal or in the app"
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
        let stated = caller().is_some_and(|c| c.stated().is_some());
        if self.numbering == Some(None) && !stated {
            return Ok(ev);
        }
        let view = self.state(store, crate::store::now_ms()).await?;
        let me = self.me().to_string();
        let (Some(numbered), Some(task)) = (view.state.numbered, view.state.tasks.get(&id)) else {
            if stated {
                return Err(rejected(format!(
                    "this channel doesn't number its assignments now, so what `--seen` names can't be checked and nothing was sent: read {id} with `kiwi task show {id}`, then decide again without it",
                    id = task_id(id)
                )));
            }
            return Ok(ev);
        };
        if ev.get("on").is_some() || ev.get("seen").is_some() {
            return Ok(ev);
        }
        if self.person {
            if !stated && !decides(&Ev(&ev)) {
                return Ok(ev);
            }
            if agent_calls().await {
                return Err(by_hand_only(&me, "decides"));
            }
            return self.person_decides(store, &view.state, numbered, task, ev);
        }
        if stated {
            return Err(rejected(format!(
                "`--seen` is for what a person decides: read {id} with `kiwi task show {id}`, then run this without it",
                id = task_id(id)
            )));
        }
        let (who, cwd) = who_calls(&self.home, &self.alias, &me).await;
        let known = self.known(store, &who, numbered, task, &ev)?;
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
            ev = seen(numbered, task, ev, &known)?;
            if op != "task.claim" || !free(task) {
                return at_step(task, ev, &known);
            }
        }
        ev = at_step(task, ev, &known)?;
        let mut record = self.hold_record(store, id)?;
        let before = record.clone();
        let place = place_at(cwd.as_deref()).await;
        let ask = Ask {
            task,
            numbered,
            me: &me,
            computer: &here::hostname(),
            op: &op,
            path: place.as_ref().map(|p| p.path.clone()),
            accepted: |hold: &str| accepted_hold(&view, &me, hold),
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
                let number = self.take_hold(store, id, record, &hold, on, place).await?;
                if let Some(session) = who.session() {
                    self.knows(store, session, number);
                }
                number
            }
        };
        ev["on"] = json!(on);
        Ok(ev)
    }

    pub async fn ends_by_hand(&self, state: &ChannelState, what: &str) -> Result<(), SendError> {
        let me = self.me();
        if state.members.get(me).is_some_and(is_person) && agent_calls().await {
            return Err(by_hand_only(me, what));
        }
        Ok(())
    }

    pub(super) async fn answers_by_hand(
        &self,
        state: &ChannelState,
        re: &[i64],
    ) -> Result<(), SendError> {
        match put_to(state, self.me(), re) {
            Some(ask) => self.ends_by_hand(state, &format!("answers #{ask}")).await,
            None => Ok(()),
        }
    }

    pub(super) async fn calling_session(&self) -> Option<String> {
        if self.person {
            let terminal = caller()?.terminal()?;
            return (!agent_calls().await).then_some(terminal);
        }
        let (who, _) = who_calls(&self.home, &self.alias, self.me()).await;
        who.session().map(str::to_string)
    }

    pub(super) async fn step_to_end(
        &self,
        store: &Store,
        numbered: Option<i64>,
        task: &Task,
        said: Option<&str>,
        again: impl Fn(&str, SaidFor) -> String,
    ) -> Result<String, SendError> {
        let id = task_id(task.id);
        let steps = task.steps.as_deref();
        let open = current_step(steps);
        let none_left = || rejected(format!("{id} has no step left to end"));
        if self.person {
            let step = said.or_else(|| open.map(|s| s.id.as_str()));
            return step.map(str::to_string).ok_or_else(none_left);
        }
        let mut printed = true;
        let read = match said {
            Some(_) => None,
            None => {
                let (who, _) = who_calls(&self.home, &self.alias, self.me()).await;
                if let Some(numbered) = numbered {
                    let landed = json!({ "op": "task.landed", "task": task.id });
                    self.known(store, &who, numbered, task, &landed)?;
                }
                match (&who, started(store)) {
                    (Who::Loop, _) => open.map(|s| s.id.clone()),
                    (Who::Session { id: session, .. }, Started::After(reads)) => {
                        let looks = self.looks(store, session);
                        printed = looks.printed(task.id);
                        let shown = looks.step_shown(task.id, reads).flatten();
                        shown.map(str::to_string)
                    }
                    (Who::Session { id: session, .. }, Started::Unknown(_)) => {
                        printed = self.looks(store, session).printed(task.id);
                        None
                    }
                    (Who::Unknown, _) => None,
                }
            }
        };
        let endable = open.filter(|s| {
            task.state == TaskState::Landing && landed_step_refusal(task.id, steps, &s.id).is_none()
        });
        let go_on = |open: &LandingStep, words: SaidFor| match endable {
            Some(_) => format!(
                "Once {} is finished, end it with `{}`",
                open.id,
                again(&open.id, words)
            ),
            None => format!("Look at it with `kiwi task show {id}`"),
        };
        let Some(named) = said.map(str::to_string).or(read) else {
            let open = open.ok_or_else(none_left)?;
            if endable.is_none() {
                return Ok(open.id.clone());
            }
            let now = format!("{id} is at step {}", words_of(open));
            let go_on = go_on(open, SaidFor::ThisStep);
            return Err(rejected(match printed {
                true => format!(
                    "{now} and this command doesn't come from a session that read it, so nothing was sent. {go_on}"
                ),
                false => format!(
                    "{now}, and nothing was sent. {}. {go_on}",
                    never_printed(task.id)
                ),
            }));
        };
        let step = step_by_id(steps, &named);
        let ended = step.and_then(ended_by);
        let retry = ended.is_some_and(|(by, said)| said && by == self.me());
        let moved = ended.is_some() || (said.is_none() && open.is_none_or(|s| s.id != named));
        if !moved || retry {
            return Ok(named);
        }
        let named = step.map_or(named, words_of);
        let was = match ended {
            Some((by, _)) => format!("step {named} of {id} has already ended (by {by})"),
            None => format!("step {named} of {id}, the one this session read, isn't open now"),
        };
        Err(rejected(match open {
            Some(open) => format!(
                "{was}, so nothing was sent. The open step is {}. {}",
                words_of(open),
                go_on(open, SaidFor::EndedStep)
            ),
            None => format!("{was}, and no step is open now: nothing was sent"),
        }))
    }

    fn known(
        &self,
        store: &Store,
        who: &Who,
        numbered: i64,
        task: &Task,
        ev: &Value,
    ) -> Result<Known, SendError> {
        let id = task_id(task.id);
        let read = match (who, started(store)) {
            (Who::Loop, _) => return Ok(Known::Now),
            (Who::Session { id: session, .. }, Started::After(reads)) => {
                let looks = self.looks(store, session);
                let saw = match owned_by(task, self.me()) {
                    true => looks.saw_number(numbered, task, reads),
                    false => looks.saw(numbered, task, reads),
                };
                match saw {
                    true => Ok(Known::Read { looks, reads }),
                    false => {
                        let printed = looks.printed(task.id);
                        let what = with_whom(task, numbered);
                        Err(reread(SESSION, &what, task.id, printed))
                    }
                }
            }
            (Who::Session { id: session, .. }, Started::Unknown(why)) => {
                let printed = self.looks(store, session).printed(task.id);
                Err(match (why, printed) {
                    (UnknownStart::BeforeRestart, false) => {
                        reread(SESSION, &with_whom(task, numbered), task.id, false)
                    }
                    _ => unknown_start(why, &self.home, task.id),
                })
            }
            (Who::Unknown, _) if ev["op"] == "task.landed" => {
                let mover = current_step(task.steps.as_deref())
                    .and_then(|s| s.by.as_deref())
                    .or_else(|| lander_of(task))
                    .unwrap_or("the owner");
                Err(rejected(format!(
                    "this command doesn't come from an agent session, so Kiwi can't tell which work on {id} it means, and nothing was sent. {mover}'s own session, the lead's or a person can land it"
                )))
            }
            (Who::Unknown, _) => Err(rejected(format!(
                "this command doesn't say which agent session it comes from, so Kiwi can't tell what that session last read of {id}: run it from the agent's own session"
            ))),
        };
        match read {
            Err(_) if ev["op"] == "task.snapshot" || plain_note(ev) => Ok(Known::Nothing),
            read => read,
        }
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
        let record = self.hold_record(store, task.id).ok()?;
        let holding = record.holding(task, current)?;
        let (who, _) = who_calls(&self.home, &self.alias, me).await;
        speaks(holding, &who).then_some(current)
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
        let view = self.state(store, crate::store::now_ms()).await?;
        let me = self.me().to_string();
        let Some(t) = view.state.tasks.get(&task) else {
            return Err(rejected(format!("no task {}", task_id(task))));
        };
        let current = assignment_of(view.state.numbered, t).filter(|_| owned_by(t, &me));
        record.settle(t, current, |h| accepted_hold(&view, &me, h));
        self.keep_hold(store, task, &record)?;
        match record.holder {
            Some(h) if h.hold == hold => Ok(h.number),
            _ => Err(rejected(self.refusal(&view, seq).unwrap_or_else(|| {
                format!(
                    "{}: it moved on before this command, so nothing else was sent",
                    with_whom(t, on)
                )
            }))),
        }
    }

    pub async fn save_left_work(&mut self, store: &Store) {
        if self.numbering == Some(None) {
            return;
        }
        let prefix = format!("{}/{}/", self.access.room, self.me());
        let open: Vec<(i64, Record)> = store
            .doc_keys(RECORDS)
            .unwrap_or_default()
            .iter()
            .filter_map(|k| k.strip_prefix(&prefix)?.parse().ok())
            .filter_map(|t| Some((t, self.hold_record(store, t).ok()?)))
            .filter(|(_, r)| r.holder.is_some() || !r.asked.is_empty() || !r.left.is_empty())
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
            let task = view.state.tasks.get(&id);
            if view.state.numbered.is_none() {
                record = Record {
                    sessions: record.sessions,
                    ..Record::default()
                };
            } else {
                let accepted = |hold: &str| accepted_hold(&view, &me, hold);
                match task {
                    Some(task) => {
                        let current = assignment_of(view.state.numbered, task)
                            .filter(|_| owned_by(task, &me));
                        record.settle(task, current, accepted);
                    }
                    None => record.close(accepted),
                }
                for left in std::mem::take(&mut record.left) {
                    let kept = self.save_left(store, id, task, left).await;
                    record.left.extend(kept);
                }
            }
            if record != before {
                let _ = self.keep_hold(store, id, &record);
            }
        }
    }

    async fn has_ended(&self, session: Option<&str>) -> bool {
        let Some(session) = session.map(str::to_string) else {
            return false;
        };
        let (home, alias, me) = (self.home.clone(), self.alias.clone(), self.me().to_string());
        crate::codex_queue::on_blocking_pool(move || {
            cfgf::load(&home)
                .is_ok_and(|cfg| !seats::may_run(&cfg, &alias, &me, &session, &procs::System))
        })
        .await
        .unwrap_or(false)
    }

    async fn save_left(
        &mut self,
        store: &Store,
        id: i64,
        task: Option<&Task>,
        mut left: Left,
    ) -> Option<Left> {
        let past = task
            .and_then(|t| t.past.as_ref())
            .into_iter()
            .flatten()
            .find(|p| p.seq == left.number && p.owner == self.me());
        let path = left.path.clone().filter(|p| Path::new(p).is_dir())?;
        let over = task.is_none_or(|t| t.state == TaskState::Done);
        let ended = over && self.has_ended(left.session.as_deref()).await;
        let Some(tree) = snapshot::tree_at(&path).await else {
            return Some(left);
        };
        if left.saved && tree.branch.is_some() {
            return (!ended).then_some(left);
        }
        let name = format!(
            "refs/kiwi/left/{}/{}-{}",
            ref_part(&self.alias, &self.access.room),
            task_id(id),
            left.number
        );
        if !snapshot::keep_commit(&path, &name, &tree.head).await {
            return Some(left);
        }
        if ended {
            return None;
        }
        if left.saved || over {
            left.saved = true;
            return Some(left);
        }
        let Some(facts) = snapshot::facts_at(&path).await else {
            return Some(left);
        };
        let told = past.is_none_or(|p| {
            p.late.is_some()
                || p.snapshot
                    .as_ref()
                    .is_some_and(|old| snapshot::same_as(old, &facts))
        });
        if !told {
            let mut ev = snapshot::event_of(id, &facts);
            ev["on"] = json!(left.number);
            let body = format!("{}: the work left in {path}", task_id(id));
            let payload = event_payload(self.me(), ev, &body, &[], None, crate::store::now_ms());
            if self.send(store, payload, &Post::default()).await.is_err() {
                return Some(left);
            }
        }
        left.saved = true;
        Some(left)
    }
}

#[cfg(test)]
#[path = "holds_tests.rs"]
mod tests;
