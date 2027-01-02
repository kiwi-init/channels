//! The supervisor: what kiwi-daemon talks to. One actor task owns every harness process.
//!
//! - An agent is added parked: no process. The first [`Supervisor::deliver`] starts its harness,
//!   with the message as the brief, resuming the session it had.
//! - A message for a live agent goes straight to its harness, which queues it if a turn runs.
//! - An agent with nothing left to answer for `park_after` is parked: its process ends, its
//!   session id stays, and the next message resumes it. Codex agents share one app-server, which
//!   ends when the last of them parks.
//! - A harness that exits while it still owes an answer is revived after a backoff, resuming its
//!   session, and told again what it hadn't answered. One that keeps ending at once loses its
//!   session and starts fresh, as `kiwi run` does (`src/headless/runner.ts`).
//! - A turn that gives no sign of life for `stall` is restarted the same way; after `stall_limit`
//!   hangs the agent is stuck until something new is delivered.
//! - Every stop takes the harness's whole process group, and the group is killed again once the
//!   harness exits, so nothing it started is left running.

use crate::codex::Codex;
use crate::mux::{CodexMux, Route};
use crate::process::{Proc, ProcMsg};
use crate::protocol::{Answered, Harness, Out};
use crate::spec::{AgentEvent, Image, Said, SessionSpec};
use crate::telling::{Instructions, Part, Refused, Telling, Told};
use crate::{HarnessKind, adapter, argv};
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::time::{Duration, SystemTime};
use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;

pub type AgentId = String;

/// Timings and limits. The defaults are `kiwi run`'s.
#[derive(Clone, Debug)]
pub struct Knobs {
    /// Park an agent with nothing to answer after this long. `None` keeps harnesses running.
    pub park_after: Option<Duration>,
    /// Its harness still runs a background command: park it this long after its last turn.
    pub background_limit: Duration,
    /// A turn with no output for this long is a hang.
    pub stall: Duration,
    /// How long a stopped harness gets before its group is killed.
    pub grace: Duration,
    /// A run shorter than this is a quick end.
    pub quick_end: Duration,
    /// The first revive waits this long, doubling with each quick end in a row.
    pub backoff: Duration,
    pub backoff_max: Duration,
    /// After this many quick ends in a row the session is dropped and the next start is fresh.
    pub fresh_after: u32,
    /// After this many hangs with nothing new delivered the agent is stuck.
    pub stall_limit: u32,
    pub tick: Duration,
    /// Run every Codex agent on one `codex app-server`.
    pub share_codex: bool,
    /// Said first to a session revived after a crash or a hang.
    pub revive_text: String,
}

impl Default for Knobs {
    fn default() -> Self {
        Knobs {
            park_after: Some(Duration::from_secs(5 * 60)),
            background_limit: Duration::from_secs(2 * 60 * 60),
            stall: Duration::from_secs(20 * 60),
            grace: Duration::from_secs(5),
            quick_end: Duration::from_secs(30),
            backoff: Duration::from_secs(5),
            backoff_max: Duration::from_secs(5 * 60),
            fresh_after: 3,
            stall_limit: 3,
            tick: Duration::from_millis(250),
            share_codex: true,
            revive_text: "Kiwi restarted your session after it stopped. Pick up where you left off; what you hadn't answered yet follows.".into(),
        }
    }
}

impl Knobs {
    /// The wait before the next start after `quick_ends` quick ends in a row: 5 s, doubling, capped.
    pub fn backoff_for(&self, quick_ends: u32) -> Duration {
        let doubled = self
            .backoff
            .saturating_mul(1u32 << quick_ends.saturating_sub(1).min(20));
        doubled.min(self.backoff_max)
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Run(u64);

impl Run {
    fn next(&mut self) -> Run {
        self.0 += 1;
        *self
    }
}

/// What the supervisor tells the daemon.
#[derive(Clone, Debug, PartialEq)]
pub enum SupEvent {
    /// Something the agent's harness reported.
    Agent {
        agent: AgentId,
        event: AgentEvent,
    },
    /// A harness process started (or, shared, took on this agent's thread).
    Spawned {
        agent: AgentId,
        pid: u32,
        resume: Option<String>,
        shared: bool,
        run: Run,
    },
    Compacted {
        agent: AgentId,
        run: Run,
    },
    Unanswered {
        agent: AgentId,
        error: String,
    },
    /// The session the agent is in now, and whether that one has its instructions.
    Session {
        agent: AgentId,
        session: Option<String>,
        told: Told,
    },
    Refused {
        agent: AgentId,
        refused: Refused,
    },
    Answering {
        agent: AgentId,
        ids: Vec<String>,
    },
    /// No process runs for the agent now. The session is kept for the next message.
    Parked {
        agent: AgentId,
        session: Option<String>,
    },
    BackgroundCut {
        agent: AgentId,
        after: Duration,
    },
    /// A turn gave no sign of life for this long; the harness is being restarted.
    Stalled {
        agent: AgentId,
        quiet: Duration,
    },
    /// The harness ended while it still owed an answer; it starts again after `after`.
    Reviving {
        agent: AgentId,
        after: Duration,
        resume: Option<String>,
        run: Run,
    },
    /// The session can't be resumed, or kept failing: the next start is fresh.
    SessionDropped {
        agent: AgentId,
        session: String,
        why: String,
    },
    /// Hung `stalls` times on the same work: not restarted until something new is delivered.
    Stuck {
        agent: AgentId,
        stalls: u32,
    },
    /// The harness couldn't be started at all.
    Failed {
        agent: AgentId,
        error: String,
        given_again: bool,
    },
    /// The agent is gone from the supervisor.
    Ended {
        agent: AgentId,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AgentState {
    Parked,
    Live,
    Reviving,
    Stuck,
}

#[derive(Clone, Debug, PartialEq)]
pub struct AgentStatus {
    pub agent: AgentId,
    pub state: AgentState,
    pub pid: Option<u32>,
    pub session: Option<String>,
    /// Messages delivered that no turn has answered yet.
    pub owed: usize,
    pub quiet: Duration,
}

/// How an agent's harness runs.
#[derive(Clone, Debug)]
pub enum Launch {
    /// Headless over its protocol. `spec.brief` is ignored: the brief is what's delivered.
    Headless(SessionSpec),
    /// Interactive, in a tmux pane.
    #[cfg(unix)]
    Tmux(crate::tmux::TmuxSpec),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Reminder {
    /// For an agent that reads its instructions with it, which say where its work stands.
    pub text: String,
    pub if_briefed: String,
}

enum Cmd {
    Add(AgentId, Box<Launch>, Option<String>),
    Deliver(AgentId, String),
    Say(AgentId, Said, String),
    Instructions(AgentId, Instructions),
    Told(AgentId, String, Option<Part>),
    Looked(AgentId, String, SystemTime, bool),
    Remind(AgentId, Run, Reminder),
    Interrupt(AgentId),
    Park(AgentId),
    End(AgentId),
    Status(oneshot::Sender<Vec<AgentStatus>>),
    Shutdown(oneshot::Sender<()>),
}

/// The handle the daemon holds. Cheap to clone; the actor stops (killing every harness) when the
/// last handle is dropped or [`Supervisor::shutdown`] is called.
#[derive(Clone)]
pub struct Supervisor {
    tx: mpsc::UnboundedSender<Cmd>,
}

impl Supervisor {
    /// Starts the actor on the current tokio runtime.
    pub fn start(knobs: Knobs) -> (Supervisor, mpsc::UnboundedReceiver<SupEvent>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let (events, out) = mpsc::unbounded_channel();
        let (io_tx, io_rx) = mpsc::unbounded_channel();
        let actor = Actor {
            knobs,
            events,
            slots: HashMap::new(),
            hosts: HashMap::new(),
            next_host: 1,
            last_run: Run::default(),
            io_tx,
            closing: None,
        };
        tokio::spawn(actor.run(rx, io_rx));
        (Supervisor { tx }, out)
    }

    /// Adds an agent, parked. `session` is the harness session it had before (from the store), if any.
    pub fn add(&self, agent: impl Into<AgentId>, launch: Launch, session: Option<String>) {
        let _ = self
            .tx
            .send(Cmd::Add(agent.into(), Box::new(launch), session));
    }

    /// Gives the agent a message, starting its harness if it's parked.
    pub fn deliver(&self, agent: impl Into<AgentId>, text: impl Into<String>) {
        let _ = self.tx.send(Cmd::Deliver(agent.into(), text.into()));
    }

    pub fn say(&self, agent: impl Into<AgentId>, said: Said, id: impl Into<String>) {
        let _ = self.tx.send(Cmd::Say(agent.into(), said, id.into()));
    }

    /// What the agent's session is told once, in front of the next prompt it is written.
    pub fn instructions(&self, agent: impl Into<AgentId>, now: Instructions) {
        let _ = self.tx.send(Cmd::Instructions(agent.into(), now));
    }

    /// `session` has its instructions, with this part of them.
    pub fn told(&self, agent: impl Into<AgentId>, session: impl Into<String>, part: Option<Part>) {
        let _ = self.tx.send(Cmd::Told(agent.into(), session.into(), part));
    }

    /// Whether `session` kept the prompt that was refused at `at`. Claude Code and Codex are
    /// written nothing between [`SupEvent::Refused`] and this.
    pub fn looked(
        &self,
        agent: impl Into<AgentId>,
        session: impl Into<String>,
        at: SystemTime,
        kept: bool,
    ) {
        let cmd = Cmd::Looked(agent.into(), session.into(), at, kept);
        let _ = self.tx.send(cmd);
    }

    pub fn remind(&self, agent: impl Into<AgentId>, run: Run, reminder: Reminder) {
        let _ = self.tx.send(Cmd::Remind(agent.into(), run, reminder));
    }

    /// Stops the running turn. Claude Code can't do that mid-process, so its agent is parked instead.
    pub fn interrupt(&self, agent: impl Into<AgentId>) {
        let _ = self.tx.send(Cmd::Interrupt(agent.into()));
    }

    /// Ends the agent's harness now and keeps its session. Anything it owed is forgotten.
    pub fn park(&self, agent: impl Into<AgentId>) {
        let _ = self.tx.send(Cmd::Park(agent.into()));
    }

    /// Ends the agent's harness and forgets the agent.
    pub fn end(&self, agent: impl Into<AgentId>) {
        let _ = self.tx.send(Cmd::End(agent.into()));
    }

    pub async fn status(&self) -> Vec<AgentStatus> {
        let (tx, rx) = oneshot::channel();
        let _ = self.tx.send(Cmd::Status(tx));
        rx.await.unwrap_or_default()
    }

    /// Stops every harness and waits for them to exit (at most the grace period and a second).
    pub async fn shutdown(&self) {
        let (tx, rx) = oneshot::channel();
        if self.tx.send(Cmd::Shutdown(tx)).is_ok() {
            let _ = rx.await;
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Why {
    Park,
    Stall,
    End,
    Shutdown,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum State {
    Parked,
    Live(u64),
    Reviving(Instant),
    Stuck,
}

#[derive(Default)]
struct Owed {
    text: String,
    reminds: bool,
    images: Vec<Image>,
    ids: Vec<String>,
}

fn whole(parts: impl IntoIterator<Item = String>) -> String {
    let said: Vec<String> = parts.into_iter().filter(|p| !p.is_empty()).collect();
    said.join("\n\n")
}

struct Slot {
    launch: Launch,
    session: Option<String>,
    state: State,
    /// Messages delivered that no turn has answered yet, oldest first.
    owed: VecDeque<Owed>,
    unsure: bool,
    own_turn: bool,
    background: Vec<String>,
    cut: Vec<(String, Instant)>,
    reminder: Option<Reminder>,
    telling: Telling,
    said_session: (Option<String>, Told),
    /// It was restarted with its instructions, so a reminder after the restart says nothing new.
    told_all: bool,
    unanswered: bool,
    waiting_since: Option<std::time::Instant>,
    failed_starts: u32,
    run: Run,
    began: Instant,
    turned: Instant,
    last: Instant,
    resumed: Option<String>,
    said_started: bool,
    stopping: Option<Why>,
    quick_ends: u32,
    stalls: u32,
    pid: Option<u32>,
}

impl Slot {
    fn owe(&mut self, more: Owed) {
        if self.idle() {
            self.last = Instant::now();
        }
        self.unsure = false;
        self.owed.push_back(more);
    }

    fn idle(&self) -> bool {
        !self.own_turn && (self.owed.is_empty() || self.unsure)
    }

    fn cut_background(&mut self) {
        let now = Instant::now();
        let cut = self.background.drain(..).map(|what| (what, now));
        self.cut.extend(cut);
    }

    fn told_of_cut(&mut self) -> String {
        let Some((_, first)) = self.cut.first() else {
            return String::new();
        };
        let ago = match first.elapsed().as_secs() / 60 {
            0 => "just now".to_owned(),
            1 => "1 minute ago".to_owned(),
            n @ 2..120 => format!("{n} minutes ago"),
            n => format!("{} hours ago", n / 60),
        };
        let names: Vec<String> = self
            .cut
            .drain(..)
            .map(|(what, _)| format!("“{what}”"))
            .collect();
        format!(
            "Your harness was stopped {ago}, and what it ran in the background ended with it: {}. Start it again if you still need it.",
            names.join(", ")
        )
    }

    fn turn_ended(&mut self, answered: Answered) -> Vec<String> {
        self.own_turn = false;
        self.told_all = false;
        self.turned = Instant::now();
        self.unsure = answered == Answered::OldestAtLeast;
        let these = match answered {
            Answered::Oldest | Answered::OldestAtLeast => vec![0],
            Answered::These(these) => these,
        };
        let mut done = Vec::new();
        for (n, owed) in std::mem::take(&mut self.owed).into_iter().enumerate() {
            if these.contains(&n) {
                done.push(owed);
            } else {
                self.owed.push_back(owed);
            }
        }
        if done.iter().any(|o| o.reminds) && !self.owed.iter().any(|o| o.reminds) {
            self.reminder = None;
        }
        done.into_iter().flat_map(|o| o.ids).collect()
    }

    fn revive(&mut self, agent: &AgentId, after: Duration) -> SupEvent {
        self.reminder = None;
        self.told_all = false;
        self.telling.forget_standing();
        self.state = State::Reviving(Instant::now() + after);
        SupEvent::Reviving {
            agent: agent.clone(),
            after,
            resume: self.session.clone(),
            run: self.run,
        }
    }
}

enum Io {
    Proc(Proc),
    #[cfg(unix)]
    Pane(crate::tmux::Pane),
}

impl Io {
    fn stop(&self, grace: Duration) {
        match self {
            Io::Proc(p) => p.stop(grace),
            #[cfg(unix)]
            Io::Pane(p) => p.stop(grace),
        }
    }
    fn write(&self, line: String) {
        match self {
            Io::Proc(p) => p.write(line),
            // A pane is typed into by its driver, not written to.
            #[cfg(unix)]
            Io::Pane(_) => {}
        }
    }
}

struct Host {
    io: Io,
    lanes: HashMap<AgentId, Box<dyn Harness>>,
    /// Set for a shared Codex app-server.
    mux: Option<CodexMux<AgentId>>,
    /// The Codex binary a shared server runs, so agents with the same one share it.
    shared_bin: Option<PathBuf>,
    stopping: bool,
}

struct Actor {
    knobs: Knobs,
    events: mpsc::UnboundedSender<SupEvent>,
    slots: HashMap<AgentId, Slot>,
    hosts: HashMap<u64, Host>,
    next_host: u64,
    last_run: Run,
    io_tx: mpsc::UnboundedSender<(u64, ProcMsg)>,
    closing: Option<(oneshot::Sender<()>, Instant)>,
}

impl Actor {
    async fn run(
        mut self,
        mut cmds: mpsc::UnboundedReceiver<Cmd>,
        mut io: mpsc::UnboundedReceiver<(u64, ProcMsg)>,
    ) {
        let mut tick = tokio::time::interval(self.knobs.tick);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                cmd = cmds.recv(), if self.closing.is_none() => match cmd {
                    Some(cmd) => self.command(cmd),
                    None => {
                        // Every handle is gone: nobody can drive these agents any more.
                        let (tx, _) = oneshot::channel();
                        self.command(Cmd::Shutdown(tx));
                    }
                },
                Some((host, msg)) = io.recv() => self.io(host, msg),
                _ = tick.tick() => self.tick(),
            }
            if let Some((_, deadline)) = &self.closing
                && (self.hosts.is_empty() || Instant::now() >= *deadline)
            {
                if let Some((done, _)) = self.closing.take() {
                    let _ = done.send(());
                }
                // Dropping the hosts kills whatever is still running.
                return;
            }
        }
    }

    fn emit(&self, e: SupEvent) {
        let _ = self.events.send(e);
    }

    fn command(&mut self, cmd: Cmd) {
        match cmd {
            Cmd::Add(agent, launch, session) => {
                if self.slots.contains_key(&agent) {
                    return;
                }
                let now = Instant::now();
                let looks_back = matches!(&*launch, Launch::Headless(spec)
                    if matches!(spec.kind, HarnessKind::Claude | HarnessKind::Codex));
                let slot = Slot {
                    launch: *launch,
                    telling: Telling::of(session.clone(), looks_back),
                    said_session: (session.clone(), Told::No),
                    session,
                    state: State::Parked,
                    owed: VecDeque::new(),
                    unsure: false,
                    own_turn: false,
                    background: Vec::new(),
                    cut: Vec::new(),
                    reminder: None,
                    told_all: false,
                    unanswered: false,
                    waiting_since: None,
                    failed_starts: 0,
                    run: self.last_run.next(),
                    began: now,
                    turned: now,
                    last: now,
                    resumed: None,
                    said_started: false,
                    stopping: None,
                    quick_ends: 0,
                    stalls: 0,
                    pid: None,
                };
                self.slots.insert(agent, slot);
            }
            Cmd::Deliver(agent, text) => self.deliver(
                &agent,
                Owed {
                    text,
                    ..Owed::default()
                },
            ),
            Cmd::Instructions(agent, now) => {
                if let Some(slot) = self.slots.get_mut(&agent) {
                    slot.telling.instructions(now);
                }
            }
            Cmd::Told(agent, session, part) => {
                if let Some(slot) = self.slots.get_mut(&agent) {
                    slot.telling.told(&session, part);
                }
                self.say_session(&agent);
            }
            Cmd::Looked(agent, session, at, kept) => {
                let Some(slot) = self.slots.get_mut(&agent) else {
                    return;
                };
                slot.telling.looked(&session, at, kept);
                let live = match slot.state {
                    State::Live(host) if slot.stopping.is_none() => Some(host),
                    _ => None,
                };
                self.say_session(&agent);
                if let Some(host) = live {
                    self.on_lane(host, &agent, |h, out| h.go_on(out));
                }
            }
            Cmd::Say(agent, said, id) => self.deliver(
                &agent,
                Owed {
                    text: said.text,
                    images: said.images,
                    ids: vec![id],
                    ..Owed::default()
                },
            ),
            Cmd::Remind(agent, run, reminder) => {
                let Some(slot) = self.slots.get_mut(&agent).filter(|s| s.run == run) else {
                    return;
                };
                if std::mem::take(&mut slot.told_all) {
                    return;
                }
                let text = match slot.telling.is_known() {
                    true => &reminder.if_briefed,
                    false => &reminder.text,
                }
                .clone();
                match slot.state {
                    State::Parked | State::Stuck => {}
                    State::Live(_) if slot.stopping.is_none() && text.is_empty() => {}
                    State::Live(host) if slot.stopping.is_none() => {
                        slot.owe(Owed {
                            reminds: true,
                            ..Owed::default()
                        });
                        slot.reminder = Some(reminder);
                        self.on_lane(host, &agent, |h, out| h.send(&text, out));
                    }
                    State::Live(_) | State::Reviving(_) => {
                        slot.reminder = Some(reminder);
                    }
                }
            }
            Cmd::Interrupt(agent) => {
                let Some(State::Live(host)) = self.slots.get(&agent).map(|s| s.state) else {
                    return;
                };
                let mut can = true;
                self.on_lane(host, &agent, |h, out| can = h.interrupt(out));
                if can {
                    if let Some(slot) = self.slots.get_mut(&agent) {
                        slot.owed.clear();
                        slot.reminder = None;
                    }
                } else {
                    self.drop_owed(&agent);
                    self.stop(&agent, Why::Park);
                }
            }
            Cmd::Park(agent) => match self.slots.get_mut(&agent) {
                Some(slot) if matches!(slot.state, State::Live(_)) => {
                    self.drop_owed(&agent);
                    self.stop(&agent, Why::Park);
                }
                Some(slot) => {
                    slot.owed.clear();
                    slot.reminder = None;
                    slot.run = self.last_run.next();
                    if slot.state != State::Parked {
                        slot.state = State::Parked;
                        let session = slot.session.clone();
                        self.emit(SupEvent::Parked { agent, session });
                    }
                }
                None => {}
            },
            Cmd::End(agent) => match self.slots.get(&agent).map(|s| s.state) {
                Some(State::Live(_)) => self.stop(&agent, Why::End),
                Some(_) => {
                    self.slots.remove(&agent);
                    self.emit(SupEvent::Ended { agent });
                }
                None => {}
            },
            Cmd::Status(reply) => {
                let now = Instant::now();
                let mut all: Vec<AgentStatus> = self
                    .slots
                    .iter()
                    .map(|(agent, s)| AgentStatus {
                        agent: agent.clone(),
                        state: match s.state {
                            State::Parked => AgentState::Parked,
                            State::Live(_) => AgentState::Live,
                            State::Reviving(_) => AgentState::Reviving,
                            State::Stuck => AgentState::Stuck,
                        },
                        pid: matches!(s.state, State::Live(_)).then_some(s.pid).flatten(),
                        session: s.session.clone(),
                        owed: s.owed.len(),
                        quiet: now.saturating_duration_since(s.last),
                    })
                    .collect();
                all.sort_by(|a, b| a.agent.cmp(&b.agent));
                let _ = reply.send(all);
            }
            Cmd::Shutdown(done) => {
                let agents: Vec<AgentId> = self
                    .slots
                    .iter()
                    .filter(|(_, s)| matches!(s.state, State::Live(_)))
                    .map(|(a, _)| a.clone())
                    .collect();
                for a in agents {
                    self.stop(&a, Why::Shutdown);
                }
                for host in self.hosts.values_mut() {
                    if !host.stopping {
                        host.stopping = true;
                        host.io.stop(self.knobs.grace);
                    }
                }
                self.closing = Some((
                    done,
                    Instant::now() + self.knobs.grace + Duration::from_secs(1),
                ));
            }
        }
    }

    fn deliver(&mut self, agent: &AgentId, owed: Owed) {
        let Some(slot) = self.slots.get_mut(agent) else {
            return;
        };
        let said = Said {
            text: owed.text.clone(),
            images: owed.images.clone(),
        };
        let from_a_person = !owed.ids.is_empty();
        slot.owe(owed);
        slot.stalls = 0;
        match slot.state {
            State::Parked => self.wake(agent, false),
            State::Stuck => {
                let resume = slot.session.clone();
                slot.told_all = slot.telling.brings_all();
                let run = slot.run;
                self.emit(SupEvent::Reviving {
                    agent: agent.clone(),
                    after: Duration::ZERO,
                    resume,
                    run,
                });
                self.wake(agent, false);
            }
            // A harness on its way out: the message waits for the next start.
            State::Live(_) if slot.stopping.is_some() => {}
            State::Live(host) if from_a_person => {
                self.on_lane(host, agent, |h, out| h.say(&said, out));
            }
            State::Live(host) => self.on_lane(host, agent, |h, out| h.send(&said.text, out)),
            State::Reviving(_) => {}
        }
    }

    /// Starts (or revives) an agent's harness with everything it owes as the brief.
    fn wake(&mut self, agent: &AgentId, revive: bool) {
        let knobs = self.knobs.clone();
        let Some(slot) = self.slots.get_mut(agent) else {
            return;
        };
        let untold = slot.cut.clone();
        let cut = slot.told_of_cut();
        let images: Vec<Image> = slot.owed.iter().flat_map(|o| o.images.clone()).collect();
        let ids: Vec<String> = slot.owed.iter().flat_map(|o| o.ids.clone()).collect();
        let owed = whole(std::iter::once(cut).chain(slot.owed.drain(..).map(|o| o.text)));
        slot.unsure = false;
        // The brief is one turn, so it is one thing owed.
        slot.owed.push_back(Owed {
            text: owed.clone(),
            reminds: slot.reminder.is_some(),
            images: images.clone(),
            ids,
        });
        let due = slot.telling.brings_all();
        let reminder = slot
            .reminder
            .clone()
            .map(|r| if due { r.text } else { r.if_briefed });
        let reminder = reminder.unwrap_or_default();
        let notice = revive.then(|| knobs.revive_text.clone());
        let brief = whole([reminder, notice.unwrap_or_default(), owed]);
        let run = slot.run;
        let resume = slot.session.clone();
        let now = Instant::now();
        slot.began = now;
        slot.turned = now;
        slot.last = now;
        slot.resumed = resume.clone();
        slot.said_started = false;
        slot.unanswered = false;
        slot.stopping = None;
        let launch = slot.launch.clone();
        let started = match launch {
            Launch::Headless(mut spec) => {
                spec.brief = brief;
                spec.images = images;
                spec.resume = resume.clone();
                if spec.kind == HarnessKind::Codex && knobs.share_codex {
                    self.join_codex(agent, spec)
                } else {
                    self.spawn_solo(agent, spec)
                }
            }
            #[cfg(unix)]
            Launch::Tmux(spec) => self.spawn_pane(agent, spec, brief, resume.clone()),
        };
        match started {
            Ok((host, pid, shared)) => {
                if let Some(slot) = self.slots.get_mut(agent) {
                    slot.state = State::Live(host);
                    slot.pid = Some(pid);
                    slot.failed_starts = 0;
                }
                self.emit(SupEvent::Spawned {
                    agent: agent.clone(),
                    pid,
                    resume,
                    shared,
                    run,
                });
            }
            Err(error) => {
                let mut reviving = None;
                if let Some(slot) = self.slots.get_mut(agent) {
                    slot.run = self.last_run.next();
                    if revive {
                        slot.failed_starts += 1;
                        reviving = Some(slot.revive(agent, knobs.backoff_for(slot.failed_starts)));
                    } else {
                        slot.state = State::Parked;
                        slot.owed.clear();
                        slot.reminder = None;
                        slot.cut = untold;
                    }
                }
                self.emit(SupEvent::Failed {
                    agent: agent.clone(),
                    error,
                    given_again: revive,
                });
                if let Some(reviving) = reviving {
                    self.emit(reviving);
                }
            }
        }
    }

    fn new_host(
        &mut self,
        io: Io,
        mux: Option<CodexMux<AgentId>>,
        shared_bin: Option<PathBuf>,
    ) -> u64 {
        let id = self.next_host;
        self.next_host += 1;
        self.hosts.insert(
            id,
            Host {
                io,
                lanes: HashMap::new(),
                mux,
                shared_bin,
                stopping: false,
            },
        );
        id
    }

    fn spawn_solo(
        &mut self,
        agent: &AgentId,
        spec: SessionSpec,
    ) -> Result<(u64, u32, bool), String> {
        let id = self.next_host;
        let proc = Proc::spawn(&argv(&spec), &spec.dir, &spec.env, id, self.io_tx.clone())
            .map_err(|e| format!("couldn't start {}: {e}", spec.bin.display()))?;
        let pid = proc.pid();
        let host = self.new_host(Io::Proc(proc), None, None);
        let mut lane = adapter(&spec);
        if let Some(slot) = self.slots.get_mut(agent) {
            lane.waits_since(slot.waiting_since.take());
        }
        self.hosts
            .get_mut(&host)
            .expect("just added")
            .lanes
            .insert(agent.clone(), lane);
        self.on_lane(host, agent, |h, out| h.start(out));
        Ok((host, pid, false))
    }

    fn join_codex(
        &mut self,
        agent: &AgentId,
        spec: SessionSpec,
    ) -> Result<(u64, u32, bool), String> {
        let found = self
            .hosts
            .iter()
            .find(|(_, h)| !h.stopping && h.shared_bin.as_ref() == Some(&spec.bin))
            .map(|(id, _)| *id);
        let host = match found {
            Some(id) => id,
            None => {
                let id = self.next_host;
                let env = crate::env::shared_process_env(&spec.env);
                let proc = Proc::spawn(&argv(&spec), &spec.dir, &env, id, self.io_tx.clone())
                    .map_err(|e| format!("couldn't start {}: {e}", spec.bin.display()))?;
                let mut mux = CodexMux::new();
                proc.write(mux.hello());
                self.new_host(Io::Proc(proc), Some(mux), Some(spec.bin.clone()))
            }
        };
        let h = self.hosts.get_mut(&host).expect("found or added");
        let pid = match &h.io {
            Io::Proc(p) => p.pid(),
            #[cfg(unix)]
            Io::Pane(_) => 0,
        };
        let ready = h.mux.as_ref().is_some_and(CodexMux::ready);
        h.lanes
            .insert(agent.clone(), Box::new(Codex::shared(&spec)));
        if ready {
            self.on_lane(host, agent, |h, out| h.start(out));
        }
        Ok((host, pid, true))
    }

    #[cfg(unix)]
    fn spawn_pane(
        &mut self,
        agent: &AgentId,
        spec: crate::tmux::TmuxSpec,
        brief: String,
        resume: Option<String>,
    ) -> Result<(u64, u32, bool), String> {
        let (pane, driver) = crate::tmux::start(&spec, agent, brief, resume)?;
        let pid = pane.pid();
        let host = self.new_host(Io::Pane(pane), None, None);
        self.hosts
            .get_mut(&host)
            .expect("just added")
            .lanes
            .insert(agent.clone(), Box::new(driver));
        self.on_lane(host, agent, |h, out| h.start(out));
        Ok((host, pid, false))
    }

    /// Runs `act` on an agent's lane and carries out what it produced.
    fn on_lane(
        &mut self,
        host: u64,
        agent: &AgentId,
        act: impl FnOnce(&mut dyn Harness, &mut Out),
    ) {
        let Some(h) = self.hosts.get_mut(&host) else {
            return;
        };
        let Some(lane) = h.lanes.get_mut(agent) else {
            return;
        };
        let mut out = Out::default();
        let slot = self.slots.get_mut(agent);
        out.telling = slot.map_or_else(Telling::default, |s| std::mem::take(&mut s.telling));
        act(lane.as_mut(), &mut out);
        if let Some(slot) = self.slots.get_mut(agent) {
            slot.telling = std::mem::take(&mut out.telling);
        }
        self.apply(host, agent, out);
    }

    /// Tells the daemon what changed about the agent's session and its instructions.
    fn say_session(&mut self, agent: &AgentId) {
        let Some(slot) = self.slots.get_mut(agent) else {
            return;
        };
        let now = slot.telling.state();
        let refused = slot.telling.take_refused();
        if slot.said_session != now {
            slot.said_session = now.clone();
            self.emit(SupEvent::Session {
                agent: agent.clone(),
                session: now.0,
                told: now.1,
            });
        }
        if let Some(refused) = refused {
            self.emit(SupEvent::Refused {
                agent: agent.clone(),
                refused,
            });
        }
    }

    fn apply(&mut self, host: u64, agent: &AgentId, out: Out) {
        if let Some(h) = self.hosts.get_mut(&host) {
            for line in out.writes {
                let line = match h.mux.as_mut() {
                    Some(mux) => mux.outgoing(agent, line),
                    None => line,
                };
                h.io.write(line);
            }
        }
        let now = Instant::now();
        let background = |e: &AgentEvent| matches!(e, AgentEvent::Background { .. });
        let only_background = !out.events.is_empty() && out.events.iter().all(background);
        if out.activity
            && let Some(slot) = self.slots.get_mut(agent)
            && (slot.idle() || !only_background)
        {
            slot.last = now;
        }
        let mut answered = out.answered;
        let starts_turns = self
            .hosts
            .get(&host)
            .and_then(|h| h.lanes.get(agent))
            .is_some_and(|lane| lane.kind() == HarnessKind::Claude);
        for event in out.events {
            let started = self.slots.get(agent).is_some_and(|s| s.said_started);
            if let AgentEvent::TurnEnd {
                ok: false, error, ..
            } = &event
                && (out.kill || !started)
            {
                self.unanswered(agent, error.clone().unwrap_or_default());
                continue;
            }
            let mut compacted = None;
            let mut ids = Vec::new();
            if let Some(slot) = self.slots.get_mut(agent) {
                if slot.idle() || !background(&event) {
                    slot.last = now;
                }
                match &event {
                    AgentEvent::Started { session_id, .. } => {
                        if !session_id.is_empty() {
                            slot.session = Some(session_id.clone());
                        }
                        slot.said_started = true;
                        slot.own_turn = starts_turns;
                        slot.unsure = false;
                    }
                    AgentEvent::Text { .. } | AgentEvent::Note { .. } | AgentEvent::Tool { .. } => {
                        slot.unsure = false
                    }
                    AgentEvent::Background { running } if slot.stopping.is_none() => {
                        slot.background.clone_from(running);
                    }
                    AgentEvent::TurnEnd { .. } => {
                        ids = slot.turn_ended(std::mem::take(&mut answered));
                    }
                    AgentEvent::Compacted => compacted = Some(slot.run),
                    _ => {}
                }
            }
            if !ids.is_empty() {
                self.emit(SupEvent::Answering {
                    agent: agent.clone(),
                    ids,
                });
            }
            self.emit(SupEvent::Agent {
                agent: agent.clone(),
                event,
            });
            if let Some(run) = compacted {
                self.emit(SupEvent::Compacted {
                    agent: agent.clone(),
                    run,
                });
            }
        }
        self.say_session(agent);
        if out.kill {
            let shared = self.hosts.get(&host).is_some_and(|h| h.mux.is_some());
            if shared {
                self.detach(host, agent);
                self.ended(agent);
            } else if let Some(h) = self.hosts.get_mut(&host)
                && !h.stopping
            {
                h.stopping = true;
                h.io.stop(self.knobs.grace);
            }
        }
    }

    fn unanswered(&mut self, agent: &AgentId, error: String) {
        let Some(slot) = self.slots.get_mut(agent) else {
            return;
        };
        slot.last = Instant::now();
        if !std::mem::replace(&mut slot.unanswered, true) {
            self.emit(SupEvent::Unanswered {
                agent: agent.clone(),
                error,
            });
        }
    }

    fn drop_owed(&mut self, agent: &AgentId) {
        if let Some(slot) = self.slots.get_mut(agent) {
            slot.owed.clear();
            slot.unsure = false;
        }
    }

    /// Asks an agent's harness to end. Its exit then decides what happens next.
    fn stop(&mut self, agent: &AgentId, why: Why) {
        let Some(slot) = self.slots.get_mut(agent) else {
            return;
        };
        let State::Live(host) = slot.state else {
            return;
        };
        slot.stopping = Some(why);
        slot.cut_background();
        if why == Why::Park {
            slot.reminder = None;
        }
        let shared = self.hosts.get(&host).is_some_and(|h| h.mux.is_some());
        if shared {
            self.detach(host, agent);
            self.ended(agent);
        } else if let Some(h) = self.hosts.get_mut(&host)
            && !h.stopping
        {
            h.stopping = true;
            h.io.stop(self.knobs.grace);
        }
    }

    /// Takes an agent's thread off a shared app-server, interrupting its turn. The server ends when
    /// no thread is left on it.
    fn detach(&mut self, host: u64, agent: &AgentId) {
        let owed = self.slots.get(agent).is_some_and(|s| !s.owed.is_empty());
        if owed {
            self.on_lane(host, agent, |h, out| {
                h.interrupt(out);
            });
        }
        let grace = self.knobs.grace;
        if let Some(h) = self.hosts.get_mut(&host) {
            h.lanes.remove(agent);
            if let Some(mux) = h.mux.as_mut() {
                mux.forget(agent);
            }
            if h.lanes.is_empty() && !h.stopping {
                h.stopping = true;
                h.io.stop(grace);
            }
        }
    }

    fn io(&mut self, host: u64, msg: ProcMsg) {
        match msg {
            ProcMsg::Line(line) => self.line(host, line),
            ProcMsg::Exited { code, error } => self.exited(host, code, error),
        }
    }

    fn line(&mut self, host: u64, line: String) {
        let Some(h) = self.hosts.get_mut(&host) else {
            return;
        };
        let Some(mux) = h.mux.as_mut() else {
            let Some(agent) = h.lanes.keys().next().cloned() else {
                return;
            };
            self.on_lane(host, &agent, |h, out| {
                out.activity = true;
                h.line(&line, out);
            });
            return;
        };
        let only = (h.lanes.len() == 1)
            .then(|| h.lanes.keys().next().cloned())
            .flatten();
        let lanes = &h.lanes;
        let route = mux.incoming(
            &line,
            |t| {
                lanes
                    .iter()
                    .find(|(_, l)| l.session_id() == Some(t))
                    .map(|(a, _)| a.clone())
            },
            only,
        );
        match route {
            Route::Lane(agent, line) => self.on_lane(host, &agent, |h, out| {
                out.activity = true;
                h.line(&line, out);
            }),
            Route::Ready(Ok(lines)) => {
                for l in lines {
                    h.io.write(l);
                }
                let agents: Vec<AgentId> = h.lanes.keys().cloned().collect();
                for a in agents {
                    self.on_lane(host, &a, |h, out| h.start(out));
                }
            }
            Route::Ready(Err(e)) => {
                let agents: Vec<AgentId> = h.lanes.keys().cloned().collect();
                for a in agents {
                    self.apply(
                        host,
                        &a,
                        Out {
                            events: vec![AgentEvent::turn_failed(e.clone())],
                            ..Out::default()
                        },
                    );
                }
                if let Some(h) = self.hosts.get_mut(&host) {
                    h.stopping = true;
                    h.io.stop(self.knobs.grace);
                }
            }
            Route::Nobody(Some(answer)) => h.io.write(answer),
            Route::Nobody(None) => {}
        }
    }

    fn exited(&mut self, host: u64, code: Option<i32>, error: Option<String>) {
        let Some(mut h) = self.hosts.remove(&host) else {
            return;
        };
        let mut agents: Vec<AgentId> = h.lanes.keys().cloned().collect();
        agents.sort();
        for agent in agents {
            let mut out = Out::default();
            if let Some(lane) = h.lanes.get_mut(&agent)
                && let Some(slot) = self.slots.get_mut(&agent)
            {
                out.telling = std::mem::take(&mut slot.telling);
                out.telling.lost();
                lane.closed(&mut out);
                slot.telling = std::mem::take(&mut out.telling);
                slot.waiting_since = lane.waiting_since();
            }
            for event in out.events {
                match event {
                    AgentEvent::TurnEnd { error, .. } => {
                        self.unanswered(&agent, error.unwrap_or_default());
                    }
                    event => self.emit(SupEvent::Agent {
                        agent: agent.clone(),
                        event,
                    }),
                }
            }
            self.emit(SupEvent::Agent {
                agent: agent.clone(),
                event: AgentEvent::Exit {
                    code,
                    error: error.clone(),
                },
            });
            self.ended(&agent);
        }
    }

    /// An agent's harness is gone: decide between parked, revived, stuck and forgotten.
    fn ended(&mut self, agent: &AgentId) {
        let knobs = self.knobs.clone();
        if let Some(slot) = self.slots.get_mut(agent) {
            slot.telling.lost();
        }
        self.say_session(agent);
        let Some(slot) = self.slots.get_mut(agent) else {
            return;
        };
        let why = slot.stopping.take();
        slot.cut_background();
        let own_turn = std::mem::take(&mut slot.own_turn);
        slot.pid = None;
        slot.run = self.last_run.next();
        let session = slot.session.clone();
        match why {
            Some(Why::End) => {
                self.slots.remove(agent);
                self.emit(SupEvent::Ended {
                    agent: agent.clone(),
                });
                return;
            }
            Some(Why::Park) => {
                slot.state = State::Parked;
                slot.quick_ends = 0;
                let woken = !slot.idle();
                let cut = !slot.cut.is_empty() && !woken;
                self.emit(SupEvent::Parked {
                    agent: agent.clone(),
                    session,
                });
                if cut {
                    self.emit(SupEvent::BackgroundCut {
                        agent: agent.clone(),
                        after: knobs.background_limit,
                    });
                }
                if woken {
                    // Something came in while it was stopping.
                    self.wake(agent, false);
                }
                return;
            }
            Some(Why::Shutdown) => {
                slot.state = State::Parked;
                return;
            }
            Some(Why::Stall) | None => {}
        }
        let stalled = why == Some(Why::Stall);
        let lived = Instant::now().saturating_duration_since(slot.began);
        slot.quick_ends = if lived < knobs.quick_end {
            slot.quick_ends + 1
        } else {
            0
        };
        let dead = !slot.said_started && slot.resumed.is_some() && !stalled;
        let mut events = Vec::new();
        if let Some(s) = slot.session.clone()
            && (dead || slot.quick_ends >= knobs.fresh_after)
        {
            let why = if dead {
                "the harness couldn't resume it".to_owned()
            } else {
                format!("the harness ended {} times in a row", slot.quick_ends)
            };
            slot.session = None;
            slot.telling.dropped();
            slot.said_session = slot.telling.state();
            events.push(SupEvent::SessionDropped {
                agent: agent.clone(),
                session: s,
                why,
            });
        }
        if stalled {
            slot.stalls += 1;
            if slot.stalls >= knobs.stall_limit {
                slot.state = State::Stuck;
                slot.owed.clear();
                slot.reminder = None;
                events.push(SupEvent::Stuck {
                    agent: agent.clone(),
                    stalls: slot.stalls,
                });
                for e in events {
                    self.emit(e);
                }
                return;
            }
        }
        // runner.ts restarts a headless harness that died on its own even with nothing
        // owed, resuming its session; an interactive pane someone closed stays parked.
        let crashed = (why.is_none() || own_turn) && matches!(slot.launch, Launch::Headless(_));
        if slot.owed.is_empty() && !crashed {
            slot.state = State::Parked;
            events.push(SupEvent::Parked {
                agent: agent.clone(),
                session: slot.session.clone(),
            });
        } else {
            let after = if stalled && slot.quick_ends == 0 {
                Duration::ZERO
            } else {
                knobs.backoff_for(slot.quick_ends.max(1))
            };
            events.push(slot.revive(agent, after));
        }
        for e in events {
            self.emit(e);
        }
    }

    fn tick(&mut self) {
        let now = Instant::now();
        let mut stall = Vec::new();
        let mut park = Vec::new();
        let mut revive = Vec::new();
        let mut watch = Vec::new();
        for (agent, slot) in &self.slots {
            match slot.state {
                State::Live(host) if slot.stopping.is_none() => {
                    let quiet = now.saturating_duration_since(slot.last);
                    if !slot.idle() && quiet >= self.knobs.stall {
                        stall.push((agent.clone(), quiet));
                    } else if slot.idle()
                        && self.knobs.park_after.is_some_and(|after| {
                            let turned = now.saturating_duration_since(slot.turned);
                            slot.background.is_empty() && quiet >= after
                                || turned >= after.max(self.knobs.background_limit)
                        })
                    {
                        park.push(agent.clone());
                    } else {
                        watch.push((host, agent.clone()));
                    }
                }
                State::Reviving(at) if now >= at => revive.push(agent.clone()),
                _ => {}
            }
        }
        for (agent, quiet) in stall {
            self.emit(SupEvent::Stalled {
                agent: agent.clone(),
                quiet,
            });
            self.stop(&agent, Why::Stall);
        }
        for agent in park {
            self.stop(&agent, Why::Park);
        }
        for agent in revive {
            self.wake(&agent, true);
        }
        for (host, agent) in watch {
            self.on_lane(host, &agent, |h, out| h.tick(out));
        }
        #[cfg(unix)]
        {
            let gone: Vec<u64> = self
                .hosts
                .iter()
                .filter(|(_, h)| matches!(&h.io, Io::Pane(p) if !p.alive()))
                .map(|(id, _)| *id)
                .collect();
            for host in gone {
                self.exited(host, None, None);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restarts_back_off_doubling_and_capped() {
        let k = Knobs::default();
        assert_eq!(k.backoff_for(0), Duration::from_secs(5));
        assert_eq!(k.backoff_for(1), Duration::from_secs(5));
        assert_eq!(k.backoff_for(2), Duration::from_secs(10));
        assert_eq!(k.backoff_for(3), Duration::from_secs(20));
        assert_eq!(k.backoff_for(30), Duration::from_secs(300));
    }
}
