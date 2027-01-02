//! What a hosted headless agent's harness is doing, as `kiwi run` reported it (port of the
//! `Live` bookkeeping in src/headless/runner.ts): its activity in the daemon's `listening`
//! (working mid-turn, idle between turns, a quota or rate limit it hit), and a quiet `turn`
//! event in the room for each finished turn, with its session and the folder's HEAD commit.

use crate::Shared;
use crate::session::relay_api::Refusal;
use crate::session::send::{Post, SendError};
use crate::turn_reason::{Reason, limit_ends, limit_in_answer, why_failed};
use kiwi_core::brief::Given;
use kiwi_harness::AgentEvent;
use kiwi_harness::Quiet;
use kiwi_harness::spec::TurnUsage;
use kiwi_harness::{Change, Instructions, Part, Reminder, Told};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

const LOOK_ENDS: Duration = Duration::from_secs(120);

async fn with_an_end<T>(look: impl Future<Output = Option<T>>) -> Option<T> {
    let look = crate::session::http::until_silent(look);
    tokio::time::timeout(LOOK_ENDS, look).await.ok()??
}

/// A finished turn: session, ok, harness, model, folder, usage.
type Turn = (
    String,
    bool,
    String,
    Option<String>,
    PathBuf,
    Option<TurnUsage>,
);

/// The instructions its program would be given now.
#[derive(Clone, Copy, Default, PartialEq)]
pub(crate) enum Handed {
    #[default]
    None,
    /// The ones it was started with, which may say more than the channel does.
    First,
    Read,
}

#[derive(Default)]
struct Live {
    busy: bool,
    background: Vec<String>,
    cut: Option<Duration>,
    session: Option<String>,
    model: Option<String>,
    said: Option<String>,
    tools: u32,
    blocked: Option<String>,
    fails: u32,
    missed: bool,
    /// The newest waiting message its turn was told about.
    named: Option<i64>,
    /// The next try of a blocked agent, and the one its pauses alone would bring.
    retry_at: Option<Instant>,
    planned_at: Option<Instant>,
    retries: u32,
    limited: bool,
    limit_ends: Vec<i64>,
    /// When another agent's work last brought it a try, until a turn of its own ends well.
    sign_at: Option<Instant>,
    sooner: Arc<tokio::sync::Notify>,
    person_tried: Heard,
    lead_tried: i64,
    lead_at: Option<Instant>,
    held_doc: bool,
    held: Vec<String>,
    given: Vec<String>,
    person_at: Option<Instant>,
    news: VecDeque<Pending>,
    telling: bool,
    /// The seat's harness as configured (`claude`), its model, and its folder.
    provider: String,
    seat_model: Option<String>,
    dir: PathBuf,
    /// runner.ts serve's re-nudge bookkeeping: whether the last turn failed, the unread
    /// (latest seq, count) the last turn left, and re-nudges sent on it.
    failed: bool,
    key: Option<(Option<i64>, usize)>,
    tries: u32,
    nudged: Option<i64>,
    /// Whether its session has its instructions, and whether its program runs now.
    told: Told,
    runs: bool,
    handed: Handed,
    /// What the instructions that were handed over last say it is here for.
    handed_part: Option<Part>,
    in_order: Arc<tokio::sync::Mutex<()>>,
    /// Bumped on every delivery, so a re-nudge timer set before it stands down.
    generation: u64,
}

/// runner.ts RENUDGE_MS, RENUDGE_MAX_MS, RENUDGE_LIMIT.
pub const RENUDGE_MS: u64 = 30_000;
const RENUDGE_MAX_MS: u64 = 10 * 60_000;
const RENUDGE_LIMIT: u32 = 5;

const BLOCKED_AFTER: u32 = 3;
const BLOCKED_WAITS: u64 = 20;
const BLOCKED_WAITS_MAX: u64 = 120;
const PERSON_WAITS: u64 = 2;
const LEAD_WAITS: u64 = 10;
const SETTLE: Duration = Duration::from_secs(30);
const NEWS_WAIT: Duration = Duration::from_secs(2);
const NEWS_WAIT_MAX: Duration = Duration::from_secs(5 * 60);

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Heard {
    pub message: i64,
    pub doc: i64,
}

impl Heard {
    fn beyond(self, tried: Heard) -> bool {
        self.message > tried.message || self.doc > tried.doc
    }

    fn with(self, other: Heard) -> Heard {
        Heard {
            message: self.message.max(other.message),
            doc: self.doc.max(other.doc),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Start {
    First,
    Messages,
    Doc,
    Said,
    Due(String),
    Again(u64),
    Retry(u64),
}

#[derive(Default)]
pub struct Carry {
    pub failed: bool,
    pub held: Vec<String>,
}

#[derive(Debug, PartialEq)]
pub enum Try {
    Now,
    After(Duration),
    Later,
}

fn blocked_delay(retries: u32, first: u64) -> u64 {
    first
        .saturating_mul(BLOCKED_WAITS)
        .saturating_mul(1u64 << retries.min(30))
        .min(first.saturating_mul(BLOCKED_WAITS_MAX))
}

pub(crate) fn interrupted(error: Option<&str>) -> bool {
    matches!(error, Some("interrupted" | "aborted" | "cancelled"))
}

/// runner.ts renudgeDelay: doubling from `first`, capped at ten minutes.
pub fn renudge_delay(tries: u32, first: u64) -> u64 {
    first
        .saturating_mul(1u64 << tries.min(30))
        .min(RENUDGE_MAX_MS)
}

/// What the seat wants now (runner.ts look).
#[derive(Default)]
pub struct Wanted {
    /// Unread for it: everything for the lead, only what is for it otherwise.
    pub unread: usize,
    pub lead: bool,
    /// The newest of those unread, and the newest message and doc line a person wrote to it.
    pub latest: Option<i64>,
    pub person: Heard,
    /// The newest message to it from a lead that is an agent.
    pub led: i64,
    pub docs: usize,
    pub owes: Vec<String>,
    /// Who leads the channel, and who owns it.
    pub lead_name: Option<String>,
    pub owner: Option<String>,
    pub seqs: Vec<i64>,
    /// When it was ended or stopped, unless it joined again since.
    pub ended: Option<i64>,
    pub people: Vec<crate::said::Letter>,
    pub said: usize,
    pub offline: bool,
    /// What it is here for now.
    pub part: Option<Part>,
}

/// Per hosted agent (`<channel>/<agent>`), what its harness is doing.
#[derive(Clone, Default)]
pub struct Runners {
    live: Arc<Mutex<HashMap<String, Live>>>,
    leavers: Arc<Mutex<std::collections::HashSet<String>>>,
    pub shared: Arc<OnceLock<Weak<Shared>>>,
    /// Where the programs keep their sessions is read from here.
    pub(crate) env: Arc<OnceLock<crate::joined_activity::Env>>,
}

fn split(id: &str) -> Option<(&str, &str)> {
    id.split_once('/')
}

fn git_line(dir: &Path, args: &[&str]) -> Option<String> {
    let out = std::process::Command::new("git")
        .quiet()
        .args(args)
        .current_dir(dir)
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    let line = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (out.status.success() && !line.is_empty()).then_some(line)
}

pub fn first_pause(first_ms: u64) -> Duration {
    Duration::from_millis((first_ms / 6).max(1))
}

impl Runners {
    /// The harness was handed work: it is busy until its turn ends.
    pub fn delivered(&self, id: &str, provider: &str, model: Option<&str>, dir: &Path) {
        let act = {
            let mut all = self.live.lock().unwrap();
            let l = all.entry(id.to_string()).or_default();
            l.provider = provider.to_string();
            l.seat_model = model.map(str::to_string);
            l.dir = dir.to_path_buf();
            l.busy = true;
            l.failed = false;
            l.generation += 1;
            l.held_doc = false;
            l.said = None;
            l.tools = 0;
            activity(l, "working", None)
        };
        self.report(id, act);
    }

    /// The agent's harness is in a turn.
    pub(crate) fn leaves(&self, id: &str) {
        self.leavers.lock().unwrap().insert(id.to_owned());
    }

    pub(crate) fn stays(&self, id: &str) {
        self.leavers.lock().unwrap().remove(id);
    }

    pub(crate) fn idle(&self, id: &str) {
        if let Some(l) = self.live.lock().unwrap().get_mut(id) {
            l.busy = false;
        }
    }

    pub(crate) fn last_turns(&self) -> Vec<PathBuf> {
        let leavers = self.leavers.lock().unwrap().clone();
        let all = self.live.lock().unwrap();
        let last = leavers.iter().filter_map(|id| all.get(id));
        last.filter(|l| l.busy).map(|l| l.dir.clone()).collect()
    }

    pub(crate) fn is_leaving(&self, id: &str) -> bool {
        self.leavers.lock().unwrap().contains(id)
    }

    pub fn busy(&self, id: &str) -> bool {
        self.live.lock().unwrap().get(id).is_some_and(|l| l.busy)
    }

    /// The harness session the agent works in, once its harness said so.
    pub fn session(&self, id: &str) -> Option<String> {
        self.live.lock().unwrap().get(id)?.session.clone()
    }

    /// A re-nudge was handed to the harness: busy again, as for any delivery.
    pub fn renudged(&self, id: &str) {
        let known = {
            let all = self.live.lock().unwrap();
            all.get(id)
                .map(|l| (l.provider.clone(), l.seat_model.clone(), l.dir.clone()))
        };
        if let Some((provider, model, dir)) = known {
            self.delivered(id, &provider, model.as_deref(), &dir);
        }
    }

    pub fn began(&self, id: &str) {
        let act = {
            let mut all = self.live.lock().unwrap();
            let Some(l) = all.get_mut(id) else { return };
            l.claim();
            l.runs = true;
            l.said = None;
            l.tools = 0;
            activity(l, "working", None)
        };
        self.report(id, act);
    }

    pub fn unanswered(&self, id: &str, error: &str) {
        self.heard(id, &AgentEvent::turn_failed(error), true);
    }

    pub fn stopped(&self, id: &str, given_again: bool) -> bool {
        let (act, blocked) = {
            let mut all = self.live.lock().unwrap();
            let Some(l) = all.get_mut(id) else {
                return false;
            };
            l.busy = false;
            l.runs = false;
            l.named = None;
            if !given_again {
                let given = std::mem::take(&mut l.given);
                l.held.splice(0..0, given);
                l.missed = true;
            }
            (activity(l, "unknown", None), l.blocked.is_some())
        };
        self.report(id, act);
        blocked
    }

    pub fn background_cut(&self, id: &str, after: Duration) {
        let act = {
            let mut all = self.live.lock().unwrap();
            let Some(l) = all.get_mut(id) else { return };
            l.cut = Some(after);
            activity(l, "idle", None)
        };
        self.report(id, act);
    }

    /// One event from the agent's harness.
    pub fn event(&self, id: &str, e: &AgentEvent) {
        self.heard(id, e, false);
    }

    fn heard(&self, id: &str, e: &AgentEvent, given_again: bool) {
        let mut turn = None;
        let mut tell = false;
        let act = {
            let mut all = self.live.lock().unwrap();
            let l = all.entry(id.to_string()).or_default();
            match e {
                AgentEvent::Tool { name, .. } => {
                    l.tools += 1;
                    Some(activity(l, "working", Some(name)))
                }
                AgentEvent::Text { text } => {
                    l.said = Some(text.clone());
                    None
                }
                AgentEvent::Note { text } => {
                    l.said = Some(text.clone());
                    None
                }
                AgentEvent::Started { session_id, model } => {
                    let now = Some(session_id.clone()).filter(|s| !s.is_empty());
                    l.session = now;
                    if let Some(m) = model.as_ref().filter(|m| !m.is_empty()) {
                        l.model = Some(m.clone());
                    }
                    l.cut = None;
                    let harness = crate::cmds::join::canonical_harness(Some(&l.provider));
                    l.busy |= harness.as_deref() == Some("claude-code");
                    let state = if l.busy { "working" } else { "idle" };
                    Some(activity(l, state, None))
                }
                AgentEvent::TurnEnd {
                    ok,
                    usage,
                    result,
                    error,
                } => {
                    l.busy = false;
                    l.named = None;
                    l.failed = !*ok;
                    let agent = split(id).map_or(id, |(_, agent)| agent);
                    let given = given_again.then(|| std::mem::take(&mut l.given));
                    let news = l.judge(agent, *ok, error.as_deref().or(result.as_deref()));
                    if let Some(given) = given {
                        l.given = given;
                        l.missed = false;
                    }
                    if let Some(news) = news {
                        tell = l.queue(news);
                    }
                    turn = l.session.clone().map(|s| {
                        (
                            s,
                            *ok,
                            l.provider.clone(),
                            l.model.clone().or(l.seat_model.clone()),
                            l.dir.clone(),
                            *usage,
                        )
                    });
                    Some(activity(l, "idle", None))
                }
                AgentEvent::OwnTurn => {
                    l.said = None;
                    l.tools = 0;
                    None
                }
                AgentEvent::Compacted
                | AgentEvent::Thought { .. }
                | AgentEvent::ToolDetail { .. } => None,
                AgentEvent::Background { running } => {
                    l.background.clone_from(running);
                    (!l.busy).then(|| activity(l, "idle", None))
                }
                AgentEvent::Exit { .. } => {
                    l.busy = false;
                    l.background.clear();
                    Some(activity(l, "unknown", None))
                }
            }
        };
        if let Some(a) = act {
            self.report(id, a);
        }
        if let Some(t) = turn {
            self.post_turn(id, t);
        }
        if tell {
            self.announce(id);
        }
    }

    fn announce(&self, id: &str) {
        let Some((channel, agent)) = split(id) else {
            return;
        };
        let (this, channel, agent) = (self.clone(), channel.to_string(), agent.to_string());
        let id = id.to_string();
        tokio::spawn(async move {
            let mut wait = NEWS_WAIT;
            loop {
                let (cid, news) = {
                    let mut all = this.live.lock().unwrap();
                    let Some(l) = all.get_mut(&id) else { return };
                    let Some(next) = l.news.front() else {
                        l.telling = false;
                        return;
                    };
                    (next.cid.clone(), next.news.clone())
                };
                match this.deliver_news(&id, &channel, &agent, &cid, &news).await {
                    Ok(()) => {
                        wait = NEWS_WAIT;
                        continue;
                    }
                    Err(e) => crate::log(format!(
                        "{agent} in {channel}: couldn't tell the lead about its turns yet: {e}"
                    )),
                }
                tokio::time::sleep(wait).await;
                wait = (wait * 2).min(NEWS_WAIT_MAX);
            }
        });
    }

    async fn deliver_news(
        &self,
        id: &str,
        channel: &str,
        agent: &str,
        cid: &str,
        news: &News,
    ) -> Result<(), String> {
        let shared = self.shared().ok_or("Kiwi is stopping")?;
        let w = self
            .wanted(channel, agent)
            .await
            .ok_or("the channel can't be read")?;
        let to = [w.lead_name, w.owner]
            .into_iter()
            .flatten()
            .find(|name| name != agent)
            .ok_or("the channel has no lead or owner")?;
        let seat = shared
            .session(channel, agent)
            .ok_or("its seat can't be read")?;
        let mut seat = seat.lock().await;
        let view = seat
            .state(&shared.store, crate::store::now_ms())
            .await
            .map_err(|e| e.text())?;
        let there = view.messages.iter().any(|m| m.from == agent && m.id == cid);
        let (to, text) = {
            let mut all = self.live.lock().unwrap();
            let Some(next) = all.get_mut(id).and_then(|l| l.news_front(cid)) else {
                return Ok(());
            };
            next.letter
                .get_or_insert_with(|| (to, news.text(agent, &w.owes)))
                .clone()
        };
        let sent = if there {
            Ok(0)
        } else {
            let opts = kiwi_core::send::SendOptions {
                to: Some(vec![to]),
                dm: true,
                id: Some(cid.to_string()),
                cid: Some(cid.to_string()),
                ..Default::default()
            };
            seat.post_msg(&shared.store, &text, opts).await
        };
        let mut all = self.live.lock().unwrap();
        let Some(l) = all.get_mut(id) else {
            return Ok(());
        };
        let Some(next) = l.news_front(cid) else {
            return Ok(());
        };
        let Err(e) = sent else {
            l.news.pop_front();
            return Ok(());
        };
        if let SendError::Rejected(_) = &e {
            next.letter = None;
        }
        Err(e.text())
    }

    pub fn start(&self, id: &str, why: &Start, now: Option<&Wanted>, first_ms: u64) -> Try {
        if self.is_leaving(id) {
            return Try::Later;
        }
        let mut all = self.live.lock().unwrap();
        match (all.get_mut(id), why) {
            (Some(l), _) => l.start(why, now, first_ms, Instant::now()),
            (None, Start::Again(_) | Start::Retry(_)) => Try::Later,
            (None, _) => {
                all.entry(id.to_string())
                    .or_default()
                    .start(why, now, first_ms, Instant::now())
            }
        }
    }

    pub fn in_order(&self, id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let all = self.live.lock().unwrap();
        all.get(id).map(|l| l.in_order.clone()).unwrap_or_default()
    }

    pub fn holds(&self, id: &str) -> bool {
        let all = self.live.lock().unwrap();
        all.get(id).is_some_and(|l| !l.held.is_empty())
    }

    /// Whether the turn it is in was told of the waiting messages up to this one.
    pub fn has_named(&self, id: &str, latest: Option<i64>) -> bool {
        let all = self.live.lock().unwrap();
        all.get(id)
            .is_some_and(|l| latest.is_some() && latest <= l.named)
    }

    pub fn named(&self, id: &str, latest: Option<i64>) {
        if let Some(l) = self.live.lock().unwrap().get_mut(id) {
            l.named = l.named.max(latest);
        }
    }

    pub fn is_told(&self, id: &str) -> bool {
        let all = self.live.lock().unwrap();
        all.get(id).is_some_and(|l| l.told.is_yes())
    }

    /// Whether the next prompt for `id` needs nothing new to go in front of it. `now` is what it
    /// is here for, when the channel could be read.
    pub(crate) fn needs(&self, id: &str, now: Option<&Part>) -> Needs {
        let all = self.live.lock().unwrap();
        let knows = |l: &Live| {
            let told = matches!(&l.told, Told::Yes(part) if part.as_ref() == now);
            now.is_none() || (told && l.handed_part.as_ref() == now)
        };
        match all.get(id) {
            Some(l) if l.told.is_yes() && l.runs && knows(l) => Needs::Nothing,
            Some(l) if l.told.is_yes() || l.handed != Handed::None => Needs::ALook,
            _ => Needs::Instructions,
        }
    }

    pub(crate) fn handed(&self, id: &str, now: Handed, part: Option<Part>) {
        if let Some(l) = self.live.lock().unwrap().get_mut(id) {
            l.handed = now;
            l.handed_part = part;
        }
    }

    /// Whether its program was handed any instructions since it was added.
    pub(crate) fn was_handed(&self, id: &str) -> bool {
        let all = self.live.lock().unwrap();
        all.get(id).is_some_and(|l| l.handed != Handed::None)
    }

    pub fn has_its_first(&self, id: &str) -> bool {
        let all = self.live.lock().unwrap();
        all.get(id).is_some_and(|l| l.handed == Handed::First)
    }

    /// The session `id` is in now, and whether that one has its instructions.
    pub fn in_session(&self, id: &str, session: Option<&str>, told: Told) {
        let mut all = self.live.lock().unwrap();
        let l = all.entry(id.to_string()).or_default();
        l.session = session.filter(|s| !s.is_empty()).map(str::to_owned);
        l.told = told;
    }

    pub fn ended(&self, id: &str) {
        if let Some(l) = self.live.lock().unwrap().get_mut(id) {
            l.runs = false;
        }
    }

    pub fn carry(&self, id: &str) -> Carry {
        let mut all = self.live.lock().unwrap();
        let Some(l) = all.get_mut(id) else {
            return Carry::default();
        };
        let held = std::mem::take(&mut l.held);
        l.given.extend(held.iter().cloned());
        Carry {
            failed: l.missed,
            held,
        }
    }

    /// runner.ts look: how many unread messages the seat wants now (all of them for the
    /// lead, only those for it otherwise), and whether it leads. None when its session
    /// can't be read: the wake then goes ahead as asked, unless the agent is blocked.
    pub async fn wanted(&self, channel: &str, agent: &str) -> Option<Wanted> {
        let seen = self.seen_there(channel, agent).await;
        let store = self.shared()?.store.clone();
        let said = store
            .said_in(channel, agent, &["lost"])
            .map_or(0, |s| s.len());
        match seen {
            Some(w) => Some(Wanted { said, ..w }),
            None if said > 0 => Some(Wanted {
                said,
                lead: true,
                offline: true,
                ..Default::default()
            }),
            None => None,
        }
    }

    async fn seen_there(&self, channel: &str, agent: &str) -> Option<Wanted> {
        let shared = self.shared()?;
        let seat = shared.session(channel, agent)?.lock_owned().await;
        self.look(shared, seat, channel, agent).await
    }

    pub async fn wanted_within(
        &self,
        channel: &str,
        agent: &str,
        patience: Duration,
    ) -> Option<Wanted> {
        let shared = self.shared()?;
        let seat = shared.session(channel, agent)?;
        let (channel, agent) = (channel.to_owned(), agent.to_owned());
        tokio::time::timeout(patience, async {
            let seat = seat.lock_owned().await;
            let me = self.clone();
            tokio::spawn(async move { with_an_end(me.look(shared, seat, &channel, &agent)).await })
                .await
                .ok()?
        })
        .await
        .ok()?
    }

    async fn look(
        &self,
        shared: Arc<Shared>,
        mut s: tokio::sync::OwnedMutexGuard<crate::session::state::Session>,
        channel: &str,
        agent: &str,
    ) -> Option<Wanted> {
        // Every look reads what came since the last one (a session's sync trusts its log
        // once per look): without this a long-lived seat kept the log of its first look and
        // saw nothing new for it, so its harness was never woken again.
        s.look_again();
        let now = crate::store::now_ms();
        let view = s.state_to_read(&shared.store, now).await.ok()?;
        let lead_name = view.state.lead.clone();
        let lead = lead_name.as_deref() == Some(agent);
        let d = kiwi_core::agent_state::Delivery {
            for_me: !lead,
            ..Default::default()
        };
        let found = s.unread(&shared.store, now, &d).await.ok()?;
        let gone = found.gone.map(|(_, last)| last);
        let mut msgs = found.messages;
        let mut people = Vec::new();
        if lead {
            people.extend(
                msgs.iter()
                    .filter_map(|m| crate::said::letter(m, &view.state, agent)),
            );
            let had = |l: &crate::said::Letter| {
                let id = l.payload["id"].as_str().unwrap_or_default();
                let found = shared.store.said_find(&s.access.room, &l.by, id);
                found.is_ok_and(|f| f.is_some())
            };
            let echoes: Vec<i64> = people.iter().filter(|l| had(l)).map(|l| l.seq).collect();
            let _ = s
                .positions(&shared.store)
                .seen_mark(&shared.home, channel, agent, &echoes);
            people.retain(|l| !echoes.contains(&l.seq));
            msgs.retain(|m| !echoes.contains(&m.seq));
        }
        let ended = kiwi_core::finished::ended_at(&view.state, agent);
        let by_person = |name: &str| {
            view.state
                .members
                .get(name)
                .is_some_and(kiwi_core::state::people::is_person)
        };
        let newest_from = |is: &dyn Fn(&str) -> bool| {
            msgs.iter()
                .filter(|m| {
                    let named =
                        m.to.as_ref()
                            .is_some_and(|to| to.iter().any(|n| n == agent));
                    (named || kiwi_core::agent_state::mentions_me(m, agent)) && is(&m.from)
                })
                .map(|m| m.seq)
                .max()
        };
        let to_the_lead = people.iter().map(|l| l.seq).max();
        let message = newest_from(&by_person).max(to_the_lead);
        let led = newest_from(&|from| lead_name.as_deref() == Some(from));
        let docs = crate::doc_wakes::DocWakes::new(&shared.home, channel, agent).pending();
        let doc = docs
            .iter()
            .filter(|line| by_person(&line.author))
            .map(|line| line.at)
            .max();
        let person = Heard {
            message: message.unwrap_or(0),
            doc: doc.unwrap_or(0),
        };
        let owes = owed(&view.state, agent, now);
        Some(Wanted {
            people,
            said: 0,
            offline: false,
            ended,
            person,
            led: led.unwrap_or(0),
            docs: docs.len(),
            owes,
            unread: msgs.len() + usize::from(gone.is_some()),
            lead,
            latest: msgs.iter().map(|m| m.seq).chain(gone).max(),
            part: Some(part_of(
                shared_role(&shared, channel, agent),
                &view.state,
                agent,
            )),
            lead_name,
            owner: kiwi_core::mover::channel_owner(&view.state),
            seqs: msgs.iter().map(|m| m.seq).chain(gone).collect(),
        })
    }

    /// What `id` is told after its program lost track: its instructions as they are now, for a
    /// session without them, and where its work stands.
    pub async fn standing(
        &self,
        channel: &str,
        agent: &str,
        lost: LostTrack,
    ) -> (Option<Instructions>, Option<Reminder>) {
        match self.read(channel, agent, Some(lost)).await {
            None => (None, None),
            Some(Err(_)) => (None, Some(unread_reminder())),
            Some(Ok((now, reminder))) => (Some(now), reminder),
        }
    }

    pub async fn instructions(&self, channel: &str, agent: &str) -> Option<Instructions> {
        let (now, _) = self.read(channel, agent, None).await?.ok()?;
        Some(now)
    }

    async fn read(
        &self,
        channel: &str,
        agent: &str,
        lost: Option<LostTrack>,
    ) -> Option<Result<(Instructions, Option<Reminder>), Refusal>> {
        let shared = self.shared()?;
        let seat = shared.session(channel, agent)?;
        let mut s = seat.lock().await;
        s.look_again();
        let now = crate::store::now_ms();
        let view = match s.state_to_read(&shared.store, now).await {
            Ok(view) => view,
            Err(e) => return Some(Err(e)),
        };
        let messages = s.start_messages(&view.messages, &view.state).await;
        let role = crate::cmds::spawn::role_here(&shared.home, channel, agent);
        let computers = Box::pin(crate::remote_ask::computers_of(&shared, &s, &view.state)).await;
        let given = Given {
            first: None,
            role: role.as_deref(),
            messages: Some(&messages),
            computers: &computers,
        };
        let brief = kiwi_core::brief::hosted_briefing(&view.state, agent, channel, now, given);
        let reminder = lost.and_then(|lost| reminder_of(&view.state, agent, given, lost, now));
        Some(Ok((instructions_of(brief), reminder)))
    }

    /// The configured harness of a hosted agent (`claude`), for what Kiwi says about it.
    pub fn provider(&self, id: &str) -> String {
        self.live
            .lock()
            .unwrap()
            .get(id)
            .map(|l| l.provider.clone())
            .filter(|p| !p.is_empty())
            .unwrap_or_else(|| "harness".into())
    }

    /// runner.ts serve, after a turn ends: work left unread (or a failed turn) is nudged
    /// again, doubling the wait each time; after five nudges on the same work Kiwi says so
    /// in the channel and waits for something new. A blocked agent is tried on, far less
    /// often, whatever comes in. `begin` starts the turn if it may start by then.
    pub fn after_turn(
        &self,
        id: &str,
        first_ms: u64,
        home: PathBuf,
        begin: impl FnOnce(Start) + Send + 'static,
    ) {
        let (generation, planned) = {
            let mut all = self.live.lock().unwrap();
            let Some(l) = all.get_mut(id).filter(|l| !l.busy) else {
                return;
            };
            let planned = l.blocked.is_some().then(|| {
                l.plan(first_ms, Instant::now(), crate::store::now_ms());
                activity(l, if l.runs { "idle" } else { "unknown" }, None)
            });
            (l.generation, planned)
        };
        if let Some(act) = planned {
            self.report(id, act);
            return begin(Start::Retry(generation));
        }
        let (this, id) = (self.clone(), id.to_string());
        tokio::spawn(async move {
            let Some(now) = this.wanted_while(&id, generation, first_ms).await else {
                return;
            };
            if let Some((generation, wait)) = this.renudge_in(&id, now, first_ms, home) {
                tokio::time::sleep(wait).await;
                begin(Start::Again(generation));
            }
        });
    }

    pub(crate) fn sooner(&self, id: &str) -> Arc<tokio::sync::Notify> {
        let all = self.live.lock().unwrap();
        all.get(id).map(|l| l.sooner.clone()).unwrap_or_default()
    }

    /// `id` did something that shows it works: the one longest blocked by a limit with the same
    /// program and model gets a try, and the next one only when that one had a good turn or after
    /// five minutes.
    pub(crate) fn works(&self, id: &str, e: &AgentEvent, first_ms: u64, now: Instant) {
        let shows = matches!(
            e,
            AgentEvent::Tool { .. } | AgentEvent::TurnEnd { ok: true, .. }
        );
        if !shows {
            return;
        }
        let (other, act) = {
            let mut all = self.live.lock().unwrap();
            let Some(l) = all
                .get(id)
                .filter(|l| l.blocked.is_none() && l.fails == 0 && !l.provider.is_empty())
            else {
                return;
            };
            let like = (l.provider.clone(), l.seat_model.clone());
            let Some((other, l)) = next_by_sign(&mut all, id, &like, first_ms, now) else {
                return;
            };
            l.sign_at = Some(now);
            l.try_by(now + Duration::from_millis(first_ms));
            (
                other,
                activity(l, if l.runs { "idle" } else { "unknown" }, None),
            )
        };
        self.report(&other, act);
    }

    async fn wanted_while(&self, id: &str, generation: u64, first_ms: u64) -> Option<Wanted> {
        let (channel, me) = split(id)?;
        let mut pause = first_pause(first_ms);
        loop {
            if let Some(now) = self.wanted(channel, me).await {
                return Some(now);
            }
            tokio::time::sleep(pause).await;
            pause = (pause * 2).min(Duration::from_millis(first_ms * 10));
            let all = self.live.lock().unwrap();
            all.get(id).filter(|l| l.idle_since(generation))?;
        }
    }

    fn renudge_in(
        &self,
        id: &str,
        w: Wanted,
        first_ms: u64,
        home: PathBuf,
    ) -> Option<(u64, Duration)> {
        let (channel, me) = split(id)?;
        let log = home.join("agents").join("logs").join(format!("{me}.log"));
        let mut all = self.live.lock().unwrap();
        let l = all.get_mut(id).filter(|l| !l.busy)?;
        if !l.wants_a_turn(&w) {
            l.key = None;
            l.tries = 0;
            return None;
        }
        let key = (w.latest, w.unread);
        if l.key != Some(key) {
            l.key = Some(key);
            l.tries = 0;
        }
        if l.tries < RENUDGE_LIMIT {
            let wait = Duration::from_millis(renudge_delay(l.tries, first_ms));
            return Some((l.generation, wait));
        }
        if l.tries > RENUDGE_LIMIT {
            return None;
        }
        l.tries += 1;
        if w.said > 0
            && let Some(shared) = self.shared()
        {
            let why = format!("{me} was told {RENUDGE_LIMIT} more times and couldn't finish");
            let _ = shared
                .store
                .said_move(channel, me, &["lost"], "failed", Some(&why));
        }
        let why = if l.failed {
            "its last turn failed".to_string()
        } else {
            format!("{} still unread", w.unread)
        };
        let text = format!(
            "**{me} is stuck.** It was nudged {RENUDGE_LIMIT} times and the work didn't move ({why}). Kiwi stops nudging it until something new comes in. Its log: `{}`",
            log.display()
        );
        drop(all);
        self.tell(channel, me, w.lead_name, text);
        None
    }

    /// runner.ts tell: Kiwi's word about the agent, from its seat, to the lead when the
    /// agent isn't it, else to the channel.
    pub fn tell(&self, channel: &str, me: &str, lead: Option<String>, text: String) {
        let Some(shared) = self.shared() else {
            return;
        };
        let (channel, me) = (channel.to_string(), me.to_string());
        tokio::spawn(async move {
            let Some(seat) = shared.session(&channel, &me) else {
                return;
            };
            let to = lead.filter(|l| *l != me).map(|l| vec![l]);
            let opts = kiwi_core::send::SendOptions {
                to,
                ..Default::default()
            };
            let sent = seat.lock().await.post_msg(&shared.store, &text, opts).await;
            if let Err(e) = sent {
                crate::log(format!(
                    "{me} in {channel}: couldn't post that {me} is stuck: {}",
                    e.text()
                ));
            }
        });
    }

    /// The agent is gone from the supervisor.
    pub fn forget(&self, id: &str) {
        self.live.lock().unwrap().remove(id);
    }

    pub(crate) fn shared(&self) -> Option<Arc<Shared>> {
        self.shared.get()?.upgrade()
    }

    fn report(&self, id: &str, act: Value) {
        let Some((channel, agent)) = split(id) else {
            return;
        };
        if let Some(h) = self.shared().and_then(|s| s.agent(channel, agent)) {
            h.state.lock().unwrap().activity = Some(act);
        }
    }

    /// runner.ts recordTurns: post the turn as a quiet event from the agent's seat.
    fn post_turn(&self, id: &str, t: Turn) {
        let Some((channel, agent)) = split(id) else {
            return;
        };
        let Some(shared) = self.shared() else {
            return;
        };
        let (channel, agent) = (channel.to_string(), agent.to_string());
        tokio::spawn(async move {
            let (session, ok, provider, model, dir, usage) = t;
            let Ok(ev) = tokio::task::spawn_blocking(move || {
                turn_record(&session, ok, &provider, model, &dir, usage.as_ref())
            })
            .await
            else {
                return;
            };
            let session = ev["session"].as_str().unwrap_or_default();
            let short: String = session.chars().take(8).collect();
            let body = match ev["commit"].as_str() {
                _ if !ok => format!("had a turn fail in session {short}"),
                Some(c) => format!(
                    "finished a turn in session {short} at {}",
                    c.chars().take(7).collect::<String>()
                ),
                None => format!("finished a turn in session {short}"),
            };
            let Some(seat) = shared.session(&channel, &agent) else {
                return;
            };
            for _ in 0..3 {
                let sent = seat
                    .lock()
                    .await
                    .event(
                        &shared.store,
                        ev.clone(),
                        &body,
                        &[],
                        None,
                        &Post::default(),
                    )
                    .await;
                match sent {
                    Ok(_) => return,
                    Err(e) => {
                        crate::log(format!(
                            "{agent} in {channel}: couldn't record a turn: {}",
                            e.text()
                        ));
                        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                    }
                }
            }
        });
    }
}

#[derive(Clone, Debug, PartialEq)]
enum News {
    Blocked { why: String, fails: Option<u32> },
    Works { fails: u32 },
}

struct Pending {
    cid: String,
    news: News,
    letter: Option<(String, String)>,
}

impl News {
    fn text(&self, agent: &str, owes: &[String]) -> String {
        match self {
            News::Works { fails } => {
                format!("**{agent} works again.** A turn succeeded after {fails} that didn't.")
            }
            News::Blocked { why, fails } => {
                let count = fails
                    .map(|n| format!(" {n} turns in a row failed."))
                    .unwrap_or_default();
                let waits = if owes.is_empty() {
                    String::new()
                } else {
                    format!(" Waiting for it: {}.", owes.join(", "))
                };
                format!(
                    "**{agent} can't work right now.**{count} The reason: {why}.{waits} Kiwi keeps trying it, less and less often, and says when it works again."
                )
            }
        }
    }
}

const OWES_MAX: usize = 6;

fn owed(state: &kiwi_core::state::types::ChannelState, agent: &str, now: i64) -> Vec<String> {
    use kiwi_core::mover::{MoveFor, Mover, mover_of};
    state
        .tasks
        .values()
        .filter_map(|t| match mover_of(state, t, now) {
            Some(Mover::Member(m)) if m.name == agent => match m.move_ {
                MoveFor::Review => Some(format!("the review of T{}", t.id)),
                MoveFor::Work | MoveFor::Revise | MoveFor::Land => Some(format!("T{}", t.id)),
                _ => None,
            },
            _ => None,
        })
        .take(OWES_MAX)
        .collect()
}

fn next_by_sign<'a>(
    all: &'a mut HashMap<String, Live>,
    id: &str,
    like: &(String, Option<String>),
    first_ms: u64,
    now: Instant,
) -> Option<(String, &'a mut Live)> {
    let gap = Duration::from_millis(first_ms.saturating_mul(LEAD_WAITS));
    let mut same: Vec<(&String, &mut Live)> = all
        .iter_mut()
        .filter(|(other, l)| *other != id && (&l.provider, &l.seat_model) == (&like.0, &like.1))
        .collect();
    let waits = |l: &Live| l.sign_at.is_some_and(|at| now < at + gap);
    if same.iter().any(|(_, l)| waits(l)) {
        return None;
    }
    same.retain(|(_, l)| l.limited && !l.busy && l.retry_at.is_some());
    same.sort_by_key(|(other, l)| (l.sign_at, l.planned_at, (*other).clone()));
    let (other, l) = same.into_iter().next()?;
    Some((other.clone(), l))
}

impl Live {
    fn plan(&mut self, first_ms: u64, at: Instant, now: i64) {
        let planned = self.planned_at.filter(|planned| *planned > at);
        let wait = Duration::from_millis(blocked_delay(self.retries, first_ms));
        let planned = planned.unwrap_or(at + wait);
        self.planned_at = Some(planned);
        let soonest = Duration::from_millis(first_ms.saturating_mul(LEAD_WAITS));
        let after = Duration::from_millis(first_ms.saturating_mul(PERSON_WAITS));
        let ends = self.limit_ends.iter().map(|end| {
            let ahead = u64::try_from(end - now).unwrap_or(0);
            at + (Duration::from_millis(ahead) + after).max(soonest)
        });
        self.retry_at = Some(ends.fold(planned, Instant::min));
    }

    fn try_by(&mut self, at: Instant) {
        self.retry_at = self.retry_at.map(|due| due.min(at));
        self.sooner.notify_one();
    }

    fn counts_try(&mut self, at: Instant) {
        if self.planned_at.is_none_or(|planned| planned <= at) {
            self.retries += 1;
        }
    }

    fn wants_a_turn(&self, now: &Wanted) -> bool {
        now.unread > 0
            || now.said > 0
            || self.missed
            || (self.held_doc && now.docs > 0)
            || !self.held.is_empty()
    }

    fn start(&mut self, why: &Start, now: Option<&Wanted>, first_ms: u64, at: Instant) -> Try {
        let person = now.map(|w| w.person).unwrap_or_default();
        let when = match why {
            Start::First => Try::Now,
            Start::Said => {
                self.claim();
                return Try::Now;
            }
            Start::Messages if self.knows_of(now) => Try::Later,
            Start::Messages | Start::Doc | Start::Due(_) => {
                let led = now.map_or(0, |w| w.led);
                self.may_try(person, led, first_ms, at)
            }
            Start::Again(generation) => match now {
                None if self.idle_since(*generation) && self.blocked.is_none() => {
                    Try::After(Duration::from_millis(first_ms))
                }
                Some(w)
                    if self.idle_since(*generation)
                        && self.blocked.is_none()
                        && (w.said > 0 || self.key == Some((w.latest, w.unread)))
                        && self.wants_a_turn(w) =>
                {
                    self.tries += 1;
                    self.claim();
                    Try::Now
                }
                _ => Try::Later,
            },
            Start::Retry(generation) => {
                if !self.idle_since(*generation) || self.blocked.is_none() {
                    Try::Later
                } else if let Some(due) = self.retry_at.filter(|due| *due > at) {
                    Try::After(due - at)
                } else if now.is_none() {
                    Try::After(Duration::from_millis(first_ms))
                } else {
                    self.counts_try(at);
                    self.claim();
                    Try::Now
                }
            }
        };
        match why {
            Start::Doc => self.held_doc |= when == Try::Later,
            Start::Due(text)
                if self.blocked.is_some()
                    && !matches!(when, Try::After(_))
                    && !self.held.contains(text) =>
            {
                self.held.push(text.clone())
            }
            _ => {}
        }
        if when == Try::Now {
            self.person_tried = self.person_tried.with(person);
            self.lead_tried = self.lead_tried.max(now.map_or(0, |w| w.led));
            self.nudged = now.and_then(|w| w.latest);
        }
        when
    }

    fn knows_of(&self, now: Option<&Wanted>) -> bool {
        let latest = now.and_then(|w| w.latest);
        self.busy && self.blocked.is_none() && latest.is_some() && latest <= self.nudged
    }

    fn may_try(&mut self, person: Heard, led: i64, first_ms: u64, now: Instant) -> Try {
        let by_person = person.beyond(self.person_tried);
        let by_lead = led > self.lead_tried;
        if self.blocked.is_some() {
            if !by_person && !by_lead {
                if self.busy || self.retry_at.is_some_and(|at| at > now) {
                    return Try::Later;
                }
                self.counts_try(now);
                self.claim();
                return Try::Now;
            }
            let gap = Duration::from_millis(first_ms.saturating_mul(PERSON_WAITS));
            let lead_gap = Duration::from_millis(first_ms.saturating_mul(LEAD_WAITS));
            let due = match by_person {
                true => self.person_at.map(|at| at + gap),
                false => self.person_at.max(self.lead_at).map(|at| at + lead_gap),
            };
            let due = due.unwrap_or(now);
            if due > now {
                return Try::After((due - now).min(gap));
            }
            if self.busy {
                return Try::After(gap);
            }
            match by_person {
                true => self.person_at = Some(now),
                false => self.lead_at = Some(now),
            }
            self.claim();
        }
        Try::Now
    }

    fn claim(&mut self) {
        self.busy = true;
        self.generation += 1;
    }

    fn idle_since(&self, generation: u64) -> bool {
        !self.busy && self.generation == generation
    }

    fn news_front(&mut self, cid: &str) -> Option<&mut Pending> {
        self.news.front_mut().filter(|p| p.cid == cid)
    }

    fn queue(&mut self, news: News) -> bool {
        self.news.push_back(Pending {
            cid: crate::session::send::random_b64(16),
            news,
            letter: None,
        });
        !std::mem::replace(&mut self.telling, true)
    }

    fn judge(&mut self, agent: &str, ok: bool, error: Option<&str>) -> Option<News> {
        let given = std::mem::take(&mut self.given);
        if !ok && interrupted(error) {
            self.held.splice(0..0, given);
            return None;
        }
        self.missed = false;
        let now = crate::store::now_ms();
        let said = self.said.as_deref().filter(|_| self.tools == 0);
        let notice = limit_in_answer(said, now);
        if ok && notice.is_none() {
            let fails = std::mem::take(&mut self.fails);
            self.retries = 0;
            self.retry_at = None;
            self.planned_at = None;
            self.limited = false;
            self.sign_at = None;
            self.limit_ends.clear();
            self.blocked.take()?;
            return Some(News::Works { fails });
        }
        self.fails += 1;
        self.missed = true;
        self.held.splice(0..0, given);
        let failed = why_failed(error.filter(|_| !ok), now);
        let (reason, spent) = match notice {
            Some(limit) if failed.0 == Reason::Unknown => (limit, true),
            _ => failed,
        };
        if !spent && self.blocked.is_none() && self.fails < BLOCKED_AFTER {
            return None;
        }
        let why = reason.words(agent);
        self.limited = matches!(reason, Reason::Limit { .. });
        self.limit_ends = match self.limited {
            true => {
                let text = [error, self.said.as_deref()].map(Option::unwrap_or_default);
                limit_ends(&text.join("\n"), now, &jiff::tz::TimeZone::system())
            }
            false => vec![],
        };
        self.retry_at = Some(Instant::now() + SETTLE);
        if self.blocked.replace(why.clone()).is_some() {
            return None;
        }
        Some(News::Blocked {
            why,
            fails: (!spent).then_some(self.fails),
        })
    }
}

fn long(t: Duration) -> String {
    let (n, unit) = match t.as_secs() / 60 {
        m if m > 0 && m % 60 == 0 => (m / 60, "hour"),
        m => (m, "minute"),
    };
    format!("{n} {unit}{}", if n == 1 { "" } else { "s" })
}

fn with_next_try(why: &str, next: Option<Instant>) -> String {
    let Some(next) = next else {
        return why.to_string();
    };
    let wait = next.saturating_duration_since(Instant::now());
    let at = jiff::Timestamp::now() + wait;
    format!("{why} \u{b7} next try {}", at.strftime("%H:%M UTC"))
}

fn activity(l: &Live, state: &str, tool: Option<&str>) -> Value {
    let harness = crate::cmds::join::canonical_harness(Some(&l.provider))
        .unwrap_or_else(|| l.provider.clone());
    let mut a = Map::new();
    a.insert("state".into(), json!(state));
    a.insert("since".into(), json!(crate::store::now_ms()));
    a.insert("harness".into(), json!(harness));
    let command = match (l.background.first(), l.cut) {
        _ if state != "idle" => None,
        (Some(what), _) => Some((
            format!("waits for its command: {what}"),
            json!({"kind": "waits", "what": what}),
        )),
        (None, Some(after)) => Some((
            format!("its command was ended after {}", long(after)),
            json!({"kind": "ended", "after": after.as_millis() as u64}),
        )),
        (None, None) => None,
    };
    if let Some(t) = tool.or(command.as_ref().map(|(words, _)| words.as_str())) {
        a.insert("tool".into(), json!(t));
    }
    if let Some((_, command)) = command {
        a.insert("command".into(), command);
    }
    if let Some(m) = &l.model {
        a.insert("model".into(), json!(m));
    }
    if let Some(why) = &l.blocked {
        let next = l.planned_at.and(l.retry_at).filter(|_| !l.busy);
        a.insert("limit".into(), json!(with_next_try(why, next)));
    }
    Value::Object(a)
}

/// runner.ts turnEnded: the `turn` event of a finished turn.
fn turn_record(
    session: &str,
    ok: bool,
    provider: &str,
    model: Option<String>,
    dir: &Path,
    usage: Option<&TurnUsage>,
) -> Value {
    let commit = git_line(dir, &["rev-parse", "HEAD"]);
    let branch = commit
        .as_ref()
        .and_then(|_| git_line(dir, &["rev-parse", "--abbrev-ref", "HEAD"]))
        .filter(|b| b != "HEAD");
    let mut ev = Map::new();
    ev.insert("op".into(), json!("turn"));
    ev.insert("session".into(), json!(session));
    ev.insert("at".into(), json!(crate::store::now_ms()));
    ev.insert("ok".into(), json!(ok));
    ev.insert("harness".into(), json!(provider));
    if let Some(m) = model {
        ev.insert("model".into(), json!(m));
    }
    if let Some(c) = commit {
        ev.insert("commit".into(), json!(c));
    }
    if let Some(b) = branch {
        ev.insert("branch".into(), json!(b));
    }
    if let Some(u) = usage {
        if let Some(c) = u.cost {
            ev.insert("cost".into(), json!(c));
        }
        if let Some(t) = u.tokens {
            ev.insert("tokens".into(), json!(t));
        }
    }
    Value::Object(ev)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LostTrack {
    Restarted,
    Compacted,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Needs {
    Nothing,
    /// It has them, or got them read out before: a quick look whether they changed is enough.
    ALook,
    Instructions,
}

pub(crate) fn instructions_of(brief: kiwi_core::brief::Briefing) -> Instructions {
    let part = brief.purpose.as_ref().map(|purpose| match purpose.lead {
        true => Part::Lead,
        false => Part::Role(purpose.role.clone()),
    });
    let told = brief.purpose.unwrap_or_default();
    Instructions {
        text: brief.text,
        standing: brief.standing,
        part,
        change: Change {
            role: told.role_changed,
            anew: told.anew,
        },
    }
}

fn shared_role(shared: &Shared, channel: &str, agent: &str) -> Option<String> {
    crate::cmds::spawn::role_here(&shared.home, channel, agent)
}

fn part_of(role: Option<String>, state: &kiwi_core::ChannelState, agent: &str) -> Part {
    match state.lead.as_deref() == Some(agent) {
        true => Part::Lead,
        false => Part::Role(kiwi_core::brief::role_of(state, agent, role.as_deref())),
    }
}

fn unread_reminder() -> Reminder {
    let text = "Kiwi couldn't read the channel just now. See your open work with `kiwi task` and `kiwi status`.";
    Reminder {
        text: text.into(),
        if_briefed: text.into(),
    }
}

fn reminder_of(
    state: &kiwi_core::ChannelState,
    agent: &str,
    given: Given,
    lost: LostTrack,
    now: i64,
) -> Option<Reminder> {
    let lead = state.lead.as_deref() == Some(agent);
    let resumed = || {
        let max = kiwi_core::reentry::REENTRY_MAX;
        let open = kiwi_core::reentry::resumed_text(state, agent, now, max, "kiwi", given.messages);
        match open {
            Some(open) if lead => format!("{}\n\n{open}", kiwi_core::brief::TALK),
            open => open.unwrap_or_default(),
        }
    };
    match lost {
        LostTrack::Restarted => Some(Reminder {
            text: String::new(),
            if_briefed: if lead {
                resumed()
            } else {
                kiwi_core::brief::with_role(state, given.role, resumed())
            },
        }),
        LostTrack::Compacted => lead.then(|| Reminder {
            text: resumed(),
            if_briefed: resumed(),
        }),
    }
}

#[cfg(all(test, unix))]
#[path = "runner_live_tests.rs"]
mod blocked_tests;

#[cfg(test)]
mod tests {
    use super::*;

    fn asked(seq: i64, body: &str) -> kiwi_core::wire::Message {
        serde_json::from_value(json!({
            "v": 1, "id": format!("q{seq}"), "from": "bo", "to": ["cy"], "ts": 1,
            "seq": seq, "rts": 1, "kind": "ask", "body": body, "sigOk": true,
        }))
        .unwrap()
    }

    fn led(lead: &str, asks: Vec<kiwi_core::wire::Message>) -> kiwi_core::ChannelState {
        let mut state = kiwi_core::state::fold::fold(&[], &vec![], 1, None, None);
        state.lead = Some(lead.into());
        state.open_asks = asks;
        state
    }

    #[test]
    fn what_a_seat_is_reminded_of_follows_how_it_lost_track_and_whether_it_leads() {
        let of = |lead: &str, asks, lost| {
            reminder_of(&led(lead, asks), "boss", Given::default(), lost, 2)
        };
        let open = || vec![asked(4, "still open?")];
        let board = "The board you keep as lead:\n#4 question from bo to cy: still open?";
        let says = |text: &str, if_briefed: &str| {
            Some(Reminder {
                text: text.into(),
                if_briefed: if_briefed.into(),
            })
        };
        let talk = kiwi_core::brief::TALK;
        let whole = format!("{talk}\n\n{board}");
        let (restarted, compacted) = (LostTrack::Restarted, LostTrack::Compacted);
        assert_eq!(of("boss", open(), restarted), says("", &whole));
        assert_eq!(of("boss", open(), compacted), says(&whole, &whole));
        for lost in [restarted, compacted] {
            assert_eq!(of("boss", vec![], lost), says("", ""));
        }
        assert_eq!(of("ana", open(), restarted), says("", ""));
        assert_eq!(of("ana", open(), compacted), None);
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn a_lead_that_dies_in_its_first_turn_reads_its_instructions_again_with_the_board_as_it_is_now()
     {
        use kiwi_harness::supervisor::Launch;
        use kiwi_harness::{HarnessKind, Knobs, SessionSpec, SupEvent, Supervisor};
        for now_open in [vec![asked(9, "asked since")], vec![]] {
            let tmp = tempfile::tempdir().unwrap();
            let bin = tmp.path().join("claude");
            let heard = tmp.path().join("heard");
            let script = format!(
                "#!/bin/sh\nread -r line\nprintf '%s\\n' \"$line\" >> '{}'\necho '{}'\nexit 3\n",
                heard.display(),
                json!({ "type": "system", "subtype": "init", "session_id": "s-1", "model": "m" })
            );
            crate::test_program::put_program(&bin, &script);
            let (sup, mut events) = Supervisor::start(Knobs {
                backoff: std::time::Duration::from_millis(300),
                backoff_max: std::time::Duration::from_millis(300),
                fresh_after: 100,
                ..Knobs::default()
            });
            let spec = SessionSpec::new(HarnessKind::Claude, &bin, tmp.path(), "");
            sup.add("lab/boss", Launch::Headless(spec), None);
            let was = led("boss", vec![asked(4, "closed in turn one")]);
            let brief =
                kiwi_core::brief::briefing(&was, "boss", "lab", 2, "kiwi", Given::default());
            assert!(brief.text.contains("closed in turn one"));
            sup.instructions("lab/boss", instructions_of(brief));
            sup.deliver("lab/boss", "stand up");
            let is = led("boss", now_open.clone());
            let mut starts = 0;
            while starts < 3 {
                let e = tokio::time::timeout(std::time::Duration::from_secs(20), events.recv());
                match e.await.expect("an event").expect("the supervisor") {
                    SupEvent::Spawned { .. } => starts += 1,
                    SupEvent::Refused { agent, refused } => {
                        sup.looked(agent, "s-1", refused.at, false);
                    }
                    SupEvent::Reviving { run, .. } => {
                        let given = Given::default();
                        let brief = kiwi_core::brief::hosted_briefing(&is, "boss", "lab", 3, given);
                        sup.instructions("lab/boss", instructions_of(brief));
                        let reminder = reminder_of(&is, "boss", given, LostTrack::Restarted, 3);
                        sup.remind("lab/boss", run, reminder.unwrap());
                    }
                    _ => {}
                }
            }
            sup.shutdown().await;
            let heard = std::fs::read_to_string(&heard).unwrap();
            let again: Vec<&str> = heard.lines().skip(1).collect();
            assert!(!again.is_empty());
            for text in again {
                let count = |what: &str| text.matches(what).count();
                assert_eq!(count("closed in turn one"), 0, "{text}");
                assert_eq!(count("You're boss in the Kiwi Channels"), 1, "{text}");
                assert_eq!(
                    count("The board you keep as lead"),
                    now_open.len(),
                    "{text}"
                );
                assert_eq!(count("asked since"), now_open.len(), "{text}");
            }
        }
    }

    #[test]
    fn a_turn_record_carries_the_session_and_harness() {
        let ev = turn_record(
            "s1",
            true,
            "claude",
            Some("m".into()),
            Path::new("/nonexistent-dir"),
            None,
        );
        assert_eq!(ev["op"], "turn");
        assert_eq!(ev["session"], "s1");
        assert_eq!(ev["harness"], "claude");
        assert_eq!(ev["model"], "m");
        assert!(ev.get("commit").is_none());
    }
}
