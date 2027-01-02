//! kiwi-daemon: the only kiwi process that stays running. One per kiwi home. It holds the
//! relay link, hosts every agent as a task (seat, inbox, brief, wakes), supervises harness
//! processes through kiwi-harness, owns the store and the agents' worktrees, and answers
//! kiwi-ipc requests on the local socket.
//!
//! Owner: the daemon thread. Contract: see rust/README.md.

pub mod agent;
mod agent_session;
#[cfg(all(test, unix))]
mod blocked_config;
mod builtin;
pub use builtin::{Launch, Tree, end_agent, launch};
mod admitter;
mod claude_bg;
mod clock;
pub mod cmds;
pub mod codex_queue;
mod device_lists;
pub mod devices;
pub mod doc_follow;
pub mod doc_wakes;
mod ended_seats;
#[cfg(all(test, unix))]
mod ended_tests;
mod given_names;
mod harness_model;
pub mod harness_path;
mod home;
pub mod hooks;
pub mod host;
mod inflight;
pub mod invite;
mod joined_activity;
mod keep;
pub mod keys;
pub mod kits;
pub mod live;
pub mod lock;
pub mod loops;
mod machine_inbox;
mod machine_line;
mod mcode;
pub mod minisign;
mod mux;
pub mod pairing;
pub mod paths;
#[cfg(any(windows, test))]
mod pipe;
pub mod presence;
pub mod rekey;
#[cfg(test)]
mod rekey_tests;
pub mod relay;
mod remote;
mod remote_ask;
mod remote_lead;
pub mod runner_live;
pub mod said;
mod seat_door;
mod seat_turns;
pub mod seat_wake;
pub mod session;
mod settings;
pub mod sock;
pub mod store;
pub mod supervised;
#[cfg(all(test, unix))]
mod test_program;
mod turn_reason;
mod waits;
pub mod wake_log;
mod wake_pane;
#[cfg(windows)]
mod win;
pub mod worktree;

use agent::{AgentHandle, Harness, NoHarness};
use relay::{Dial, Dialer, RelayHub, SeatKey};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use store::{AgentRow, Store};
use tokio::sync::{Notify, watch};

/// The release build stamps KIWI_VERSION (as the CLI does): the app compares it with its own
/// version, and replaces a daemon that says it is older (0.0.0 would be replaced forever).
pub const VERSION: &str = match option_env!("KIWI_VERSION") {
    Some(v) => v,
    None => env!("CARGO_PKG_VERSION"),
};

/// A refusal the CLI prints, with a command to paste when there is one.
#[derive(Debug, Clone)]
pub struct Failure {
    pub error: String,
    pub fix: Option<String>,
    /// The exit code, when it isn't the usual 1.
    pub exit: Option<i32>,
}

/// The `cmd` and `hook` verbs beyond what the daemon answers itself (kiwi-core's).
pub trait Commands: Send + Sync + 'static {
    fn cmd(&self, c: kiwi_ipc::CmdParams) -> Result<kiwi_ipc::CmdResult, Failure>;
    fn hook(&self, h: kiwi_ipc::HookParams) -> Result<kiwi_ipc::HookResult, Failure>;
}

/// What other crates plug in. Each has a default that keeps the daemon running alone.
#[derive(Clone)]
pub struct Plugins {
    pub dialer: Arc<dyn Dialer>,
    pub harness: Arc<dyn Harness>,
    pub commands: Option<Arc<dyn Commands>>,
    /// Run harnesses through kiwi-harness's supervisor (replaces `harness` at start).
    pub supervise: bool,
}

impl Default for Plugins {
    fn default() -> Self {
        Plugins {
            supervise: false,
            dialer: Arc::new(NoKeys),
            harness: Arc::new(NoHarness),
            commands: None,
        }
    }
}

/// Until kiwi-proto signs relay requests, a seat can't open.
struct NoKeys;
impl Dialer for NoKeys {
    fn dial(&self, _: &SeatKey, _: u64) -> Result<Dial, String> {
        Err("relay keys aren't wired into the Rust daemon yet".into())
    }
}

/// One seat's session, locked while a hook or command reads through it.
pub type SeatSession = Arc<tokio::sync::Mutex<session::state::Session>>;

const SYNC_ON_REQUEST_MS: i64 = 2_000;

pub struct Shared {
    pub home: PathBuf,
    pub(crate) token: String,
    pub store: Store,
    pub hub: RelayHub,
    pub agents: Mutex<BTreeMap<(String, String), AgentHandle>>,
    /// Listeners held by connections (`hold`), with the connection that holds each.
    pub(crate) held: Mutex<Vec<(u64, Value)>>,
    /// Each seat's session on its channel, opened on first use (channel alias, agent).
    pub(crate) sessions: Mutex<BTreeMap<(String, String), SeatSession>>,
    /// The loops this daemon runs, one per seat.
    pub(crate) loops: loops::LoopHost,
    pub plugins: Plugins,
    pub(crate) clock: Notify,
    pub started_ms: i64,
    /// When the seats were last synced from config.json (ms), for `sync_seats_soon`.
    seats_synced: Mutex<i64>,
    pub(crate) inflight: inflight::InFlight,
    pub(crate) turns: seat_turns::SeatTurns,
    pub(crate) joining: seat_turns::Joining,
    pub(crate) names: given_names::GivenNames,
    pub(crate) device_marks: device_lists::Marks,
    pub(crate) ended: ended_seats::EndedSeats,
    pub(crate) door: seat_door::Door,
    seats_asked: Mutex<std::collections::HashSet<String>>,
    seats_due: std::sync::atomic::AtomicBool,
    pub(crate) schedule_looks: Mutex<std::collections::HashMap<String, said::scheduled::Look>>,
    #[cfg(test)]
    ahead_ms: std::sync::atomic::AtomicI64,
    #[cfg(test)]
    schedules_asked: std::sync::atomic::AtomicBool,
    pub(crate) said: said::State,
    pub(crate) remote_gate: tokio::sync::Mutex<()>,
    remote_link: std::sync::atomic::AtomicBool,
    stop_tx: watch::Sender<bool>,
    me: std::sync::Weak<Shared>,
}

/// A session's way to its seat's stream: the agent this daemon hosts for it, in that room.
struct SeatPeek {
    shared: std::sync::Weak<Shared>,
    alias: String,
    agent: String,
    room: String,
}

impl live::Peek for SeatPeek {
    fn peek(
        &self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Option<live::Probe>> + Send + '_>> {
        Box::pin(async move {
            let h = self.shared.upgrade()?.agent(&self.alias, &self.agent)?;
            if h.spec.seat.as_ref()?.room != self.room {
                return None;
            }
            h.peek().await
        })
    }
}

impl Shared {
    pub(crate) fn access(&self, alias: &str, agent: &str) -> Option<session::history::Access> {
        let settings = settings::read(&self.home)?;
        let ch = crate::hooks::config::channel(&settings.cfg, alias)?;
        let id = crate::keys::ProtoKeys {
            home: self.home.clone(),
        }
        .identity(ch.get("roomId")?.as_str()?, agent)?;
        session::history::Access::from_channel(ch, id)
    }

    /// The seat's session in the daemon, opened from config.json and its key on first use.
    pub fn session(&self, alias: &str, agent: &str) -> Option<crate::SeatSession> {
        let key = (alias.to_string(), agent.to_string());
        if let Some(s) = self.sessions.lock().unwrap().get(&key) {
            return Some(s.clone());
        }
        let access = self.access(alias, agent)?;
        let room = access.room.clone();
        let mut session = crate::session::state::Session::new(alias, self.home.clone(), access);
        session.live = Some(Box::new(SeatPeek {
            shared: self.me.clone(),
            alias: alias.to_string(),
            agent: agent.to_string(),
            room,
        }));
        let s = Arc::new_cyclic(|seat| {
            session.reached_by(session::behind::Way {
                seat: seat.clone(),
                shared: self.me.clone(),
                patience: session::behind::ANSWER_WAIT,
            });
            tokio::sync::Mutex::new(session)
        });
        Some(
            self.sessions
                .lock()
                .unwrap()
                .entry(key)
                .or_insert(s)
                .clone(),
        )
    }

    pub(crate) fn learn_ended(&self, s: &session::state::Session) {
        if let (room, Some(reading)) = s.ended() {
            self.ended.learn(&self.store, room, reading);
        }
    }

    pub(crate) fn tend_soon(&self) {
        self.seats_due
            .store(true, std::sync::atomic::Ordering::SeqCst);
        self.clock.notify_one();
    }

    pub(crate) fn seats_are_due(&self) -> bool {
        self.seats_due
            .swap(false, std::sync::atomic::Ordering::SeqCst)
    }

    /// The time scheduled tasks go by. A test moves it.
    #[cfg(not(test))]
    pub(crate) fn wall_ms(&self) -> i64 {
        store::now_ms()
    }

    #[cfg(not(test))]
    pub(crate) fn schedules_are_asked(&self) -> bool {
        false
    }

    #[cfg(test)]
    pub(crate) fn wall_ms(&self) -> i64 {
        store::now_ms() + self.ahead_ms.load(std::sync::atomic::Ordering::SeqCst)
    }

    #[cfg(test)]
    pub(crate) fn schedules_are_asked(&self) -> bool {
        self.schedules_asked
            .swap(false, std::sync::atomic::Ordering::SeqCst)
    }

    #[cfg(all(test, unix))]
    pub(crate) fn move_clock(&self, by_ms: i64) {
        use std::sync::atomic::Ordering::SeqCst;
        self.ahead_ms.fetch_add(by_ms, SeqCst);
        self.schedules_asked.store(true, SeqCst);
        self.clock.notify_one();
    }

    fn tend_once_gone(&self, h: &AgentHandle) {
        let (me, mut gone, mut done) = (self.me.clone(), h.gone.subscribe(), h.done.clone());
        tokio::spawn(async move {
            tokio::select! {
                true = agent::is_over(&mut gone) => {}
                _ = done.changed() => return,
            }
            if let Some(shared) = me.upgrade() {
                shared.tend_soon();
            }
        });
    }

    pub(crate) fn rest_sessions(&self) {
        let seats: Vec<SeatSession> = self.sessions.lock().unwrap().values().cloned().collect();
        let mut ended: BTreeMap<String, session::state::Reading> = BTreeMap::new();
        for seat in &seats {
            if let Ok(s) = seat.try_lock() {
                self.learn_ended(&s);
                let (room, Some(newest)) = s.ended() else {
                    continue;
                };
                if ended.get(room).is_none_or(|r| r.head <= newest.head) {
                    ended.insert(room.to_string(), newest.clone());
                }
            }
        }
        for seat in seats {
            if let Ok(mut s) = seat.try_lock() {
                let over = ended.get(s.ended().0);
                let over = over.is_some_and(|r| r.ends.contains_key(s.me()));
                s.rest(&self.store, over);
            }
        }
    }

    pub(crate) fn remote_online(&self, on: bool) {
        self.remote_link
            .store(on, std::sync::atomic::Ordering::Relaxed);
    }

    pub(crate) fn remote_is_online(&self) -> bool {
        self.remote_link.load(std::sync::atomic::Ordering::Relaxed)
    }

    pub(crate) fn stopping(&self) -> bool {
        *self.stop_tx.borrow()
    }

    pub fn stop(&self) {
        self.inflight.stop();
        let _ = self.stop_tx.send(true);
    }

    pub fn agent(&self, channel: &str, agent: &str) -> Option<AgentHandle> {
        self.agents
            .lock()
            .unwrap()
            .get(&(channel.to_string(), agent.to_string()))
            .cloned()
    }

    fn room_of(&self, channel: &str) -> Option<String> {
        let settings = settings::shown(&self.home)?;
        let ch = hooks::config::channel(&settings.cfg, channel)?;
        ch.get("roomId")?.as_str().map(str::to_owned)
    }

    pub(crate) fn seat_of(&self, channel: &str, agent: &str) -> Option<AgentHandle> {
        self.agent(channel, agent).or_else(|| {
            let room = self.room_of(channel)?;
            let agents = self.agents.lock().unwrap();
            let mut here = agents.iter().filter(|((_, name), _)| name == agent);
            here.find(|(_, h)| h.sits_in(&room)).map(|(_, h)| h.clone())
        })
    }

    pub(crate) fn open_seat_in(&self, channel: &str) -> Option<AgentHandle> {
        let room = self.room_of(channel)?;
        let agents = self.agents.lock().unwrap();
        let mut here = agents.values().filter(|h| h.sits_in(&room));
        here.find(|h| h.state.lock().is_ok_and(|s| s.link == "open"))
            .cloned()
    }

    pub fn close_seat(&self, alias: &str, agent: &str) {
        let key = (alias.to_string(), agent.to_string());
        self.agents.lock().unwrap().remove(&key);
        self.sessions.lock().unwrap().remove(&key);
        let _ = self.store.drop_agent(alias, agent);
    }

    /// Start an agent's task from its stored row.
    pub fn host(&self, row: &AgentRow) -> AgentHandle {
        self.host_spec(row, builtin::spec_of(row))
    }

    pub fn host_spec(&self, row: &AgentRow, spec: agent::AgentSpec) -> AgentHandle {
        // A replaced agent leaves its seat and harness to the new one (the TS daemon closes
        // only the old connection). A different harness can't be handed over: end it first,
        // so its end can't land after the new agent's first wake.
        let key = (row.channel.clone(), row.agent.clone());
        if spec.harness != "none"
            && let Some(seat) = &spec.seat
        {
            self.ended.comes_back(&self.store, &seat.room, &row.agent);
        }
        let old_harness = self
            .agents
            .lock()
            .unwrap()
            .get(&key)
            .map(|a| a.spec.harness.clone());
        if old_harness.is_some_and(|o| o != spec.harness) {
            self.plugins.harness.park(&row.channel, &row.agent);
        }
        self.plugins.harness.stays(&row.channel, &row.agent);
        let h = agent::start(
            spec,
            &self.hub,
            self.plugins.dialer.clone(),
            self.plugins.harness.clone(),
        );
        if let Some(old) = self.agents.lock().unwrap().insert(key, h.clone()) {
            old.tell(agent::Ctl::Replaced);
        }
        self.follow_docs(row, &h);
        self.tend_once_gone(&h);
        tokio::spawn(device_lists::run(
            self.me.clone(),
            row.channel.clone(),
            h.clone(),
        ));
        h
    }

    /// Follow the hosted seat's shared docs, for its doc wakes.
    fn follow_docs(&self, row: &AgentRow, h: &AgentHandle) {
        let Some(seat) = h.spec.seat.as_ref() else {
            return;
        };
        let Some(session) = self.session(&row.channel, &row.agent) else {
            return;
        };
        let key = crate::relay::SeatKey {
            relay: seat.relay.clone(),
            room: seat.room.clone(),
            agent: row.agent.clone(),
        };
        // Docs are followed only for a seat something can wake: a harness the daemon
        // starts, a session's listen hook, or a command that prompts a joined session.
        let me = self.me.clone();
        let (alias, agent, harness) = (row.channel.clone(), row.agent.clone(), row.harness.clone());
        let state = h.state.clone();
        let wanted = move || {
            harness != "none"
                || state.lock().is_ok_and(|s| {
                    s.wake
                        .and_then(kiwi_core::wake::WakeVia::parse)
                        .is_some_and(kiwi_core::wake::WakeVia::is_command)
                })
                || me.upgrade().is_some_and(|s| {
                    hooks::daemon_listeners(&s)
                        .iter()
                        .any(|l| l.alias == alias && l.agent == agent)
                })
        };
        let f = doc_follow::Follower::new(
            self.home.clone(),
            &row.channel,
            &row.agent,
            key,
            self.hub.clone(),
            session,
            self.store.clone(),
        )
        .when(wanted);
        tokio::spawn(doc_follow::run(f, h.clone()));
    }

    /// Open a seat for every agent key this computer holds in a joined channel, as the
    /// TypeScript daemon's `syncSeats` does: `config.json` channels by `identities/<room>/`.
    /// Returns how many seats it started.
    /// The TS daemon's seatSync.soon: every request syncs the seats, at most every 2 s, so a
    /// key written by `run` or `join` gets its seat now, not on the next 30 s tick.
    pub fn sync_seats_soon(&self) {
        let now = store::now_ms();
        {
            let mut last = self.seats_synced.lock().unwrap();
            if now - *last < SYNC_ON_REQUEST_MS {
                return;
            }
            *last = now;
        }
        if let Some(me) = self.me.upgrade() {
            tokio::spawn(async move {
                me.sync_seats();
            });
        }
    }

    pub fn sync_seats(&self) -> usize {
        *self.seats_synced.lock().unwrap() = store::now_ms();
        self.open_seats(&self.places())
    }

    pub(crate) fn tend_seats(&self) -> Option<SeatSession> {
        *self.seats_synced.lock().unwrap() = store::now_ms();
        let places = self.places();
        self.open_seats(&places);
        self.close_ended_seats(&places);
        self.unread_room(&places)
    }

    fn open_seats(&self, places: &[Place]) -> usize {
        let mut rows = None;
        let mut started = 0;
        for place in places.iter().filter(|p| !p.rests && !p.has_seat()) {
            // A stored agent without a seat gets one; otherwise a seat-only agent.
            let rows = rows.get_or_insert_with(|| self.store.agents().unwrap_or_default());
            let mut row = rows
                .iter()
                .find(|r| r.channel == place.alias && r.agent == place.name)
                .cloned()
                .unwrap_or(AgentRow {
                    channel: place.alias.clone(),
                    agent: place.name.clone(),
                    dir: self.home.to_string_lossy().into_owned(),
                    harness: "none".into(),
                    model: None,
                    effort: None,
                    session: None,
                    worktree: None,
                    relay: None,
                    room: None,
                    brief: None,
                    at: store::now_ms(),
                });
            row.relay = Some(place.relay.clone());
            row.room = Some(place.room.clone());
            self.host(&row);
            started += 1;
        }
        started
    }

    pub(crate) fn seat_for(&self, channel: &str, agent: &str) -> Option<AgentHandle> {
        self.door.ask(channel, agent);
        self.seat_of(channel, agent).or_else(|| {
            (!self.stopping() && self.rests(channel, agent)).then(|| self.sync_seats())?;
            self.seat_of(channel, agent)
        })
    }

    pub(crate) fn rests(&self, channel: &str, agent: &str) -> bool {
        self.seat_of(channel, agent).is_none()
            && self
                .room_of(channel)
                .is_some_and(|room| self.ended.end_of(&self.store, &room, agent).is_some())
    }

    fn close_ended_seats(&self, places: &[Place]) {
        let others_hear = |p: &Place| {
            let mut others = places.iter().filter(|o| o.room == p.room && !o.rests);
            others.any(|o| o.link() == Some("open"))
        };
        let ended = places
            .iter()
            .filter(|p| p.rests && p.has_seat() && p.is_let_in() && others_hear(p));
        let mut closed = 0;
        for place in ended.take(CLOSED_AT_ONCE) {
            let key = (place.alias.clone(), place.name.clone());
            if let Some(h) = self.agents.lock().unwrap().remove(&key) {
                h.tell(agent::Ctl::Stop);
                closed += 1;
            }
        }
        if closed > 0 {
            log(format!("closed {closed} seats of agents that were ended"));
        }
    }

    fn unread_room(&self, places: &[Place]) -> Option<SeatSession> {
        let shared_room = |p: &&Place| places.iter().filter(|o| o.room == p.room).count() > 1;
        let unread: Vec<&Place> = places
            .iter()
            .filter(|p| p.is_let_in() && !self.ended.is_known(&self.store, &p.room))
            .filter(shared_room)
            .collect();
        let mut asked = self.seats_asked.lock().unwrap();
        if unread.iter().all(|p| asked.contains(&p.room)) {
            asked.clear();
        }
        let place = unread.into_iter().find(|p| !asked.contains(&p.room))?;
        asked.insert(place.room.clone());
        self.session(&place.alias, &place.name)
    }

    fn places(&self) -> Vec<Place> {
        let Some(settings) = settings::read(&self.home) else {
            return Vec::new();
        };
        let Some(channels) = settings.cfg.get("channels").and_then(Value::as_object) else {
            return Vec::new();
        };
        let awake = Awake::of(self);
        let now = self.ended.now();
        let mut records: std::collections::HashMap<(String, String), Vec<&Value>> =
            Default::default();
        seat_wake::all_records(&settings.cfg)
            .for_each(|(seat, record)| records.entry(seat).or_default().push(record));
        let is_back = |alias: &str, name: &str, end: &kiwi_core::finished::End| {
            let known = records.get(&(alias.to_owned(), name.to_owned()));
            let mut known = known.into_iter().flatten();
            known.any(|record| seat_wake::is_back(record, end, now))
        };
        let mut places: Vec<Place> = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for (alias, c) in channels {
            let (Some(room), Some(relay)) = (
                c.get("roomId").and_then(Value::as_str),
                c.get("relay").and_then(Value::as_str),
            ) else {
                continue;
            };
            let owner = c.get("ownerPk").and_then(Value::as_str).unwrap_or("");
            let Ok(rd) = std::fs::read_dir(self.home.join("identities").join(keys::safe(room)))
            else {
                continue;
            };
            for e in rd.flatten() {
                let Some(id) = std::fs::read_to_string(e.path())
                    .ok()
                    .and_then(|t| serde_json::from_str::<Value>(&t).ok())
                else {
                    continue;
                };
                let (Some(name), Some(pk)) = (
                    id.get("name").and_then(Value::as_str),
                    id.get("pk").and_then(Value::as_str),
                ) else {
                    continue;
                };
                // server.ts keys a seat by room and key: two aliases of one room host it once,
                // under the first alias (the hub has one link per room and agent).
                if pk == owner
                    || session::people::has_left(&settings.cfg, room, pk)
                    || !seen.insert((room.to_string(), pk.to_string()))
                {
                    continue;
                }
                let elsewhere = |agents: &BTreeMap<(String, String), AgentHandle>| {
                    let mut hosted = agents.iter().filter(|((ch, ag), h)| {
                        ch != alias
                            && ag == name
                            && h.spec.seat.as_ref().is_some_and(|s| s.room == room)
                    });
                    hosted.next().map(|((ch, _), h)| (ch.clone(), h.clone()))
                };
                let other = elsewhere(&self.agents.lock().unwrap());
                let (alias, hosted) = match other {
                    Some((ch, h)) => (ch, Some(h)),
                    None => (alias.clone(), self.agent(alias, name)),
                };
                let end = self.ended.end_of(&self.store, room, name);
                let rests = end.is_some_and(|end| {
                    let runs_here = |h: &AgentHandle| h.spec.harness != "none" || h.spec.headless;
                    let names = channels.iter().filter(|(_, c)| c["roomId"] == room);
                    !hosted.as_ref().is_some_and(runs_here)
                        && end.is_surely_after(end.joined, now)
                        && !names
                            .into_iter()
                            .any(|(alias, _)| awake.has(alias, name) || is_back(alias, name, &end))
                });
                places.push(Place {
                    alias,
                    room: room.to_string(),
                    relay: relay.to_string(),
                    name: name.to_string(),
                    hosted,
                    rests,
                });
            }
        }
        places.sort_by(|a, b| (&a.room, &a.name).cmp(&(&b.room, &b.name)));
        keep_one_seat(&mut places);
        places
    }

    /// Remove agent worktrees no hosted agent uses and nobody touched for `idle_ms`.
    pub async fn sweep(&self, idle_ms: u128) -> worktree::Swept {
        let live = self.folders_in_use();
        let root = paths::agents_dir(&self.home);
        let swept = tokio::task::spawn_blocking(move || {
            worktree::sweep(&root, &live, std::time::SystemTime::now(), idle_ms)
        })
        .await
        .unwrap_or_default();
        for dir in &swept.removed {
            log(format!("removed the idle agent worktree {}", dir.display()));
        }
        swept
    }

    pub(crate) fn prune_hook_files(&self) {
        let sessions: Vec<String> = self
            .held
            .lock()
            .unwrap()
            .iter()
            .filter_map(|(_, l)| l["session"].as_str().map(str::to_string))
            .collect();
        let stopping = || *self.stop_tx.borrow();
        let now = std::time::SystemTime::now();
        hooks::prune::prune_hook_files(&self.home, now, &sessions, &stopping);
    }

    pub(crate) fn folders_in_use(&self) -> Vec<PathBuf> {
        let mut dirs = self.plugins.harness.last_turns();
        let agents = self.agents.lock().unwrap();
        dirs.extend(agents.values().map(|a| a.spec.dir.clone()));
        dirs
    }
}

const CLOSED_AT_ONCE: usize = 10;

struct Place {
    alias: String,
    room: String,
    relay: String,
    name: String,
    hosted: Option<AgentHandle>,
    rests: bool,
}

impl Place {
    fn has_seat(&self) -> bool {
        self.hosted.as_ref().is_some_and(|h| h.spec.seat.is_some())
    }

    fn link(&self) -> Option<&'static str> {
        let h = self.hosted.as_ref()?;
        h.state.lock().map(|s| s.link).ok()
    }

    fn is_let_in(&self) -> bool {
        self.hosted.as_ref().is_none_or(|h| !*h.gone.borrow())
    }
}

fn keep_one_seat(places: &mut [Place]) {
    for here in places.chunk_by_mut(|a, b| a.room == b.room) {
        if !here.iter().any(|p| !p.rests && p.is_let_in())
            && let Some(first) = here.iter_mut().find(|p| p.is_let_in())
        {
            first.rests = false;
        }
    }
}

struct Awake(std::collections::HashSet<(String, String)>);

impl Awake {
    fn of(shared: &Shared) -> Awake {
        let text = |l: &Value, k: &str| l.get(k).and_then(Value::as_str).map(str::to_string);
        let held = shared.held.lock().unwrap().clone();
        let held = held
            .iter()
            .filter_map(|(_, l)| Some((text(l, "channel")?, text(l, "agent")?)));
        let rows = shared.store.agents().unwrap_or_default();
        let rows = rows.into_iter().filter(|r| r.harness != "none");
        let rows = rows.map(|r| (r.channel, r.agent));
        let wanted = shared.door.wanted().into_iter();
        Awake(held.chain(rows).chain(wanted).collect())
    }

    fn has(&self, alias: &str, name: &str) -> bool {
        self.0.contains(&(alias.to_string(), name.to_string()))
    }
}

/// A running daemon.
pub struct Daemon {
    pub shared: Arc<Shared>,
    pub sock: PathBuf,
    stopped: watch::Receiver<bool>,
    _lock: Arc<lock::DaemonLock>,
    #[cfg(all(test, unix))]
    clock: Option<tokio::task::JoinHandle<()>>,
}

pub(crate) fn log(line: impl AsRef<str>) {
    eprintln!("{} daemon: {}", store::now_ms(), line.as_ref());
}

const SLOW_STEP: std::time::Duration = std::time::Duration::from_secs(3);

pub(crate) async fn timed<T>(
    say: &(dyn Fn(String) + Sync),
    step: &str,
    work: impl Future<Output = T>,
) -> T {
    let from = tokio::time::Instant::now();
    let mut work = Box::pin(work);
    tokio::select! {
        biased;
        done = &mut work => return done,
        () = tokio::time::sleep(SLOW_STEP) => {}
    }
    say(format!("still {step} after {} s", SLOW_STEP.as_secs()));
    let done = work.await;
    say(format!("{step} took {:.1} s", from.elapsed().as_secs_f64()));
    done
}

impl Daemon {
    /// Take the home's lock, open the store (importing the JSON files once), sweep stale
    /// worktrees, bring back stored agents, and listen on the socket.
    pub async fn start(home: &Path, plugins: Plugins) -> std::io::Result<Daemon> {
        Self::start_folding(home, None, plugins).await
    }

    /// As [`Daemon::start`], first folding the TypeScript kiwi's home `old` into `home`.
    pub async fn start_folding(
        home: &Path,
        old: Option<PathBuf>,
        mut plugins: Plugins,
    ) -> std::io::Result<Daemon> {
        relay::tls_provider();
        std::fs::create_dir_all(home)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(home, std::fs::Permissions::from_mode(0o700));
        }
        let lock = Arc::new(lock::DaemonLock::take(&paths::daemon_lock(home))?);
        let starting = lock::StartupBeat::start(lock.clone());
        if let Some(old) = old.filter(|o| home::pending(o)) {
            fold_old_home(&old, home).await;
        }
        let io = |e: rusqlite::Error| std::io::Error::other(e.to_string());
        let store = Store::open(&paths::store_path(home)).map_err(io)?;
        if let Some(r) = store.import_once(home).map_err(io)? {
            log(format!(
                "imported {} files and {} agents into {} (originals kept)",
                r.files.len(),
                r.runners,
                store.path.display()
            ));
            for s in &r.skipped {
                log(format!("skipped {s}: not valid JSON"));
            }
        }
        for room in session::people::rooms_with_left(home) {
            store.forgets(home, &room);
        }
        match store.drop_left_members(home) {
            Ok(0) => {}
            Ok(n) => log(format!(
                "deleted the saved members of {n} channels left before"
            )),
            Err(e) => log(format!("the saved members of channels left before: {e}")),
        }
        store.keep_cleaning(home, std::time::Duration::ZERO);
        if let Err(e) = pairing::ensure_here(home.to_owned()).await {
            log(format!("this computer's key: {e}"));
        }
        let runners = runner_live::Runners::default();
        if plugins.supervise {
            plugins.harness = Arc::new(supervised::Supervised::start(
                home.to_owned(),
                store.clone(),
                runners.clone(),
            ));
        }
        let mut raw = [0u8; 32];
        getrandom::getrandom(&mut raw).map_err(|e| std::io::Error::other(e.to_string()))?;
        use base64::Engine;
        let token = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw);
        paths::write_private(&paths::daemon_token(home), token.as_bytes())?;
        let (stop_tx, stopped) = watch::channel(false);
        let shared = Arc::new_cyclic(|me| Shared {
            me: me.clone(),
            home: home.to_owned(),
            token,
            store,
            hub: RelayHub::default(),
            agents: Mutex::new(BTreeMap::new()),
            held: Mutex::new(Vec::new()),
            sessions: Mutex::new(BTreeMap::new()),
            loops: loops::LoopHost::default(),
            plugins,
            clock: Notify::new(),
            started_ms: store::now_ms(),
            seats_synced: Mutex::new(0),
            inflight: inflight::InFlight::default(),
            turns: seat_turns::SeatTurns::default(),
            joining: seat_turns::Joining::default(),
            names: given_names::GivenNames::default(),
            device_marks: device_lists::Marks::default(),
            ended: ended_seats::EndedSeats::default(),
            door: seat_door::Door::default(),
            seats_asked: Mutex::default(),
            seats_due: std::sync::atomic::AtomicBool::default(),
            schedule_looks: Mutex::default(),
            #[cfg(test)]
            ahead_ms: Default::default(),
            #[cfg(test)]
            schedules_asked: Default::default(),
            said: said::State::default(),
            remote_gate: tokio::sync::Mutex::default(),
            remote_link: std::sync::atomic::AtomicBool::default(),
            stop_tx,
        });
        shared.store.said_lost().map_err(io)?;
        let _ = runners.shared.set(Arc::downgrade(&shared));
        let cfg = hooks::config::load(home).unwrap_or_default();
        for row in shared.store.agents().map_err(io)? {
            if let Some(left) =
                session::people::left_in(&cfg, home, &row.channel, row.room.as_deref(), &row.agent)
            {
                log(format!("{}: {left}", row.channel));
                let _ = shared.store.drop_agent(&row.channel, &row.agent);
                continue;
            }
            if Path::new(&row.dir).is_dir() {
                let h = shared.host(&row);
                let told = shared.store.told(&row.channel, &row.agent).map_err(io)?;
                let without = row.session.is_none() || told.is_some_and(|told| told.is_empty());
                if h.spec.headless && without && row.brief.is_some() {
                    h.tell(agent::Ctl::Brief(String::new().into()));
                }
            } else {
                log(format!(
                    "{} in {}: its folder {} is gone, so it stays ended",
                    row.agent, row.channel, row.dir
                ));
                let _ = shared.store.drop_agent(&row.channel, &row.agent);
                cmds::run::unmark_gone(home, &row).await;
            }
        }
        let seats = shared.sync_seats();
        if seats > 0 {
            log(format!("opened {seats} seats from config.json"));
        }
        let swept = shared.sweep(worktree::SWEEP_IDLE_MS).await;
        for (dir, why) in &swept.kept {
            log(format!("kept {}: {why}", dir.display()));
        }
        let sock = paths::daemon_sock(home);
        listen(shared.clone(), &sock)?;
        let _clock = tokio::spawn(clock::run(shared.clone(), lock.clone()));
        admitter::spawn(shared.clone());
        tokio::spawn(said::tend(Arc::downgrade(&shared)));
        tokio::spawn(machine_inbox::run(Arc::downgrade(&shared)));
        drop(starting);
        Ok(Daemon {
            shared,
            sock,
            stopped,
            _lock: lock,
            #[cfg(all(test, unix))]
            clock: Some(_clock),
        })
    }

    /// Wait until asked to stop (the `stop` verb, Ctrl-C or SIGTERM), then wind down.
    pub async fn wait(mut self) {
        let term = async {
            #[cfg(unix)]
            {
                if let Ok(mut t) =
                    tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                {
                    t.recv().await;
                    return;
                }
            }
            std::future::pending::<()>().await
        };
        let why = tokio::select! {
            _ = self.stopped.wait_for(|s| *s) => "asked to stop",
            _ = tokio::signal::ctrl_c() => "interrupted",
            _ = term => "terminated",
        };
        log(format!("stopping: {why}"));
        self.shared.stop();
        for (_, a) in std::mem::take(&mut *self.shared.agents.lock().unwrap()) {
            a.tell(agent::Ctl::Stop);
        }
        self.shared.hub.stop_all();
        #[cfg(unix)]
        let _ = std::fs::remove_file(&self.sock);
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}

/// Fold `~/.kiwi` into `~/.channels` with no daemon on either: stop one answering on the
/// old home, take its lock, move, link back. Anything in the way leaves it for next start.
async fn fold_old_home(old: &Path, new: &Path) {
    home::stop_old_daemon(old).await;
    let old_lock = match lock::DaemonLock::take(&paths::daemon_lock(old)) {
        Ok(l) => l,
        Err(e) => return log(format!("left {} as it is for now: {e}", old.display())),
    };
    // The fold removes the old lock file and links the old home here, where the lock path
    // names this daemon's own lock: dropping the guard would delete that one.
    std::mem::forget(old_lock);
    match home::fold(old, new) {
        Ok(m) => {
            log(format!(
                "moved {} entries from {} into {}",
                m.moved.len(),
                old.display(),
                new.display()
            ));
            for r in m.replaced {
                log(format!(
                    "name clash, other copy kept in {}: {r}",
                    home::REPLACED
                ));
            }
            if !m.linked {
                log(format!(
                    "couldn't link {} to {}: the TypeScript kiwi won't find its files",
                    old.display(),
                    new.display()
                ));
            }
        }
        Err(e) => log(format!("moving {} stopped part way: {e}", old.display())),
    }
}

#[cfg(unix)]
fn listen(shared: Arc<Shared>, sock: &Path) -> std::io::Result<()> {
    let _ = std::fs::remove_file(sock);
    let l = tokio::net::UnixListener::bind(sock)?;
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(sock, std::fs::Permissions::from_mode(0o600));
    }
    tokio::spawn(async move {
        while let Ok((s, _)) = l.accept().await {
            let peer = s
                .peer_cred()
                .ok()
                .and_then(|c| c.pid())
                .and_then(|p| u32::try_from(p).ok());
            tokio::spawn(sock::serve(shared.clone(), s, peer));
        }
    });
    Ok(())
}

#[cfg(windows)]
fn listen(shared: Arc<Shared>, sock: &Path) -> std::io::Result<()> {
    use tokio::net::windows::named_pipe::ServerOptions;
    let name = sock.to_string_lossy().into_owned();
    let first = ServerOptions::new()
        .first_pipe_instance(true)
        .create(&name)?;
    pipe::accept(name, first, move |conn| {
        tokio::spawn(sock::serve(shared.clone(), conn, None));
    });
    Ok(())
}

/// This process's resident memory in KB, where the OS says.
pub fn rss_kb() -> Option<u64> {
    let s = std::fs::read_to_string("/proc/self/status").ok()?;
    s.lines()
        .find_map(|l| l.strip_prefix("VmRSS:"))
        .and_then(|v| v.trim().trim_end_matches("kB").trim().parse().ok())
}

/// Run the daemon in the foreground until it's asked to stop. Returns the exit code.
/// `kiwi daemon run [--home DIR]`.
pub fn run(args: &[String]) -> i32 {
    let (mut home, mut old) = paths::resolve_home();
    let mut given = paths::given_home().is_some();
    if let Some(o) = old.as_ref().filter(|o| home::pending(o)) {
        // Where a folder link can't be made (Windows without rights), ~/.kiwi stays the home.
        let _ = std::fs::create_dir_all(&home);
        if !home::can_link(&home) {
            home = o.clone();
            old = None;
        }
    }
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "run" => {}
            "--home" => match it.next() {
                Some(h) => {
                    home = PathBuf::from(h);
                    old = None;
                    given = true;
                }
                None => {
                    eprintln!("kiwi daemon: --home needs a folder");
                    return 2;
                }
            },
            other => {
                eprintln!("kiwi daemon: unknown argument {other}");
                return 2;
            }
        }
    }
    if !given && let Some(why) = paths::home_is_gone() {
        eprintln!("kiwi daemon: {why}");
        return 1;
    }
    let served = std::thread::Builder::new()
        .name("daemon".into())
        .stack_size(STACK_BYTES)
        .spawn(move || serve(home, old));
    match served {
        Ok(t) => t
            .join()
            .unwrap_or_else(|panic| std::panic::resume_unwind(panic)),
        Err(e) => {
            eprintln!("kiwi daemon: {e}");
            1
        }
    }
}

const STACK_BYTES: usize = 8 * 1024 * 1024;

fn serve(home: PathBuf, old: Option<PathBuf>) -> i32 {
    let rt = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("kiwi daemon: {e}");
            return 1;
        }
    };
    rt.block_on(async {
        drop(tokio::task::spawn_blocking(host::warm_machine));
        drop(tokio::task::spawn_blocking(harness_path::read_login_path));
        let plugins = Plugins {
            dialer: Arc::new(keys::ProtoKeys { home: home.clone() }),
            supervise: true,
            ..Plugins::default()
        };
        match Daemon::start_folding(&home, old, plugins).await {
            Ok(d) => {
                log(format!("{} listening on {}", VERSION, d.sock.display()));
                d.wait().await;
                0
            }
            Err(e) => {
                eprintln!("kiwi daemon: {e}");
                1
            }
        }
    })
}

#[cfg(all(test, unix))]
mod tests;
