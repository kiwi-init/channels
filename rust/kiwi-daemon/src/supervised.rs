//! The daemon's [`Harness`] on top of kiwi-harness's `Supervisor`: an agent's harness
//! starts when it has work, parks when idle, resumes its session, and the session id is
//! kept in the store so a restart resumes it too.

use crate::agent::{BinLookup, DOC_LINE, Harness, Inventory, SAID, UNREAD_MESSAGES, WakeAsk};
use crate::agent_session::{self, Seat};
use crate::harness_path::{self, HarnessPath};
use crate::joined_activity::Env;
use crate::runner_live::{Carry, Handed, LostTrack, Needs, Start, Try, Wanted, instructions_of};
use crate::said::book::New;
use crate::store::Store;
use kiwi_harness::supervisor::{Knobs, Launch, Run, SupEvent, Supervisor};
use kiwi_harness::{AgentEvent, HarnessKind, Part, Permission, Refused, SessionSpec, Told};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{Notify, mpsc};

/// How long an agent that left may go on with the turn it is in.
const LAST_TURN: Duration = Duration::from_secs(6 * 3600);
const LOOKS_WHETHER_OVER: Duration = Duration::from_millis(200);

/// The agents that are here, and which start of each it is. Whoever waited for an agent that was
/// stopped has nothing to say to the one started after it.
#[derive(Default)]
struct Starts {
    here: Mutex<HashMap<String, u64>>,
    last: AtomicU64,
}

impl Starts {
    fn add(&self, id: &str) -> bool {
        let mut here = self.here.lock().unwrap();
        let is_new = !here.contains_key(id);
        if is_new {
            let start = self.last.fetch_add(1, Ordering::Relaxed);
            here.insert(id.to_owned(), start);
        }
        is_new
    }

    fn of(&self, id: &str) -> Option<u64> {
        self.here.lock().unwrap().get(id).copied()
    }

    fn is(&self, id: &str, start: u64) -> bool {
        self.of(id) == Some(start)
    }

    fn end(&self, id: &str) -> bool {
        self.here.lock().unwrap().remove(id).is_some()
    }
}

#[derive(Clone)]
pub struct Supervised {
    sup: Supervisor,
    added: Arc<Starts>,
    active: Arc<Mutex<HashSet<String>>>,
    ended: Arc<Notify>,
    home: PathBuf,
    runners: crate::runner_live::Runners,
    turns: Turns,
    codex: crate::codex_queue::Books,
    kits: crate::kits::Kits,
    pub(crate) ways: crate::seat_wake::Ways,
    env: crate::joined_activity::Env,
}

/// `<channel>/<agent>`, the supervisor's name for an agent.
pub fn agent_id(channel: &str, agent: &str) -> String {
    format!("{channel}/{agent}")
}

fn split(id: &str) -> Option<(&str, &str)> {
    id.split_once('/')
}

/// What the harness is told when an agent wakes.
pub fn nudge(ask: &WakeAsk) -> String {
    if ask.unread == 0 {
        return ask.why.clone();
    }
    if ask.headless {
        let cmd = if ask.lead {
            "kiwi listen --now"
        } else {
            "kiwi listen --now --for-me"
        };
        let waiting = if ask.unread == 1 {
            format!("A message waits for you: read with `{cmd}`.")
        } else {
            format!("{} messages wait for you: read with `{cmd}`.", ask.unread)
        };
        return match ask.why.as_str() {
            "" | UNREAD_MESSAGES => waiting,
            why => format!("{why}\n\n{waiting}"),
        };
    }
    match ask.unread {
        1 => format!(
            "{}: 1 new message in {}. Read it with `kiwi listen`.",
            ask.why, ask.channel
        ),
        n => format!(
            "{}: {n} new messages in {}. Read them with `kiwi listen`.",
            ask.why, ask.channel
        ),
    }
}

/// runner.ts knob: a positive whole number from the environment.
fn knob(name: &str) -> Option<u64> {
    std::env::var(name)
        .ok()
        .filter(|v| !v.starts_with('0'))
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|n| *n > 0)
}

const FAILED_TURN: &str = "Your last turn failed before it finished. Go on with what you were doing; if nothing is left to do, end the turn.";

fn nudge_again(now: &Wanted, carry: &Carry) -> String {
    let mut parts = Vec::new();
    if now.unread > 0 {
        parts.push(nudge(&WakeAsk {
            unread: now.unread,
            lead: now.lead,
            headless: true,
            ..Default::default()
        }));
    } else if carry.failed {
        parts.push(FAILED_TURN.into());
    }
    if now.unread == 0 && now.docs > 0 {
        parts.push(format!("{DOC_LINE}: read it with `kiwi listen --now`."));
    }
    parts.extend(carry.held.iter().cloned());
    if parts.is_empty() {
        parts.push(FAILED_TURN.into());
    }
    parts.join("\n\n")
}

#[derive(Debug, PartialEq)]
enum Look {
    Done,
    Failed,
}

struct Looking {
    ask: Mutex<(u64, Option<WakeAsk>)>,
    again: AtomicBool,
    bell: Arc<Notify>,
}

type Lookers = Arc<Mutex<HashMap<String, Arc<Looking>>>>;

struct Looker {
    all: Lookers,
    id: String,
    mine: Arc<Looking>,
}

impl Drop for Looker {
    fn drop(&mut self) {
        let Ok(mut all) = self.all.lock() else {
            return;
        };
        if all
            .get(&self.id)
            .is_some_and(|l| Arc::ptr_eq(l, &self.mine))
        {
            all.remove(&self.id);
        }
    }
}

#[derive(Clone)]
struct Turns {
    looking: Lookers,
    sup: Supervisor,
    runners: crate::runner_live::Runners,
    added: Arc<Starts>,
    active: Arc<Mutex<HashSet<String>>>,
    home: PathBuf,
    first_ms: u64,
}

impl Turns {
    fn begin(&self, id: String, why: Start, ask: Option<WakeAsk>) {
        if let Some(start) = self.added.of(&id) {
            self.begin_in(start, id, why, ask);
        }
    }

    fn begin_in(&self, start: u64, id: String, why: Start, ask: Option<WakeAsk>) {
        let turns = self.clone();
        if why != Start::Messages {
            tokio::spawn(async move { turns.when_it_may(&id, start, why, ask).await });
            return;
        }
        let looker = {
            let mut all = self.looking.lock().unwrap();
            if let Some(looking) = all.get(&id) {
                *looking.ask.lock().unwrap() = (start, ask);
                looking.again.store(true, Ordering::Relaxed);
                looking.bell.notify_one();
                return;
            }
            let mine = Arc::new(Looking {
                ask: Mutex::new((start, ask)),
                again: AtomicBool::new(false),
                bell: Arc::default(),
            });
            all.insert(id.clone(), mine.clone());
            Looker {
                all: self.looking.clone(),
                id,
                mine,
            }
        };
        tokio::spawn(async move { turns.look(looker).await });
    }

    async fn look(&self, looker: Looker) {
        let (id, looking) = (looker.id.as_str(), looker.mine.as_ref());
        let mut pause = crate::runner_live::first_pause(self.first_ms);
        loop {
            looking.again.store(false, Ordering::Relaxed);
            let (start, ask) = looking.ask.lock().unwrap().clone();
            let seen = self.when_it_may(id, start, Start::Messages, ask).await;
            if seen == Look::Failed && self.added.is(id, start) {
                let _ = tokio::time::timeout(pause, looking.bell.notified()).await;
                pause = (pause * 2).min(Duration::from_millis(self.first_ms * 10));
                continue;
            }
            let mut all = self.looking.lock().unwrap();
            if !looking.again.load(Ordering::Relaxed) {
                all.remove(id);
                return;
            }
        }
    }

    fn after(&self, id: &str) {
        let Some(start) = self.added.of(id) else {
            return;
        };
        let (turns, agent) = (self.clone(), id.to_string());
        let home = self.home.clone();
        self.runners
            .after_turn(id, self.first_ms, home, move |why| {
                turns.begin_in(start, agent, why, None)
            });
    }

    /// What ends a wait of this kind of start before its time.
    fn bell(&self, id: &str, why: &Start) -> Arc<Notify> {
        match why {
            Start::Retry(_) => self.runners.sooner(id),
            Start::Messages => {
                let all = self.looking.lock().unwrap();
                all.get(id).map(|l| l.bell.clone()).unwrap_or_default()
            }
            _ => Arc::default(),
        }
    }

    async fn when_it_may(
        &self,
        id: &str,
        start: u64,
        why: Start,
        mut ask: Option<WakeAsk>,
    ) -> Look {
        let Some((channel, agent)) = split(id) else {
            return Look::Done;
        };
        let headless = ask.as_ref().is_none_or(|ask| ask.headless);
        let mut now = loop {
            while self.runners.is_leaving(id) {
                if !self.added.is(id, start) {
                    return Look::Done;
                }
                tokio::time::sleep(LOOKS_WHETHER_OVER).await;
            }
            let now = self.runners.wanted(channel, agent).await;
            if !self.added.is(id, start) {
                return Look::Done;
            }
            if headless && why == Start::Messages {
                match now.as_ref().filter(|w| !w.offline).map(|w| w.unread) {
                    None => return Look::Failed,
                    Some(0) => return Look::Done,
                    Some(_) => {}
                }
            }
            match self.runners.start(id, &why, now.as_ref(), self.first_ms) {
                Try::Now => break now,
                Try::Later if self.runners.is_leaving(id) => {}
                Try::Later => return Look::Done,
                Try::After(wait) => {
                    let bell = self.bell(id, &why);
                    let _ = tokio::time::timeout(wait, bell.notified()).await;
                }
            }
        };
        let in_order = self.runners.in_order(id);
        let _turn = in_order.lock().await;
        if !self.added.is(id, start) {
            return Look::Done;
        }
        self.active.lock().unwrap().insert(id.to_string());
        let gave = match headless {
            true if why != Start::First => {
                let gave = self.give(id, start, ask.as_ref(), now.as_mut()).await;
                if !self.added.is(id, start) {
                    return Look::Done;
                }
                gave
            }
            _ => false,
        };
        let more = now.as_ref().is_some_and(|w| w.unread > 0 || w.docs > 0);
        let news = matches!(why, Start::Messages | Start::Again(_) | Start::Retry(_));
        if why == Start::Said || (gave && news && !more && !self.runners.holds(id)) {
            return Look::Done;
        }
        if news && !gave && why == Start::Messages && now.as_ref().is_some_and(|w| w.unread == 0) {
            return Look::Done;
        }
        let part = now.as_ref().and_then(|now| now.part.clone());
        let carry = self.runners.carry(id);
        let brief = ask.as_mut().and_then(|ask| {
            let standing = ask.standing.take()?;
            let first = !ask.why.is_empty() && !self.runners.is_told(id);
            let purpose = ask.purpose.take();
            first.then(|| {
                instructions_of(kiwi_core::brief::Briefing {
                    text: std::mem::take(&mut ask.why),
                    standing,
                    purpose,
                })
            })
        });
        match brief {
            Some(brief) => {
                self.runners.handed(id, Handed::First, brief.part.clone());
                self.sup.instructions(id, brief);
            }
            None if headless && !self.hand_over(id, start, ask.as_ref(), part.as_ref()).await => {
                return Look::Done;
            }
            None => {}
        }
        let waits = now.as_ref().filter(|now| headless && now.unread > 0);
        let latest = waits.and_then(|now| now.latest);
        let text = if let Some(mut ask) = ask {
            if headless {
                let told = why != Start::Messages && self.runners.has_named(id, latest);
                ask.unread = now.as_ref().filter(|_| !told).map_or(0, |now| now.unread);
                ask.lead = now.as_ref().map_or(ask.lead, |now| now.lead);
            }
            self.runners
                .delivered(id, &ask.harness, ask.model.as_deref(), &ask.dir);
            let text = nudge(&ask);
            let held = carry.held.into_iter().filter(|held| *held != text);
            [text.clone()]
                .into_iter()
                .chain(held)
                .collect::<Vec<_>>()
                .join("\n\n")
        } else {
            let text = nudge_again(&now.unwrap_or_default(), &carry);
            append_agent_log(&self.home, agent, &format!("nudging {agent} again: {text}"));
            self.runners.renudged(id);
            text
        };
        let text = match text.is_empty() && self.runners.needs(id, None) == Needs::Instructions {
            true => format!("You're {agent} in \"{channel}\". Check `kiwi listen --now`."),
            false => text,
        };
        self.runners.named(id, latest);
        let harness = self.runners.provider(id);
        crate::agent_session::tape_prompt(&self.home, id, &harness, &text);
        self.sup.deliver(id, text);
        Look::Done
    }
}

const BRIEF_WAIT: Duration = Duration::from_secs(3);
const BRIEF_WAIT_MAX: Duration = Duration::from_secs(60);

/// When to look again at a channel that can't be read: after longer and longer rests, with the
/// last look, and what it takes, inside the time there is.
struct Looks {
    most: Duration,
    pause: Duration,
}

impl Looks {
    fn may_take(&self, waited: Duration) -> Duration {
        match waited.is_zero() {
            true => BRIEF_WAIT,
            false => BRIEF_WAIT.min(self.most.saturating_sub(waited)),
        }
    }

    fn rest(&mut self, waited: Duration) -> Option<Duration> {
        let left = self.most.checked_sub(waited).filter(|l| !l.is_zero())?;
        let until_last = match left > BRIEF_WAIT {
            true => left - BRIEF_WAIT,
            false => left,
        };
        let pause = self.pause;
        self.pause *= 2;
        Some(pause.min(until_last))
    }
}

impl Turns {
    async fn give(
        &self,
        id: &str,
        start: u64,
        ask: Option<&WakeAsk>,
        now: Option<&mut Wanted>,
    ) -> bool {
        let (Some((channel, agent)), Some(shared)) = (split(id), self.runners.shared()) else {
            return false;
        };
        let store = &shared.store;
        let access = shared.access(channel, agent);
        let room = access.as_ref().map(|a| a.room.clone()).unwrap_or_default();
        let mut heard = Vec::new();
        let part = now.as_ref().and_then(|now| now.part.clone());
        if let Some(now) = now {
            let mut read = Vec::new();
            for l in std::mem::take(&mut now.people) {
                let new = New {
                    room: &room,
                    by: &l.by,
                    channel,
                    agent,
                    payload: &l.payload,
                };
                match store.said_heard(&new, l.seq) {
                    Ok(n) => heard.extend(n),
                    Err(_) => continue,
                }
                read.push(l.seq);
            }
            let marked = access.is_none_or(|a| {
                store
                    .positions_of(&room, &a.id, store.history(&room), Some(&shared.home))
                    .seen_mark(&shared.home, channel, agent, &read)
                    .is_ok()
            });
            if marked {
                now.unread = now.unread.saturating_sub(read.len());
            }
            if now.unread == 0
                && let Some(last) = read.last().copied()
                && let Some(seat) = shared.session(channel, agent)
            {
                tokio::spawn(async move { seat.lock().await.mark_read(last).await });
            }
        }
        let mut rows = store
            .said_in(channel, agent, &["waiting", "lost", "given"])
            .unwrap_or_default();
        rows.retain(|s| s.state != "given" || heard.contains(&s.n));
        if rows.is_empty() {
            return false;
        }
        match ask {
            Some(ask) => {
                self.runners
                    .delivered(id, &ask.harness, ask.model.as_deref(), &ask.dir);
            }
            None => self.runners.renudged(id),
        }
        if !self.hand_over(id, start, ask, part.as_ref()).await {
            return false;
        }
        let rights = crate::said::rights(&shared, channel, agent).await;
        let mut gave = false;
        for s in rows {
            let words = crate::said::words(&s);
            let had = s.state == "lost" && self.was_told(&shared, id, &words, &s).await;
            if !self.added.is(id, start) {
                return gave;
            }
            if s.state != "given" {
                if let Err(why) = rights.allow(&s) {
                    let _ = store.said_set(s.n, &s.state, "failed", Some(&why));
                    continue;
                }
                if !store.said_take(s.n).unwrap_or(false) {
                    continue;
                }
            }
            let said = match crate::said::given(store, &s) {
                Ok(said) => said,
                Err(why) => {
                    let _ = store.said_set(s.n, "given", "failed", Some(&why));
                    continue;
                }
            };
            let said = match had {
                true => crate::said::go_on(&said.text).as_str().into(),
                false => said,
            };
            let harness = self.runners.provider(id);
            crate::agent_session::tape_prompt(&self.home, id, &harness, &said.text);
            self.sup.say(id, said, s.n.to_string());
            gave = true;
        }
        shared.said.ring();
        gave
    }

    /// Gives the harness the instructions as they are now, for a session that has to read them.
    /// Without any, the message waits up to a minute, and then the saved ones have to do.
    /// A session that was told gets the saved ones too after a start, in case its program can't
    /// resume it and opens another. False when the agent was stopped or left meanwhile.
    async fn hand_over(
        &self,
        id: &str,
        start: u64,
        ask: Option<&WakeAsk>,
        now: Option<&Part>,
    ) -> bool {
        let Some((channel, agent)) = split(id) else {
            return false;
        };
        let is_here = || self.added.is(id, start);
        let needs = self.runners.needs(id, now);
        let most = match needs {
            Needs::Nothing => return is_here(),
            Needs::ALook => Duration::ZERO,
            Needs::Instructions => Duration::from_millis(self.first_ms * 2).min(BRIEF_WAIT_MAX),
        };
        let since = Instant::now();
        let pause = crate::runner_live::first_pause(self.first_ms);
        let mut looks = Looks { most, pause };
        let mut waited = Duration::ZERO;
        let mut said = false;
        let now = loop {
            let look = self.runners.instructions(channel, agent);
            let now = tokio::time::timeout(looks.may_take(waited), look)
                .await
                .ok()
                .flatten();
            if !is_here() {
                return false;
            }
            let rest = match now {
                Some(_) => None,
                None => looks.rest(since.elapsed()),
            };
            let Some(rest) = rest else {
                break now;
            };
            if !std::mem::replace(&mut said, true) {
                let line = format!(
                    "the channel can't be read, so what {agent} is told waits for its instructions, {} s at most",
                    most.as_secs()
                );
                append_agent_log(&self.home, agent, &line);
            }
            tokio::time::sleep(rest).await;
            waited = since.elapsed();
        };
        let saved = || {
            let text = ask?.brief.clone().filter(|text| !text.is_empty())?;
            (!self.runners.was_handed(id)).then(|| text.into())
        };
        if let Some(now) = now.or_else(|| saved().map(instructions_of)) {
            self.runners.handed(id, Handed::Read, now.part.clone());
            self.sup.instructions(id, now);
        }
        true
    }

    /// A turn with the instructions came to nothing. Claude Code and Codex may have kept the
    /// prompt in their session all the same, and then it has them. Nothing is written to them
    /// until this has answered.
    async fn look_whether_kept(&self, id: &str, refused: &Refused) {
        let session = self.runners.session(id).unwrap_or_default();
        let look = tokio::time::timeout(BRIEF_WAIT, self.was_kept(id, refused));
        let kept = look.await.unwrap_or(false);
        self.sup.looked(id, session, refused.at, kept);
    }

    async fn was_kept(&self, id: &str, refused: &Refused) -> bool {
        let Some(shared) = self.runners.shared() else {
            return false;
        };
        let at = refused.at.duration_since(std::time::UNIX_EPOCH);
        let at = at.map_or(0, |at| at.as_millis() as i64);
        let has = agent_session::program_kept;
        self.in_session(&shared, id, &refused.prompt, at, has).await
    }

    async fn was_told(
        &self,
        shared: &crate::Shared,
        id: &str,
        words: &str,
        s: &crate::said::book::Said,
    ) -> bool {
        let since = s.given.unwrap_or(s.at);
        self.in_session(shared, id, words, since, agent_session::was_told)
            .await
    }

    async fn in_session(
        &self,
        shared: &crate::Shared,
        id: &str,
        words: &str,
        since: i64,
        has: fn(&std::path::Path, &Env, &Seat, &str, i64) -> bool,
    ) -> bool {
        let Some((channel, agent)) = split(id) else {
            return false;
        };
        let Some(h) = shared.agent(channel, agent) else {
            return false;
        };
        let kept = shared.store.agents().unwrap_or_default();
        let kept = kept
            .into_iter()
            .find(|r| r.channel == channel && r.agent == agent)
            .and_then(|r| r.session);
        let seat = Seat {
            id: id.to_owned(),
            harness: h.spec.harness.clone(),
            session: self.runners.session(id).or(kept),
            dir: h.spec.dir.to_string_lossy().into_owned(),
        };
        let (home, words) = (self.home.clone(), words.to_owned());
        let env = self.runners.env.clone();
        crate::codex_queue::off_thread(move || {
            let env = env.get_or_init(|| std::env::vars().collect());
            has(&home, env, &seat, &words, since)
        })
        .await
        .unwrap_or(false)
    }
}

#[derive(Default)]
struct Closing {
    ids: Vec<i64>,
    text: Vec<String>,
    tools: bool,
}

#[derive(Default)]
struct Closings(HashMap<String, Closing>);

impl Closings {
    fn hear(&mut self, runners: &crate::runner_live::Runners, e: &SupEvent) {
        let Some(shared) = runners.shared() else {
            return;
        };
        let store = &shared.store;
        match e {
            SupEvent::Answering { agent, ids } => {
                let mine = self.0.entry(agent.clone()).or_default();
                mine.ids = ids.iter().filter_map(|n| n.parse().ok()).collect();
            }
            SupEvent::Agent { agent, event } => match event {
                AgentEvent::Text { text } | AgentEvent::Note { text } => {
                    let mine = self.0.entry(agent.clone()).or_default();
                    mine.text.push(text.trim().to_owned());
                }
                AgentEvent::Tool { .. } => {
                    let mine = self.0.entry(agent.clone()).or_default();
                    mine.text.clear();
                    mine.tools = true;
                }
                AgentEvent::OwnTurn => {
                    let mine = self.0.entry(agent.clone()).or_default();
                    mine.text.clear();
                    mine.tools = false;
                    if let Some((channel, name)) = split(agent) {
                        let _ = store.said_no_posts(channel, name);
                    }
                }
                AgentEvent::TurnEnd {
                    ok, result, error, ..
                } => {
                    let mine = self.0.remove(agent).unwrap_or_default();
                    let Some((channel, name)) = split(agent) else {
                        return;
                    };
                    let mut text = mine.text;
                    text.retain(|t| !t.is_empty());
                    let text = match text.is_empty() {
                        true => result.clone().unwrap_or_default(),
                        false => text.join("\n\n"),
                    };
                    let limit = !mine.tools
                        && crate::turn_reason::limit_in_answer(Some(&text), crate::store::now_ms())
                            .is_some();
                    if *ok && !limit {
                        let id = crate::session::send::uuid();
                        let done = store.said_answer(channel, name, &mine.ids, &text, &id);
                        if let Err(e) = done {
                            crate::log(format!("{agent}: couldn't save its answer: {e}"));
                        }
                    } else {
                        let _ = store.said_no_posts(channel, name);
                        let cut = crate::runner_live::interrupted(error.as_deref());
                        let to = if cut { "failed" } else { "lost" };
                        let why = error.as_deref().or(limit.then_some(text.as_str()));
                        for n in mine.ids {
                            let _ = store.said_set(n, "given", to, why);
                        }
                    }
                    shared.said.ring();
                }
                _ => {}
            },
            SupEvent::Failed {
                agent,
                error,
                given_again: false,
            } => self.drop_all(&shared, agent, "failed", error),
            SupEvent::Stuck { agent, .. } => {
                self.drop_all(&shared, agent, "failed", "its harness stopped answering");
            }
            SupEvent::Ended { agent } => {
                self.drop_all(&shared, agent, "lost", "its session ended");
            }
            _ => {}
        }
    }

    fn drop_all(&mut self, shared: &crate::Shared, id: &str, to: &str, why: &str) {
        self.0.remove(id);
        if let Some((channel, agent)) = split(id) {
            let _ = shared
                .store
                .said_move(channel, agent, &["given"], to, Some(why));
            let _ = shared.store.said_no_posts(channel, agent);
            shared.said.ring();
        }
    }
}

fn ensure_kiwi_shim(home: &std::path::Path) -> Option<String> {
    let exe = crate::paths::own_exe().ok()?;
    let dir = home.join("agents").join("bin");
    std::fs::create_dir_all(&dir).ok()?;
    let exe_str = exe.to_string_lossy();
    let quoted = kiwi_core::claude_hooks::shell_quote(&exe_str);
    let sh = format!("#!/bin/sh\nexec {quoted} \"$@\"\n");
    put_shim(&dir.join("kiwi"), &sh);
    #[cfg(windows)]
    {
        let escaped = exe_str.replace('"', "\"\"");
        let cmd = format!("@echo off\r\n\"{escaped}\" %*\r\n");
        put_shim(&dir.join("kiwi.cmd"), &cmd);
    }
    Some(dir.to_string_lossy().into_owned())
}

static ONE_SHIM: Mutex<()> = Mutex::new(());

fn put_shim(path: &std::path::Path, text: &str) {
    let _one = ONE_SHIM.lock();
    if starts_as(path, text) {
        return;
    }
    if let Err(e) = crate::paths::write_program(path, text.as_bytes()) {
        crate::log(format!("couldn't write {}: {e}", path.display()));
    }
}

fn starts_as(path: &std::path::Path, text: &str) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if !std::fs::metadata(path).is_ok_and(|m| m.permissions().mode() & 0o100 != 0) {
            return false;
        }
    }
    std::fs::read(path).is_ok_and(|now| now == text.as_bytes())
}

fn append_agent_log(home: &std::path::Path, agent: &str, line: &str) {
    use std::io::Write;
    let dir = home.join("agents").join("logs");
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join(format!("{agent}.log"));
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    {
        let _ = writeln!(f, "{} kiwi run: {line}", crate::store::now_ms());
    }
}

fn sync_runner_session(home: &std::path::Path, channel: &str, agent: &str, session: Option<&str>) {
    let path = home.join("agents").join("runners.json");
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return;
    };
    let Ok(mut list) = serde_json::from_str::<Vec<serde_json::Value>>(&raw) else {
        return;
    };
    let mut changed = false;
    for entry in &mut list {
        let Some(obj) = entry.as_object_mut() else {
            continue;
        };
        if obj.get("alias").and_then(|v| v.as_str()) == Some(channel)
            && obj.get("as").and_then(|v| v.as_str()) == Some(agent)
        {
            match session {
                Some(s) => {
                    if obj.get("session").and_then(|v| v.as_str()) != Some(s) {
                        obj.insert("session".into(), serde_json::json!(s));
                        changed = true;
                    }
                }
                None => {
                    if obj.remove("session").is_some() {
                        changed = true;
                    }
                }
            }
        }
    }
    if changed {
        if let Ok(text) = serde_json::to_string_pretty(&list) {
            let _ = crate::paths::write_private(&path, format!("{text}\n").as_bytes());
        }
    }
}

impl Supervised {
    pub fn start(home: PathBuf, store: Store, runners: crate::runner_live::Runners) -> Supervised {
        let renudge_ms = knob("KIWI_RENUDGE_MS").unwrap_or(crate::runner_live::RENUDGE_MS);
        let mut knobs = Knobs::default();
        if let Some(ms) = knob("KIWI_TURN_STALL_MS") {
            knobs.stall = std::time::Duration::from_millis(ms);
        }
        Supervised::start_with(home, store, runners, renudge_ms, knobs)
    }

    pub(crate) fn start_with(
        home: PathBuf,
        store: Store,
        runners: crate::runner_live::Runners,
        renudge_ms: u64,
        knobs: Knobs,
    ) -> Supervised {
        let (sup, events) = Supervisor::start(knobs);
        let added = Arc::new(Starts::default());
        let active = Arc::new(Mutex::new(HashSet::new()));
        let ended = Arc::new(Notify::new());
        let turns = Turns {
            looking: Default::default(),
            sup: sup.clone(),
            runners: runners.clone(),
            added: added.clone(),
            active: active.clone(),
            home: home.clone(),
            first_ms: renudge_ms,
        };
        tokio::spawn(keep_sessions(
            home.clone(),
            store.clone(),
            events,
            active.clone(),
            ended.clone(),
            runners.clone(),
            turns.clone(),
        ));
        let ways = crate::seat_wake::Ways::new(store);
        Supervised {
            kits: crate::kits::Kits::new(&home),
            sup,
            added,
            active,
            ended,
            home,
            runners,
            turns,
            codex: Default::default(),
            ways,
            env: std::env::vars().collect(),
        }
    }

    fn spec(&self, ask: &WakeAsk, kind: HarnessKind) -> Result<SessionSpec, String> {
        self.spec_in(ask, kind, &HarnessPath::here())
    }

    fn lookup_in(&self, ask: &WakeAsk, at: HarnessPath) -> Option<BinLookup> {
        if ask.bin.is_some() {
            return None;
        }
        let kind = HarnessKind::from_str(&ask.harness).ok()?;
        let caller = ask.path.clone();
        Some(Box::pin(async move {
            harness_path::find_harness_in(at, kind, caller)
                .await
                .found(kind.label(), "isn't installed on this computer")
        }))
    }

    fn spec_in(
        &self,
        ask: &WakeAsk,
        kind: HarnessKind,
        at: &HarnessPath,
    ) -> Result<SessionSpec, String> {
        let caller = ask.path.as_deref();
        let search = at.joined(caller);
        let bin = ask
            .bin
            .clone()
            .ok_or_else(|| format!("{} wasn't looked for before it was started", kind.label()))?;
        let mut spec = SessionSpec::new(kind, bin, &ask.dir, ask.brief.clone().unwrap_or_default());
        spec.permission = Permission::Bypass;
        spec.model = ask
            .model
            .clone()
            .filter(|m| !m.is_empty() && m != "default");
        spec.effort = ask.effort.clone().filter(|e| !e.is_empty());
        let home = self.home.to_string_lossy().into_owned();
        let shim = ensure_kiwi_shim(&self.home);
        let mut parent: Vec<(String, String)> = std::env::vars().collect();
        parent.retain(|(k, _)| !k.eq_ignore_ascii_case("PATH"));
        parent.push(("PATH".into(), search));
        let mut seat: Vec<(&str, &str)> = vec![
            ("CHANNELS_HOME", home.as_str()),
            ("KIWI_HOME", home.as_str()),
            ("CHANNELS_CHANNEL", ask.channel.as_str()),
            ("KIWI_CHANNEL", ask.channel.as_str()),
            ("CHANNELS_AS", ask.agent.as_str()),
            ("KIWI_AS", ask.agent.as_str()),
        ];
        if let Some(tok) = ask.token.as_deref().filter(|t| !t.is_empty()) {
            seat.push(("KIWI_SEAT_TOKEN", tok));
            seat.push(("CHANNELS_SEAT_TOKEN", tok));
        }
        if ask.headless {
            seat.push(("KIWI_HEADLESS", "1"));
        }
        if let Some(r) = ask.relay.as_deref().filter(|r| !r.is_empty()) {
            seat.push(("KIWI_RELAY", r));
        }
        for (k, v) in &ask.extra_env {
            seat.push((k.as_str(), v.as_str()));
        }
        spec.env = kiwi_harness::env::agent_env(parent, &seat, shim.as_deref());
        Ok(spec)
    }
}

impl Supervised {
    pub(crate) fn wake_joined(&self, channel: String, agent: String) {
        let (runners, home) = (self.runners.clone(), self.home.clone());
        let (books, ways) = (self.codex.clone(), self.ways.clone());
        let since = ways.clock();
        tokio::spawn(async move {
            let open = ways
                .open_or_wait(&runners, &home, &channel, &agent, since)
                .await;
            if !open {
                return;
            }
            let Some(unread) = crate::seat_wake::unread(&runners, &home, &channel, &agent).await
            else {
                ways.waits(&home, &channel, &agent, since).await;
                return;
            };
            if unread.is_empty() {
                ways.settled(&channel, &agent, since);
                return;
            }
            let woke = {
                let env = std::env::vars().collect();
                let live = crate::codex_queue::Live::new(
                    &home,
                    &channel,
                    &agent,
                    runners,
                    env,
                    crate::codex_queue::WAKE_RUN,
                )
                .began(since);
                crate::seat_wake::wake(&live, &books, unread, 0).await
            };
            if !woke {
                ways.waits(&home, &channel, &agent, since).await;
            }
        });
    }
}

impl Harness for Supervised {
    fn bin_lookup(&self, ask: &WakeAsk) -> Option<BinLookup> {
        self.lookup_in(ask, HarnessPath::here())
    }

    fn wake(&self, ask: WakeAsk) -> Result<(), String> {
        if ask.harness == "none" {
            // A joined seat: its harness runs outside the daemon, woken the way its record
            // says (wake.ts seatWakes), only for what it hasn't read.
            if ![UNREAD_MESSAGES, DOC_LINE].contains(&ask.why.as_str()) {
                return Err(format!(
                    "{} runs outside the daemon, so it is woken only for messages and docs",
                    ask.agent
                ));
            }
            self.wake_joined(ask.channel, ask.agent);
            return Ok(());
        }
        let kind = HarnessKind::from_str(&ask.harness)?;
        let id = agent_id(&ask.channel, &ask.agent);
        let first = self.added.add(&id);
        if first {
            self.runners
                .in_session(&id, ask.session.as_deref(), Told::No);
            self.runners.handed(&id, Handed::None, None);
            if ask.why != UNREAD_MESSAGES {
                self.active.lock().unwrap().insert(id.clone());
            }
            match self.spec(&ask, kind) {
                Ok(spec) => {
                    let launch = Launch::Headless(spec);
                    self.sup.add(id.clone(), launch, ask.session.clone());
                    let store = self.runners.shared().map(|shared| shared.store.clone());
                    let told = store.as_ref();
                    let told = told.and_then(|s| s.told(&ask.channel, &ask.agent).ok()?);
                    let again = ask.standing.is_some() && !ask.why.is_empty();
                    if let Some(told) = told.filter(|t| ask.session.as_ref() == Some(t) && !again) {
                        let part =
                            store.and_then(|s| s.told_part(&ask.channel, &ask.agent).ok()?);
                        let part = part.as_deref().and_then(Part::read);
                        self.runners
                            .in_session(&id, Some(&told), Told::Yes(part.clone()));
                        self.sup.told(id.clone(), told, part);
                    }
                }
                Err(e) => {
                    self.added.end(&id);
                    self.active.lock().unwrap().remove(&id);
                    return Err(e);
                }
            }
        }
        let why = match ask.why.as_str() {
            UNREAD_MESSAGES => Start::Messages,
            DOC_LINE => Start::Doc,
            SAID => Start::Said,
            _ if first && ask.standing.is_some() => Start::First,
            due => Start::Due(due.to_string()),
        };
        if why == Start::First {
            self.runners
                .delivered(&id, &ask.harness, ask.model.as_deref(), &ask.dir);
        }
        self.turns.begin(id, why, Some(ask));
        Ok(())
    }

    fn leaves(&self, channel: &str, agent: &str) {
        self.runners.leaves(&agent_id(channel, agent));
    }

    fn stays(&self, channel: &str, agent: &str) {
        self.runners.stays(&agent_id(channel, agent));
    }

    fn last_turns(&self) -> Vec<PathBuf> {
        self.runners.last_turns()
    }

    fn park(&self, channel: &str, agent: &str) {
        let id = agent_id(channel, agent);
        if self.runners.is_leaving(&id) && self.runners.busy(&id) {
            let (me, channel, agent) = (self.clone(), channel.to_owned(), agent.to_owned());
            tokio::spawn(async move {
                let until = std::time::Instant::now() + LAST_TURN;
                while me.runners.is_leaving(&id)
                    && me.runners.busy(&id)
                    && std::time::Instant::now() < until
                {
                    tokio::time::sleep(LOOKS_WHETHER_OVER).await;
                }
                if me.runners.is_leaving(&id) {
                    me.runners.idle(&id);
                    me.park(&channel, &agent);
                }
            });
            return;
        }
        self.codex.forget(channel, agent);
        if self.added.end(&id) {
            self.sup.end(id);
        }
    }

    fn unheard(&self, channel: &str, agent: &str, why: &str) {
        if let Some(shared) = self.runners.shared() {
            let open = ["waiting", "lost", "given"];
            let _ = shared
                .store
                .said_move(channel, agent, &open, "failed", Some(why));
            shared.said.ring();
        }
    }

    fn mid_turn(&self, channel: &str, agent: &str) -> bool {
        self.runners.busy(&agent_id(channel, agent))
    }

    fn seat_gone(&self, channel: &str, agent: &str, token: Option<&str>) {
        self.park(channel, agent);
        self.ways.forget(channel, agent);
        append_agent_log(
            &self.home,
            agent,
            &format!("{agent} in {channel} lost its seat; stopping its harness"),
        );
        let Some(token) = token.filter(|t| !t.is_empty()) else {
            return;
        };
        let key = crate::hooks::seats::key_of(token);
        let _ = crate::hooks::config::update(&self.home, |cfg| {
            kiwi_core::seat_hold::release(cfg, channel, agent, &key, |_| false)
        });
    }

    fn is_live(&self, channel: &str, agent: &str) -> bool {
        let id = agent_id(channel, agent);
        self.active.lock().unwrap().contains(&id)
    }

    fn hosted_session(&self, channel: &str, agent: &str) -> Option<String> {
        self.runners.session(&agent_id(channel, agent))
    }

    fn ended_notify(&self) -> Option<Arc<Notify>> {
        Some(self.ended.clone())
    }

    fn inventory(&self) -> Inventory {
        Box::pin(self.kits.clone().rows(HarnessPath::here()))
    }

    fn joined_reach(&self, channel: &str, agent: &str, working: bool) -> crate::agent::JoinedReach {
        let reach = self
            .runners
            .shared()
            .map(|shared| crate::seat_wake::joined_reach(&shared, channel, agent, working))
            .unwrap_or_default();
        crate::agent::JoinedReach {
            late: self.ways.late(&self.home, channel, agent),
            ..reach
        }
    }

    fn take_late(&self, channel: &str, agent: &str) -> bool {
        self.ways.take_late(channel, agent)
    }

    fn joined_activity(&self, channel: &str, agent: &str) -> crate::agent::JoinedActivity {
        self.runners
            .shared()
            .map(|shared| {
                crate::seat_wake::joined_activity(
                    &shared,
                    &self.ways.reads,
                    &self.env,
                    channel,
                    agent,
                )
            })
            .unwrap_or_default()
    }
}

const BOARD_READ: std::time::Duration = std::time::Duration::from_secs(2);

fn lost_track(e: &SupEvent) -> Option<(&str, Run, LostTrack)> {
    match e {
        SupEvent::Reviving { agent, run, .. } => Some((agent, *run, LostTrack::Restarted)),
        SupEvent::Compacted { agent, run } => Some((agent, *run, LostTrack::Compacted)),
        _ => None,
    }
}

#[allow(clippy::too_many_arguments)]
async fn keep_sessions(
    home: PathBuf,
    store: Store,
    mut events: mpsc::UnboundedReceiver<SupEvent>,
    active: Arc<Mutex<HashSet<String>>>,
    ended: Arc<Notify>,
    runners: crate::runner_live::Runners,
    turns: Turns,
) {
    let mut tapes = crate::agent_session::Tapes::new(&home);
    let mut closings = Closings::default();
    while let Some(e) = events.recv().await {
        closings.hear(&runners, &e);
        match &e {
            SupEvent::Spawned { agent, .. } => runners.began(agent),
            SupEvent::Unanswered { agent, error } => runners.unanswered(agent, error),
            SupEvent::BackgroundCut { agent, after } => runners.background_cut(agent, *after),
            SupEvent::Failed {
                agent,
                given_again: true,
                ..
            } => {
                runners.stopped(agent, true);
            }
            SupEvent::Failed { agent, .. } | SupEvent::Stuck { agent, .. } => {
                let blocked = runners.stopped(agent, false);
                if blocked {
                    turns.after(agent);
                }
            }
            _ => {}
        }
        if let SupEvent::Agent { agent, event } = &e {
            runners.event(agent, event);
            tapes.event(agent, &runners.provider(agent), event);
            runners.works(agent, event, turns.first_ms, Instant::now());
            if matches!(event, AgentEvent::TurnEnd { .. }) {
                turns.after(agent);
            }
        }
        if let Some((id, run, lost)) = lost_track(&e)
            && let Some((channel, name)) = split(id)
            && let Some(start) = turns.added.of(id)
        {
            let (r, sup, id) = (runners.clone(), turns.sup.clone(), id.to_string());
            let added = turns.added.clone();
            let (channel, name) = (channel.to_string(), name.to_string());
            let wait = match &e {
                SupEvent::Reviving { after, .. } => after.saturating_sub(BOARD_READ),
                _ => std::time::Duration::ZERO,
            };
            tokio::spawn(async move {
                tokio::time::sleep(wait).await;
                let (now, reminder) = r.standing(&channel, &name, lost).await;
                if !added.is(&id, start) {
                    return;
                }
                let first = r.has_its_first(&id);
                if let Some(now) = now.filter(|_| !first) {
                    r.handed(&id, Handed::Read, now.part.clone());
                    sup.instructions(&id, now);
                }
                if let Some(mut reminder) = reminder {
                    if first {
                        reminder.text.clone_from(&reminder.if_briefed);
                    }
                    sup.remind(id, run, reminder);
                }
            });
        }
        if let SupEvent::Stalled { agent, quiet } = &e
            && let Some((_, name)) = split(agent)
        {
            append_agent_log(
                &home,
                name,
                &format!(
                    "{} gave no sign of life for {}s in a turn; restarting it",
                    runners.provider(agent),
                    quiet.as_secs()
                ),
            );
        }
        if let SupEvent::Stuck { agent, stalls } = &e
            && let Some((channel, name)) = split(agent)
        {
            let provider = runners.provider(agent);
            let log = home.join("agents").join("logs").join(format!("{name}.log"));
            let text = format!(
                "**{name} is stuck.** Its {provider} hung {stalls} times on the same work, so Kiwi stopped restarting it. It starts again when something new comes in. Its log: `{}`",
                log.display()
            );
            let (r, channel, name) = (runners.clone(), channel.to_string(), name.to_string());
            tokio::spawn(async move {
                let lead = r.wanted(&channel, &name).await.and_then(|w| w.lead_name);
                r.tell(&channel, &name, lead, text);
            });
        }
        if let SupEvent::Ended { agent } = &e {
            runners.forget(agent);
            active.lock().unwrap().remove(agent);
            ended.notify_waiters();
            continue;
        }
        match &e {
            SupEvent::Agent { agent, event } => {
                if let Some((_, name)) = split(agent)
                    && !event.is_detail()
                {
                    append_agent_log(&home, name, &event.log_line());
                }
            }
            SupEvent::Unanswered { agent, error } => {
                if let Some((_, name)) = split(agent) {
                    let line = AgentEvent::turn_failed(error).log_line();
                    append_agent_log(&home, name, &line);
                }
            }
            SupEvent::Failed { agent, error, .. } => {
                if let Some((_, name)) = split(agent) {
                    append_agent_log(&home, name, &format!("harness didn't start: {error}"));
                }
            }
            SupEvent::Stuck { agent, stalls } => {
                if let Some((_, name)) = split(agent) {
                    append_agent_log(
                        &home,
                        name,
                        &format!(
                            "hung {stalls} times on the same work; not restarting it until something new comes in"
                        ),
                    );
                }
            }
            _ => {}
        }
        let (id, session, told) = match &e {
            SupEvent::Session {
                agent,
                session,
                told,
            } => (agent, session.clone(), told.clone()),
            SupEvent::SessionDropped { agent, .. } => (agent, None, Told::No),
            SupEvent::Refused { agent, refused } => {
                let (turns, id, refused) = (turns.clone(), agent.clone(), refused.clone());
                tokio::spawn(async move { turns.look_whether_kept(&id, &refused).await });
                continue;
            }
            SupEvent::Parked { agent, .. } | SupEvent::Reviving { agent, .. } => {
                runners.ended(agent);
                continue;
            }
            SupEvent::Stuck { agent, stalls } => {
                eprintln!(
                    "daemon: {agent} hung {stalls} times on the same work; it waits for a new message"
                );
                continue;
            }
            SupEvent::Failed { agent, error, .. } => {
                eprintln!("daemon: {agent}'s harness didn't start: {error}");
                continue;
            }
            _ => continue,
        };
        runners.in_session(id, session.as_deref(), told.clone());
        let Some((channel, agent)) = split(id) else {
            continue;
        };
        let knows = session.as_deref().filter(|_| told.is_yes());
        let part = match &told {
            Told::Yes(Some(part)) => Some(part.saved()),
            _ => None,
        };
        let _ = store.set_told(channel, agent, knows.unwrap_or_default(), part.as_deref());
        sync_runner_session(&home, channel, agent, session.as_deref());
        if let Ok(rows) = store.agents() {
            if let Some(mut row) = rows
                .into_iter()
                .find(|r| r.channel == channel && r.agent == agent)
            {
                if row.session != session {
                    row.session = session;
                    let _ = store.put_agent(&row);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn a_second_start_leaves_the_kiwi_that_agents_call_alone() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let home = tempfile::tempdir().unwrap();
        let dir = PathBuf::from(ensure_kiwi_shim(home.path()).unwrap());
        let kiwi = dir.join("kiwi");
        let file = || std::fs::metadata(&kiwi).unwrap();
        let first = file();
        assert_eq!(first.mode() & 0o100, 0o100);
        ensure_kiwi_shim(home.path()).unwrap();
        assert_eq!(
            (file().ino(), file().mtime_nsec()),
            (first.ino(), first.mtime_nsec())
        );
        std::fs::set_permissions(&kiwi, std::fs::Permissions::from_mode(0o600)).unwrap();
        ensure_kiwi_shim(home.path()).unwrap();
        assert_eq!(file().mode() & 0o100, 0o100);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn a_kiwi_somebody_is_calling_is_replaced_and_never_emptied() {
        use std::io::Read;
        let dir = tempfile::tempdir().unwrap();
        let kiwi = dir.path().join("kiwi");
        put_shim(&kiwi, "old");
        let mut called = std::fs::File::open(&kiwi).unwrap();
        put_shim(&kiwi, "new");
        let mut read = String::new();
        called.read_to_string(&mut read).unwrap();
        assert_eq!(read, "old");
        assert!(starts_as(&kiwi, "new"));
    }

    #[test]
    fn a_kiwi_that_cannot_be_written_leaves_the_one_before_it() {
        let dir = tempfile::tempdir().unwrap();
        let kiwi = dir.path().join("kiwi");
        put_shim(&kiwi, "old");
        let _blocked = crate::paths::block(&kiwi);
        put_shim(&kiwi, "new");
        assert!(starts_as(&kiwi, "old"));
    }

    #[test]
    fn looking_for_instructions_ends_within_its_limit_however_long_a_look_takes() {
        let s = Duration::from_secs_f64;
        for takes in [0.0, 1.5, 3.0, 99.0].map(s) {
            let (most, pause) = (s(60.0), s(5.0));
            let mut looks = Looks { most, pause };
            let (mut at, mut last) = (Duration::ZERO, Duration::ZERO);
            loop {
                let may = looks.may_take(at);
                if may >= BRIEF_WAIT {
                    last = at;
                }
                at += takes.min(may);
                let Some(rest) = looks.rest(at) else {
                    break;
                };
                at += rest;
            }
            assert_eq!(at, most, "{takes:?}");
            assert!(last >= s(54.0), "{takes:?}: the last full look at {last:?}");
        }
    }

    #[test]
    fn a_restart_or_a_compaction_calls_for_the_whole_picture() {
        let agent = || "main/wren".to_owned();
        let reviving = SupEvent::Reviving {
            agent: agent(),
            after: std::time::Duration::ZERO,
            resume: Some("s-1".to_owned()),
            run: Run::default(),
        };
        assert_eq!(
            lost_track(&reviving),
            Some(("main/wren", Run::default(), LostTrack::Restarted))
        );
        let compacted = SupEvent::Compacted {
            agent: agent(),
            run: Run::default(),
        };
        assert_eq!(
            lost_track(&compacted),
            Some(("main/wren", Run::default(), LostTrack::Compacted))
        );
        let said = SupEvent::Agent {
            agent: agent(),
            event: AgentEvent::Compacted,
        };
        assert_eq!(lost_track(&said), None);
    }

    #[test]
    fn a_nudge_after_a_turn_always_says_something() {
        let now = Wanted::default();
        assert_eq!(nudge_again(&now, &Carry::default()), FAILED_TURN);
        let held = Carry {
            failed: false,
            held: vec!["stand up".into()],
        };
        assert_eq!(nudge_again(&now, &held), "stand up");
    }

    fn ask(harness: &str, unread: usize) -> WakeAsk {
        WakeAsk {
            channel: "main".into(),
            agent: "wren".into(),
            harness: harness.into(),
            dir: "/tmp".into(),
            session: None,
            brief: None,
            unread,
            why: "unread messages".into(),
            ..Default::default()
        }
    }

    fn spec_for(kind: HarnessKind, program: &str) -> SessionSpec {
        let tmp = tempfile::tempdir().unwrap();
        let bin = tmp.path().join(program);
        #[cfg(unix)]
        crate::test_program::put_program(&bin, "#!/bin/sh\n");
        #[cfg(not(unix))]
        std::fs::write(&bin, "").unwrap();
        let s = Supervised::start(
            tmp.path().join("home"),
            Store::memory().unwrap(),
            Default::default(),
        );
        let mut a = ask(program, 1);
        a.path = Some(tmp.path().to_string_lossy().into_owned());
        a.bin = Some(bin);
        s.spec(&a, kind).unwrap()
    }

    #[cfg(unix)]
    fn put(dir: &std::path::Path, name: &str) -> PathBuf {
        std::fs::create_dir_all(dir).unwrap();
        let bin = dir.join(name);
        crate::test_program::put_program(&bin, "#!/bin/sh\n");
        bin
    }

    #[cfg(unix)]
    async fn spec_at(
        tmp: &std::path::Path,
        caller: &std::path::Path,
        kind: HarnessKind,
        login: Option<String>,
    ) -> Result<SessionSpec, String> {
        let s = Supervised::start(
            tmp.join("kiwi"),
            Store::memory().unwrap(),
            Default::default(),
        );
        let mut a = ask(kind.name(), 1);
        a.path = Some(caller.to_string_lossy().into_owned());
        let at = HarnessPath {
            daemon: String::new(),
            login,
            usual: vec![tmp.join("home").join(".local").join("bin")],
        };
        let lookup = s.lookup_in(&a, at.clone()).expect("a lookup");
        a.bin = Some(lookup.await?);
        s.spec_in(&a, kind, &at)
    }

    #[cfg(unix)]
    fn path_of(spec: &SessionSpec) -> Vec<PathBuf> {
        let path = spec
            .env
            .iter()
            .find(|(k, _)| k == "PATH")
            .map(|(_, v)| v.clone())
            .unwrap_or_default();
        std::env::split_paths(&path).collect()
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn a_harness_in_its_install_place_off_path_is_found_and_launched() {
        let tmp = tempfile::tempdir().unwrap();
        let local = tmp.path().join("home").join(".local").join("bin");
        let bin = put(&local, "claude");
        let spec = spec_at(
            tmp.path(),
            &tmp.path().join("empty"),
            HarnessKind::Claude,
            None,
        )
        .await
        .unwrap();
        assert_eq!(spec.bin, bin);
        assert!(path_of(&spec).contains(&local), "{:?}", path_of(&spec));
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn a_harness_on_the_login_shell_path_is_found_and_launched() {
        let tmp = tempfile::tempdir().unwrap();
        let npm = tmp.path().join("npm-global").join("bin");
        let bin = put(&npm, "codex");
        let spec = spec_at(
            tmp.path(),
            &tmp.path().join("empty"),
            HarnessKind::Codex,
            Some(npm.to_string_lossy().into_owned()),
        )
        .await
        .unwrap();
        assert_eq!(spec.bin, bin);
        assert!(path_of(&spec).contains(&npm), "{:?}", path_of(&spec));
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn a_harness_on_the_callers_path_still_wins() {
        let tmp = tempfile::tempdir().unwrap();
        let local = tmp.path().join("home").join(".local").join("bin");
        put(&local, "claude");
        let caller = tmp.path().join("caller");
        let bin = put(&caller, "claude");
        let spec = spec_at(tmp.path(), &caller, HarnessKind::Claude, None)
            .await
            .unwrap();
        assert_eq!(spec.bin, bin);
        let path = path_of(&spec);
        let at = |d: &PathBuf| path.iter().position(|p| p == d);
        assert!(
            matches!((at(&caller), at(&local)), (Some(c), Some(l)) if c < l),
            "{path:?}"
        );
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn the_binary_the_spawn_found_is_the_one_launched() {
        let tmp = tempfile::tempdir().unwrap();
        let caller = tmp.path().join("caller");
        put(&caller, "claude");
        let carried = put(&tmp.path().join("found-at-spawn"), "claude");
        let s = Supervised::start(
            tmp.path().join("kiwi"),
            Store::memory().unwrap(),
            Default::default(),
        );
        let mut a = ask("claude", 1);
        a.path = Some(caller.to_string_lossy().into_owned());
        a.bin = Some(carried.clone());
        let at = HarnessPath {
            daemon: String::new(),
            login: None,
            usual: Vec::new(),
        };
        let spec = s.spec_in(&a, HarnessKind::Claude, &at).unwrap();
        assert_eq!(spec.bin, carried);
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn a_harness_found_nowhere_says_where_it_looked() {
        let tmp = tempfile::tempdir().unwrap();
        let caller = tmp.path().join("caller");
        let err = spec_at(tmp.path(), &caller, HarnessKind::Mcode, None)
            .await
            .unwrap_err();
        assert!(err.contains("isn't installed on this computer"), "{err}");
        assert!(
            err.contains(&caller.to_string_lossy().into_owned()),
            "{err}"
        );
        let local = tmp.path().join("home").join(".local").join("bin");
        assert!(err.contains(&local.to_string_lossy().into_owned()), "{err}");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_supervised_claude_session_runs_without_permission_prompts() {
        let spec = spec_for(HarnessKind::Claude, "claude");
        assert_eq!(spec.permission, Permission::Bypass);
        let argv = kiwi_harness::claude::argv(&spec);
        assert!(
            argv.windows(2)
                .any(|w| w == ["--permission-mode", "bypassPermissions"]),
            "{argv:?}"
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_supervised_codex_session_runs_without_permission_prompts() {
        let spec = spec_for(HarnessKind::Codex, "codex");
        assert_eq!(spec.permission, Permission::Bypass);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn seat_only_agents_need_no_harness_and_unknown_ones_say_so() {
        let s = Supervised::start(
            "/tmp/h".into(),
            Store::memory().unwrap(),
            Default::default(),
        );
        assert!(s.wake(ask("none", 1)).is_ok());
        for why in ["stand up", SAID] {
            let mut unwoken = ask("none", 1);
            unwoken.why = why.into();
            assert!(s.wake(unwoken).unwrap_err().contains("outside the daemon"));
        }
        assert!(
            s.wake(ask("vim", 1))
                .unwrap_err()
                .contains("isn't a harness")
        );
        assert_eq!(
            nudge(&ask("claude", 2)),
            "unread messages: 2 new messages in main. Read them with `kiwi listen`."
        );
    }
}
