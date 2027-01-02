//! Every agent is a task inside the daemon: it owns the agent's seat, inbox, brief
//! and wakes. No process per agent; a harness process runs only while the agent has
//! work, started through [`Harness`].

use crate::rekey::{NoKeys, Rekey, Want};
use crate::relay::{Dialer, LinkEvent, RelayHub, SeatKey, Unheard};
use crate::session::relay_api::Gone;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{broadcast, mpsc, watch};

/// Messages kept in memory per agent, for `listen` catch-up.
pub const INBOX_KEEP: usize = 500;
pub const UNREAD_MESSAGES: &str = "unread messages";
pub const SAID: &str = "a person wrote to you";
pub const DOC_LINE: &str = "someone wrote to you in a shared doc";
/// A wake waits this long for more messages to arrive (WAKE_DELAY_MS).
pub const WAKE_DELAY: Duration = Duration::from_secs(2);
/// And no sooner than this after the last one (WAKE_GAP_MS).
pub const WAKE_GAP: Duration = Duration::from_secs(60);
/// A hosted seat says it's here this often (the TS daemon's beaconMs).
pub const BEACON_DEFAULT_MS: i64 = 60_000;

/// How often a hosted seat beacons: a minute, or KIWI_BEACON_MS (startDaemon's `beaconMs`,
/// which tests shorten).
pub fn beacon_ms() -> i64 {
    static MS: std::sync::OnceLock<i64> = std::sync::OnceLock::new();
    *MS.get_or_init(|| {
        std::env::var("KIWI_BEACON_MS")
            .ok()
            .and_then(|v| v.trim().parse::<i64>().ok())
            .filter(|ms| *ms > 0)
            .unwrap_or(BEACON_DEFAULT_MS)
    })
}
/// It answers a presence query no more often than this (PROBE_ANSWER_GAP_MS).
const PROBE_ANSWER_GAP_MS: i64 = 500;
const ACTIVITY_EVERY: Duration = Duration::from_secs(3);
const FIRST_LOOKS_MS: u64 = 4_000;

#[derive(Clone, Debug, Default, Serialize)]
pub struct AgentSpec {
    pub channel: String,
    pub agent: String,
    pub harness: String,
    pub dir: PathBuf,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seat: Option<SeatSpec>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub brief: Option<String>,
    #[serde(skip)]
    pub token: Option<String>,
    #[serde(skip)]
    pub path: Option<String>,
    #[serde(skip)]
    pub bin: Option<PathBuf>,
    #[serde(skip)]
    pub extra_env: Vec<(String, String)>,
    #[serde(skip)]
    pub headless: bool,
    #[serde(skip)]
    pub lead: bool,
    #[serde(skip)]
    pub initial_since: u64,
}

#[derive(Clone, Debug, Serialize)]
pub struct SeatSpec {
    pub relay: String,
    pub room: String,
}

/// What a harness is asked to do when an agent has work.
#[derive(Clone, Debug, Default, Serialize)]
pub struct WakeAsk {
    pub channel: String,
    pub agent: String,
    pub harness: String,
    pub dir: PathBuf,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    pub session: Option<String>,
    pub brief: Option<String>,
    pub unread: usize,
    pub why: String,
    #[serde(skip)]
    pub standing: Option<String>,
    /// What `why` says the agent is here for, when it is its first brief.
    #[serde(skip)]
    pub purpose: Option<kiwi_core::brief::Purpose>,
    #[serde(skip)]
    pub token: Option<String>,
    #[serde(skip)]
    pub path: Option<String>,
    #[serde(skip)]
    pub bin: Option<PathBuf>,
    #[serde(skip)]
    pub relay: Option<String>,
    #[serde(skip)]
    pub extra_env: Vec<(String, String)>,
    #[serde(skip)]
    pub headless: bool,
    #[serde(skip)]
    pub lead: bool,
}

pub type BinLookup =
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<PathBuf, String>> + Send>>;

pub type Inventory = std::pin::Pin<Box<dyn std::future::Future<Output = Vec<Value>> + Send>>;

/// Starts or resumes the harness for an agent that has work, and parks it when idle.
/// kiwi-harness implements it; the default only records the ask.
pub trait Harness: Send + Sync + 'static {
    fn wake(&self, ask: WakeAsk) -> Result<(), String>;
    fn bin_lookup(&self, _ask: &WakeAsk) -> Option<BinLookup> {
        None
    }
    fn park(&self, _channel: &str, _agent: &str) {}
    /// The agent is leaving its channel: no turn starts any more, and the one it is in may end
    /// before its harness stops.
    fn leaves(&self, _channel: &str, _agent: &str) {}
    /// It didn't leave after all, or is back.
    fn stays(&self, _channel: &str, _agent: &str) {}
    /// The folders of the agents that are leaving and still in a turn.
    fn last_turns(&self) -> Vec<PathBuf> {
        Vec::new()
    }
    fn unheard(&self, _channel: &str, _agent: &str, _why: &str) {}
    /// The agent's seat was removed (or its room closed): its harness stops and the seat's
    /// hold is given back, as `kiwi run` exits on a fatal answer.
    fn seat_gone(&self, channel: &str, agent: &str, _token: Option<&str>) {
        self.park(channel, agent);
    }
    fn is_live(&self, _channel: &str, _agent: &str) -> bool {
        false
    }
    /// The agent's harness is in a turn now.
    fn mid_turn(&self, _channel: &str, _agent: &str) -> bool {
        false
    }
    /// The harness session a hosted agent works in, once its harness said so.
    fn hosted_session(&self, _channel: &str, _agent: &str) -> Option<String> {
        None
    }
    fn ended_notify(&self) -> Option<Arc<tokio::sync::Notify>> {
        None
    }
    fn inventory(&self) -> Inventory {
        Box::pin(std::future::ready(Vec::new()))
    }
    fn joined_reach(&self, _channel: &str, _agent: &str, _working: bool) -> JoinedReach {
        JoinedReach::default()
    }
    fn take_late(&self, _channel: &str, _agent: &str) -> bool {
        false
    }
    fn joined_activity(&self, _channel: &str, _agent: &str) -> JoinedActivity {
        JoinedActivity::default()
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub enum JoinedActivity {
    #[default]
    Reported,
    Read(Option<Value>),
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct JoinedReach {
    pub via: Option<kiwi_core::wake::WakeVia>,
    pub session_runs: bool,
    pub late: bool,
}

pub fn reach_of(harness: &str, listening: bool, session_runs: bool) -> &'static str {
    match (listening, harness == "none", session_runs) {
        (true, _, _) => "listening",
        (false, false, _) | (false, true, true) => "running",
        (false, true, false) => "unreachable",
    }
}

#[derive(Default)]
pub struct NoHarness;
impl Harness for NoHarness {
    fn wake(&self, _ask: WakeAsk) -> Result<(), String> {
        Ok(())
    }
}

#[derive(Debug, Default, Clone, Serialize)]
pub struct AgentState {
    pub link: &'static str,
    pub head: u64,
    pub unread: usize,
    pub read_at: Option<i64>,
    pub mark: u64,
    pub activity: Option<Value>,
    pub unarmed: Option<Value>,
    pub untaken: Option<Value>,
    pub wake: Option<&'static str>,
    /// What this seat's beacons say of its reach: `running` when the daemon can wake a
    /// harness for it, else `unreachable`.
    pub reach: Option<&'static str>,
    #[serde(skip)]
    pub listening: bool,
    #[serde(skip)]
    pub session_runs: bool,
    /// When the seat's socket last opened (ms).
    pub opened_at: Option<i64>,
    pub wakes: u64,
    pub last_wake: Option<Value>,
    pub last_close: Option<String>,
}

pub enum Ctl {
    Brief(kiwi_core::brief::Briefing),
    Said,
    /// Someone wrote to the agent in a shared doc (a doc wake was queued).
    DocWake,
    Older,
    /// Someone read the inbox.
    Read,
    /// Ask everyone listening in the room to say they're here.
    Probe,
    Stop,
    /// Another agent took this one's place: stop, but leave the seat's link and the harness
    /// to the successor.
    Replaced,
    /// A listener of this seat started (true) or the last one ended (false): reach.ts reachOf
    /// says "listening" while one runs.
    Listening(bool),
    Announce,
}

pub type Members = BTreeMap<String, (Arc<Value>, i64)>;

pub(crate) fn no_seat(agent: &str, channel: &str) -> String {
    format!(
        "{agent} has no seat in {channel} any more: it was removed or the channel was closed, so nothing more comes here"
    )
}

pub(crate) async fn is_over(gone: &mut watch::Receiver<bool>) -> bool {
    gone.wait_for(|gone| *gone).await.is_ok()
}

/// What the socket server and the clock hold for one agent.
#[derive(Clone)]
pub struct AgentHandle {
    pub spec: Arc<AgentSpec>,
    pub state: Arc<Mutex<AgentState>>,
    inbox: Arc<Mutex<VecDeque<Arc<Value>>>>,
    pub feed: broadcast::Sender<Arc<Value>>,
    /// The seat's doc frames (`doc`, `doc.ready`, a doc's `err`), and `{"t":"open"}` each
    /// time its socket opens, for the doc follower.
    pub docs: broadcast::Sender<Value>,
    /// The members heard here, by key: their last signed beacon and when it came (ms).
    pub heard: Arc<Mutex<Members>>,
    pub older: broadcast::Sender<()>,
    /// Ticks each time a member is heard.
    pub presence: broadcast::Sender<()>,
    pub(crate) gone: watch::Sender<bool>,
    /// Turns true when the agent's task ends.
    pub done: watch::Receiver<bool>,
    ctl: mpsc::UnboundedSender<Ctl>,
    since: Arc<AtomicU64>,
    /// The seat's stream: its head, for a command that asks whether its log is current.
    pub wire: Arc<crate::live::Wire>,
    hub: RelayHub,
}

impl AgentHandle {
    pub(crate) fn sits_in(&self, room: &str) -> bool {
        self.spec.seat.as_ref().is_some_and(|s| s.room == room)
    }

    pub fn tell(&self, c: Ctl) -> bool {
        self.ctl.send(c).is_ok()
    }

    pub fn older_ready(&self) {
        let _ = self.older.send(());
        self.tell(Ctl::Older);
    }

    /// Messages after `cursor`, oldest first.
    pub fn after(&self, cursor: u64) -> Vec<Arc<Value>> {
        self.inbox
            .lock()
            .unwrap()
            .iter()
            .filter(|m| seq_of(m) > cursor)
            .cloned()
            .collect()
    }

    pub fn head(&self) -> u64 {
        self.since.load(Ordering::Relaxed)
    }

    /// The daemon's `peek` (server.ts onPeek): the room's head as this seat's open stream
    /// has it, once a ping on it came back. None when the seat has no open stream.
    pub async fn peek(&self) -> Option<crate::live::Probe> {
        let seat = self.spec.seat.as_ref()?;
        if self.state.lock().unwrap().link != "open" {
            return None;
        }
        let key = SeatKey {
            relay: seat.relay.clone(),
            room: seat.room.clone(),
            agent: self.spec.agent.clone(),
        };
        self.wire
            .probe(
                |f| self.hub.send(&key, f.to_string()),
                crate::live::PROBE_WAIT,
            )
            .await
    }

    pub fn view(&self) -> Value {
        let s = self.state.lock().unwrap().clone();
        json!({ "channel": self.spec.channel, "agent": self.spec.agent, "harness": self.spec.harness,
                "dir": self.spec.dir, "worktree": self.spec.worktree, "session": self.spec.session,
                "seat": self.spec.seat, "state": s })
    }
}

fn seq_of(m: &Value) -> u64 {
    m.get("seq").and_then(Value::as_u64).unwrap_or(0)
}

/// Start an agent's task.
pub fn start(
    spec: AgentSpec,
    hub: &RelayHub,
    dialer: Arc<dyn Dialer>,
    harness: Arc<dyn Harness>,
) -> AgentHandle {
    let (ev_tx, ev_rx) = mpsc::channel(crate::relay::LINK_EVENTS);
    let host = hub.clone();
    let link = dialer.clone();
    begin(spec, hub, dialer, harness, ev_rx, move |seat, since| {
        Some(host.host(seat.clone(), link, ev_tx, since))
    })
}

fn begin(
    spec: AgentSpec,
    hub: &RelayHub,
    dialer: Arc<dyn Dialer>,
    harness: Arc<dyn Harness>,
    ev_rx: mpsc::Receiver<LinkEvent>,
    link: impl FnOnce(&SeatKey, Arc<AtomicU64>) -> Option<crate::relay::Outbox>,
) -> AgentHandle {
    let (ctl_tx, ctl_rx) = mpsc::unbounded_channel();
    let (feed, _) = broadcast::channel(256);
    let (docs, _) = broadcast::channel(1024);
    let (presence, _) = broadcast::channel(64);
    let (older, _) = broadcast::channel(4);
    let (done_tx, done) = watch::channel(false);
    let since = Arc::new(AtomicU64::new(spec.initial_since));
    let reach = reach_of(&spec.harness, false, false);
    let h = AgentHandle {
        spec: Arc::new(spec),
        state: Arc::new(Mutex::new(AgentState {
            link: "none",
            reach: Some(reach),
            ..Default::default()
        })),
        inbox: Arc::new(Mutex::new(VecDeque::new())),
        feed,
        docs,
        heard: Default::default(),
        older,
        presence,
        gone: watch::channel(false).0,
        done,
        ctl: ctl_tx,
        wire: Arc::new(crate::live::Wire::new(
            i64::try_from(since.load(Ordering::Relaxed)).unwrap_or(0),
        )),
        hub: hub.clone(),
        since: since.clone(),
    };
    let seat = h.spec.seat.as_ref().map(|s| SeatKey {
        relay: s.relay.clone(),
        room: s.room.clone(),
        agent: h.spec.agent.clone(),
    });
    let out = seat.as_ref().and_then(|seat| {
        h.state.lock().unwrap().link = "opening";
        link(seat, since)
    });
    tokio::spawn(run(
        h.clone(),
        seat,
        out,
        hub.clone(),
        dialer,
        harness,
        ev_rx,
        ctl_rx,
        done_tx,
    ));
    h
}

/// A frame the doc follower reads.
fn doc_frame(f: &Value) -> bool {
    match f.get("t").and_then(Value::as_str) {
        Some("doc" | "doc.ready") => true,
        Some("err") => f.get("id").is_none() && f.get("th").is_some(),
        _ => false,
    }
}

#[allow(clippy::too_many_arguments)]
async fn run(
    h: AgentHandle,
    seat: Option<SeatKey>,
    mut out: Option<crate::relay::Outbox>,
    hub: RelayHub,
    dialer: Arc<dyn Dialer>,
    harness: Arc<dyn Harness>,
    mut events: mpsc::Receiver<LinkEvent>,
    mut ctl: mpsc::UnboundedReceiver<Ctl>,
    done: watch::Sender<bool>,
) {
    let mut replaced = false;
    // The last close the link reported: a final one (seat removed, room closed) before the
    // link ends means the seat is gone; the link ending on a stop doesn't.
    let mut last_close: Option<u16> = None;
    let mut pending = Pending::default();
    let mut last_wake: Option<tokio::time::Instant> = None;
    let mut beacons = kiwi_core::presence::Beacons::default();
    let mut last_beacon = 0i64;
    let mut last_probe = 0i64;
    let mut beacon = tokio::time::interval(Duration::from_millis(beacon_ms() as u64));
    beacon.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut look = tokio::time::interval(ACTIVITY_EVERY);
    look.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut looking: Option<tokio::task::JoinHandle<JoinedActivity>> = None;
    // No seat, or the link gave up for good: stop reading link events.
    let mut linked = seat.is_some();
    if !linked {
        h.state.lock().unwrap().link = "none";
    }
    let mut found_bin: Option<PathBuf> = h.spec.bin.clone();
    let mut rekey = Rekey::new();
    let mut look_back = h.spec.headless && h.spec.initial_since == 0;
    loop {
        if linked
            && rekey.must_reopen()
            && let (Some(seat), Some(old)) = (&seat, &out)
            && let Some((new, link)) = hub.reopen(seat, old, dialer.clone(), h.since.clone())
        {
            rekey.opened(h.head());
            h.wire.closed();
            h.state.lock().unwrap().link = "opening";
            out = Some(new);
            events = link;
        }
        let at = pending.next();
        let sleep = async {
            match at {
                Some(t) => tokio::time::sleep_until(t).await,
                None => std::future::pending().await,
            }
        };
        let looked = async {
            match pending.finding.as_mut() {
                Some((_, lookup)) => lookup.await,
                None => std::future::pending().await,
            }
        };
        let look_now = linked && h.spec.harness == "none" && looking.is_none();
        let seen = async {
            match looking.as_mut() {
                Some(read) => read.await,
                None => std::future::pending().await,
            }
        };
        let rekeyed = async {
            match &seat {
                Some(seat) => rekey.answer(&*dialer, seat).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            e = events.recv(), if linked => match e {
                Some(LinkEvent::Open) => {
                    h.wire.opened();
                    rekey.opened(h.head());
                    {
                        let mut s = h.state.lock().unwrap();
                        s.link = "open";
                        s.opened_at = Some(crate::store::now_ms());
                    }
                    let _ = h.docs.send(json!({ "t": "open" }));
                    joined_wake(&h, &harness, &mut pending).await;
                    if let Some(seat) = &seat {
                        dialer.requested(seat);
                        announce(&h, seat, &hub, &*dialer, &mut last_beacon);
                    }
                    if std::mem::take(&mut look_back) {
                        pending.messages(message_wake(&h.spec, last_wake) + spread(&h.spec.agent));
                    }
                }
                Some(LinkEvent::Closed { code, reason }) => {
                    if !last_close.is_some_and(crate::relay::final_close) {
                        last_close = Some(code);
                    }
                    h.wire.closed();
                    let mut s = h.state.lock().unwrap();
                    s.link = "retrying";
                    s.last_close = Some(format!("{code} {reason}").trim().to_string());
                }
                Some(LinkEvent::Frame(f)) => {
                    h.wire.frame(&f);
                    if doc_frame(&f) {
                        let _ = h.docs.send(f);
                        continue;
                    }
                    // live.ts onRequest: the relay says a join request was made here, so this
                    // computer's admitter looks at the room now (seat.ts: watch with no grace).
                    if f.get("t").and_then(Value::as_str) == Some("request") {
                        if let Some(seat) = &seat {
                            dialer.requested(seat);
                        }
                    }
                    if f.get("t").and_then(Value::as_str) == Some("epoch") {
                        rekey.rotated(f.get("epoch").and_then(Value::as_u64));
                        continue;
                    }
                    if f.get("t").and_then(Value::as_str) == Some("ready") {
                        if f.get("more") == Some(&json!(true)) {
                            rekey.more_behind(h.head());
                        }
                        continue;
                    }
                    if f.get("t").and_then(Value::as_str) == Some("eph") {
                        let Some(seat) = &seat else { continue };
                        let now = crate::store::now_ms();
                        let Some(p) = dialer.hear_eph(seat, &f) else { continue };
                        let ok = p.get("sigOk") == Some(&json!(true));
                        if !beacons.fresh(&p, ok, now) { continue }
                        let str_of = |k: &str| p.get(k).and_then(Value::as_str);
                        let query = p.get("query").is_some_and(|q| q != &json!(false) && !q.is_null());
                        if ok && !query && str_of("client") != Some("probe") && str_of("from") != Some(&h.spec.agent)
                            && let Some(pk) = str_of("pk")
                        {
                            h.heard.lock().unwrap().insert(pk.to_string(), (p.clone(), now));
                            let _ = h.presence.send(());
                        }
                        if query && now - last_probe >= PROBE_ANSWER_GAP_MS {
                            last_probe = now;
                            announce(&h, seat, &hub, &*dialer, &mut last_beacon);
                        }
                        continue;
                    }
                    if f.get("t").and_then(Value::as_str) != Some("msg") { continue }
                    let Some(seat) = &seat else { continue };
                    let lacks = dialer.lacks_key(seat, &f);
                    let Some(f) = rekey.ready(f, lacks) else { continue };
                    match hear(&h, seat, &*dialer, &f) {
                        Heard::Wakes => pending.messages(message_wake(&h.spec, last_wake)),
                        Heard::Quietly => {}
                        Heard::NotNow => rekey.not_now(f),
                    }
                }
                None => {
                    // The link gave up (seat removed or room closed): keep the agent, offline.
                    h.wire.closed();
                    h.state.lock().unwrap().link = "gone";
                    h.gone.send_replace(true);
                    linked = false;
                    rekey = Rekey::new();
                    if last_close.is_some_and(crate::relay::final_close) {
                        pending.cancel();
                        harness.seat_gone(&h.spec.channel, &h.spec.agent, h.spec.token.as_deref());
                    }
                }
            },
            (want, got) = rekeyed, if linked => {
                let Some(seat) = &seat else { continue };
                match got {
                    Ok(changed) => {
                        rekey.fetched();
                        while let Some(f) = rekey.next_held(|f| dialer.lacks_key(seat, f)) {
                            match hear(&h, seat, &*dialer, &f) {
                                Heard::Wakes => pending.messages(message_wake(&h.spec, last_wake)),
                                Heard::Quietly => {}
                                Heard::NotNow => {
                                    rekey.not_now(f);
                                    break;
                                }
                            }
                            tokio::task::yield_now().await;
                        }
                        let open = h.state.lock().is_ok_and(|s| s.link == "open");
                        if open && (changed || want != Want::Newest) {
                            announce(&h, seat, &hub, &*dialer, &mut last_beacon);
                        }
                    }
                    Err(NoKeys::Gone(gone)) => {
                        let code = match gone {
                            Gone::Removed(_) => crate::relay::CLOSE_REMOVED,
                            Gone::Closed => crate::relay::CLOSE_CLOSED,
                        };
                        last_close = Some(code);
                        h.state.lock().unwrap().last_close = Some(format!("{code} {}", gone.message()));
                        rekey = Rekey::new();
                        if let Some(out) = &out {
                            hub.drop_seat_of(seat, out);
                        }
                    }
                    Err(NoKeys::Failed(why)) => {
                        if rekey.failed(want) {
                            crate::log(format!(
                                "{} in {}: couldn't refresh the channel keys, trying again: {why}",
                                h.spec.agent, h.spec.channel
                            ));
                        }
                    }
                }
            },
            c = ctl.recv() => match c {
                Some(Ctl::Brief(brief)) => pending.now.push(Due::brief(brief)),
                Some(Ctl::Said) => pending.now.push(Due::only(SAID)),
                Some(Ctl::DocWake) => {
                    let due = tokio::time::Instant::now() + WAKE_DELAY;
                    let gap = last_wake.map(|t| t + WAKE_GAP).unwrap_or(due);
                    pending.doc.get_or_insert(due.max(gap));
                }
                Some(Ctl::Older) => {
                    pending.messages(message_wake(&h.spec, last_wake));
                }
                Some(Ctl::Read) => {
                    let mut s = h.state.lock().unwrap();
                    s.unread = 0;
                    s.read_at = Some(crate::store::now_ms());
                    pending.read();
                }
                Some(Ctl::Probe) => {
                    if let Some(seat) = &seat {
                        let mut f = serde_json::Map::new();
                        f.insert("client".into(), json!("probe"));
                        f.insert("query".into(), json!(true));
                        f.insert("ts".into(), json!(next_ts(&mut last_beacon)));
                        if let Some(frame) = dialer.seal_eph(seat, &f) {
                            hub.send(seat, frame);
                        }
                    }
                }
                Some(Ctl::Listening(on)) => {
                    let flipped = h.state.lock().ok().and_then(|mut s| {
                        let same = s.listening == on;
                        s.listening = on;
                        (!same).then_some(s.reach)
                    });
                    let Some(was) = flipped else { continue };
                    look.reset_immediately();
                    let wake = h.state.lock().ok().and_then(|s| s.wake);
                    joined_wake(&h, &harness, &mut pending).await;
                    let changed = h.state.lock().is_ok_and(|mut s| {
                        let reach = reach_of(&h.spec.harness, s.listening, s.session_runs);
                        s.reach = Some(reach);
                        (was != Some(reach) || wake != s.wake) && s.link == "open"
                    });
                    if changed && let Some(seat) = &seat {
                        announce(&h, seat, &hub, &*dialer, &mut last_beacon);
                    }
                }
                Some(Ctl::Announce) => {
                    joined_wake(&h, &harness, &mut pending).await;
                    let open = h.state.lock().is_ok_and(|s| s.link == "open");
                    if open && let Some(seat) = &seat {
                        announce(&h, seat, &hub, &*dialer, &mut last_beacon);
                    }
                }
                Some(Ctl::Stop) | None => break,
                Some(Ctl::Replaced) => {
                    replaced = true;
                    break;
                }
            },
            _ = look.tick(), if look_now => {
                let (harness, spec) = (harness.clone(), h.spec.clone());
                looking = Some(tokio::spawn(one_look(&crate::codex_queue::LOOKS, move || {
                    harness.joined_activity(&spec.channel, &spec.agent)
                })));
            }
            read = seen => {
                looking = None;
                let Ok(JoinedActivity::Read(now)) = read else { continue };
                let changed = h.state.lock().is_ok_and(|mut s| {
                    let changed = s.activity != now;
                    s.activity = now;
                    changed
                });
                if !changed { continue }
                joined_wake(&h, &harness, &mut pending).await;
                let open = h.state.lock().is_ok_and(|s| s.link == "open");
                if open && let Some(seat) = &seat {
                    announce(&h, seat, &hub, &*dialer, &mut last_beacon);
                }
            }
            _ = beacon.tick(), if linked => {
                joined_wake(&h, &harness, &mut pending).await;
                if let Some(seat) = &seat && h.state.lock().unwrap().link == "open" {
                    announce(&h, seat, &hub, &*dialer, &mut last_beacon);
                }
            },
            _ = sleep => {
                last_wake = Some(tokio::time::Instant::now());
                for Due { why, standing, purpose } in pending.due(h.spec.headless) {
                    let unread = h.state.lock().unwrap().unread;
                    let ask = WakeAsk {
                        channel: h.spec.channel.clone(),
                        agent: h.spec.agent.clone(),
                        harness: h.spec.harness.clone(),
                        dir: h.spec.dir.clone(),
                        model: h.spec.model.clone(),
                        effort: h.spec.effort.clone(),
                        session: h.spec.session.clone(),
                        brief: h.spec.brief.clone(),
                        unread,
                        why,
                        standing,
                        purpose,
                        token: h.spec.token.clone(),
                        path: h.spec.path.clone(),
                        bin: found_bin.clone(),
                        relay: h.spec.seat.as_ref().map(|seat| seat.relay.clone()),
                        extra_env: h.spec.extra_env.clone(),
                        headless: h.spec.headless,
                        lead: h.spec.lead,
                    };
                    if let Some((waiting, _)) = pending.finding.as_mut() {
                        waiting.retain(|w| w.why != ask.why);
                        waiting.push(ask);
                    } else if let Some(lookup) = harness.bin_lookup(&ask) {
                        pending.finding = Some((vec![ask], lookup));
                    } else {
                        let ok = harness.wake(ask.clone());
                        record_wake(&h, &harness, &ask, ok);
                    }
                }
            }
            found = looked => {
                for mut ask in pending.finding.take().map(|(asks, _)| asks).unwrap_or_default() {
                    let ok = found.clone().and_then(|bin| {
                        found_bin = Some(bin.clone());
                        ask.bin = Some(bin);
                        harness.wake(ask.clone())
                    });
                    record_wake(&h, &harness, &ask, ok);
                }
            }
        }
    }
    if let (Some(seat), Some(out)) = (&seat, &out) {
        hub.drop_seat_of(seat, out);
    }
    if !replaced {
        harness.park(&h.spec.channel, &h.spec.agent);
    }
    let _ = done.send(true);
}

#[derive(Default)]
struct Pending {
    now: Vec<Due>,
    messages: Option<tokio::time::Instant>,
    doc: Option<tokio::time::Instant>,
    finding: Option<(Vec<WakeAsk>, BinLookup)>,
}

struct Due {
    why: String,
    standing: Option<String>,
    purpose: Option<kiwi_core::brief::Purpose>,
}

impl Due {
    fn only(why: &str) -> Due {
        Due {
            why: why.to_owned(),
            standing: None,
            purpose: None,
        }
    }

    fn brief(brief: kiwi_core::brief::Briefing) -> Due {
        Due {
            why: brief.text,
            standing: Some(brief.standing),
            purpose: brief.purpose,
        }
    }
}

impl Pending {
    fn next(&self) -> Option<tokio::time::Instant> {
        if !self.now.is_empty() {
            return Some(tokio::time::Instant::now());
        }
        self.messages.into_iter().chain(self.doc).min()
    }

    fn messages(&mut self, at: tokio::time::Instant) {
        self.messages = Some(self.messages.map_or(at, |t| t.min(at)));
    }

    fn due(&mut self, apart: bool) -> Vec<Due> {
        let now = tokio::time::Instant::now();
        if !apart && self.messages.is_some() && self.doc.is_some() {
            self.messages = self.messages.min(self.doc.take());
        }
        let mut all = std::mem::take(&mut self.now);
        for (at, why) in [
            (&mut self.messages, UNREAD_MESSAGES),
            (&mut self.doc, DOC_LINE),
        ] {
            if at.take_if(|t| *t <= now).is_some() {
                all.push(Due::only(why));
            }
        }
        all
    }

    fn read(&mut self) {
        self.messages = None;
        self.doc = None;
        if let Some((asks, _)) = self.finding.as_mut() {
            asks.retain(|a| a.why != UNREAD_MESSAGES && a.why != DOC_LINE);
            if asks.is_empty() {
                self.finding = None;
            }
        }
    }

    fn cancel(&mut self) {
        *self = Pending::default();
    }
}

fn spread(agent: &str) -> Duration {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut h = DefaultHasher::new();
    agent.hash(&mut h);
    Duration::from_millis(h.finish() % FIRST_LOOKS_MS)
}

fn record_wake(h: &AgentHandle, harness: &Arc<dyn Harness>, ask: &WakeAsk, ok: Result<(), String>) {
    if let Err(why) = &ok
        && ask.why == SAID
    {
        harness.unheard(&ask.channel, &ask.agent, why);
    }
    let mut s = h.state.lock().unwrap();
    s.wakes += 1;
    s.last_wake = Some(
        json!({ "at": crate::store::now_ms(), "why": ask.why, "unread": ask.unread, "ok": ok.is_ok(),
                               "error": ok.err() }),
    );
}

async fn one_look(
    looks: &tokio::sync::Semaphore,
    look: impl FnOnce() -> JoinedActivity + Send + 'static,
) -> JoinedActivity {
    let turn = looks.acquire().await;
    let mut look = tokio::task::spawn_blocking(look);
    let seen = tokio::time::timeout(crate::codex_queue::OFF_THREAD_WAIT, &mut look).await;
    drop(turn);
    match seen {
        Ok(seen) => seen,
        Err(_) => look.await,
    }
    .unwrap_or_default()
}

async fn joined_wake(h: &AgentHandle, harness: &Arc<dyn Harness>, pending: &mut Pending) {
    if h.spec.harness != "none" {
        return;
    }
    let (looking, spec) = (harness.clone(), h.spec.clone());
    let working = h.state.lock().is_ok_and(|s| {
        let state = s.activity.as_ref().and_then(|a| a.get("state"));
        state == Some(&json!("working"))
    });
    let look = move || looking.joined_reach(&spec.channel, &spec.agent, working);
    let Some(r) = crate::codex_queue::in_turn(look).await else {
        return;
    };
    if r.late && harness.take_late(&h.spec.channel, &h.spec.agent) {
        pending.messages(tokio::time::Instant::now() + WAKE_DELAY);
    }
    if let Ok(mut s) = h.state.lock() {
        let via = r.via.map(kiwi_core::wake::WakeVia::as_str);
        if s.wake != via {
            s.wake = via;
            let _ = h.docs.send(json!({ "t": "wanted" }));
        }
        s.session_runs = r.session_runs;
        s.reach = Some(reach_of(&h.spec.harness, s.listening, r.session_runs));
    }
}

/// A beacon's time: now, but always after the last one this seat sent.
fn next_ts(last: &mut i64) -> i64 {
    *last = crate::store::now_ms().max(*last + 1);
    *last
}

/// The TS daemon's fieldsOf: what this seat's beacon says.
fn fields_of(h: &AgentHandle, ts: i64) -> serde_json::Map<String, Value> {
    let s = h.state.lock().unwrap();
    let mut f = serde_json::Map::new();
    f.insert("client".into(), json!("daemon"));
    f.insert("ts".into(), json!(ts));
    if let Some(a) = kiwi_core::presence::clean_activity(s.activity.as_ref()) {
        f.insert("activity".into(), a);
    }
    if let Some(r) = s.reach {
        f.insert("reach".into(), json!(r));
    }
    if let Some(at) = s.read_at {
        f.insert("readAt".into(), json!(at));
    }
    if let Some(via) = s.wake {
        f.insert("wake".into(), json!(via));
    }
    if let Some(u) = kiwi_core::presence::read_unarmed(s.unarmed.as_ref()) {
        f.insert("unarmed".into(), u);
    }
    if let Some(u) = kiwi_core::presence::read_unarmed(s.untaken.as_ref()) {
        f.insert("untaken".into(), u);
    }
    f
}

/// Say this seat is here, on its socket.
fn announce(h: &AgentHandle, seat: &SeatKey, hub: &RelayHub, dialer: &dyn Dialer, last: &mut i64) {
    let f = fields_of(h, next_ts(last));
    if let Some(frame) = dialer.seal_eph(seat, &f) {
        hub.send(seat, frame);
    }
}

fn message_wake(spec: &AgentSpec, last_wake: Option<tokio::time::Instant>) -> tokio::time::Instant {
    let now = tokio::time::Instant::now();
    if spec.headless {
        return now + Duration::from_millis(500);
    }
    let due = now + WAKE_DELAY;
    due.max(last_wake.map_or(due, |t| t + WAKE_GAP))
}

enum Heard {
    Wakes,
    Quietly,
    NotNow,
}

fn hear(h: &AgentHandle, seat: &SeatKey, dialer: &dyn Dialer, f: &Value) -> Heard {
    let seq = seq_of(f);
    if seq != 0 && seq <= h.since.load(Ordering::Relaxed) {
        return Heard::Quietly;
    }
    let m = match dialer.hear_msg(seat, f) {
        Ok(m) => m,
        Err(Unheard::NotNow) => return Heard::NotNow,
        Err(Unheard::Never) => {
            let epoch = f.get("e").and_then(Value::as_u64).unwrap_or(0);
            crate::log(format!(
                "{} in {}: couldn't open message {seq} (key epoch {epoch}), skipped it",
                h.spec.agent, h.spec.channel
            ));
            h.since.fetch_max(seq, Ordering::Relaxed);
            return Heard::Quietly;
        }
    };
    let wake = should_wake(&h.spec, &m);
    match take(h, m) && wake {
        true => Heard::Wakes,
        false => Heard::Quietly,
    }
}

fn should_wake(spec: &AgentSpec, m: &Value) -> bool {
    if !spec.headless {
        return true;
    }
    if m.get("from").and_then(Value::as_str) == Some(spec.agent.as_str()) {
        return false;
    }
    if m.get("kind").and_then(Value::as_str) == Some("event") {
        let op = m
            .get("ev")
            .and_then(|e| e.get("op"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if matches!(op, "hello" | "card" | "turn" | "member") {
            return false;
        }
    }
    true
}

/// Keep a message in the inbox and push it to listeners. False for one already seen.
fn take(h: &AgentHandle, m: Arc<Value>) -> bool {
    let seq = seq_of(&m);
    if seq != 0 && seq <= h.since.load(Ordering::Relaxed) {
        return false;
    }
    if seq > 0 {
        h.since.store(seq, Ordering::Relaxed);
    }
    {
        let mut inbox = h.inbox.lock().unwrap();
        inbox.push_back(m.clone());
        while inbox.len() > INBOX_KEEP {
            inbox.pop_front();
        }
    }
    {
        let mut s = h.state.lock().unwrap();
        s.head = s.head.max(seq);
        s.unread += 1;
    }
    let _ = h.feed.send(m);
    true
}

#[cfg(test)]
pub(crate) fn push_for_test(h: &AgentHandle, m: Value) -> bool {
    take(h, Arc::new(m))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Rec(Mutex<Vec<WakeAsk>>);
    impl Harness for Rec {
        fn wake(&self, ask: WakeAsk) -> Result<(), String> {
            self.0.lock().unwrap().push(ask);
            Ok(())
        }
    }
    struct Nil;
    impl Dialer for Nil {
        fn dial(&self, _: &SeatKey, _: u64) -> Result<crate::relay::Dial, String> {
            Err("offline".into())
        }
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn older_messages_that_arrived_wake_like_a_new_one() {
        let rec = Arc::new(Rec(Mutex::new(vec![])));
        let spec = AgentSpec {
            channel: "main".into(),
            agent: "wren".into(),
            harness: "none".into(),
            dir: "/w".into(),
            ..Default::default()
        };
        let h = start(spec, &RelayHub::default(), Arc::new(Nil), rec.clone());
        let mut listener = h.older.subscribe();
        h.older_ready();
        listener.recv().await.unwrap();
        tokio::time::sleep(WAKE_DELAY + Duration::from_millis(100)).await;
        let woken = rec.0.lock().unwrap().clone();
        assert_eq!(woken.len(), 1);
        assert_eq!(woken[0].why, UNREAD_MESSAGES);
        h.tell(Ctl::Stop);
    }

    struct LateWay(Rec, std::sync::atomic::AtomicBool);
    impl Harness for LateWay {
        fn wake(&self, ask: WakeAsk) -> Result<(), String> {
            self.0.wake(ask)
        }
        fn joined_reach(&self, _channel: &str, _agent: &str, _working: bool) -> JoinedReach {
            JoinedReach {
                late: self.1.load(Ordering::Relaxed),
                ..Default::default()
            }
        }
        fn take_late(&self, _channel: &str, _agent: &str) -> bool {
            self.1.swap(false, Ordering::Relaxed)
        }
    }

    struct SlowOnce {
        way: LateWay,
        looks: std::sync::atomic::AtomicUsize,
        freed: std::sync::atomic::AtomicBool,
    }
    impl Harness for SlowOnce {
        fn wake(&self, ask: WakeAsk) -> Result<(), String> {
            self.way.wake(ask)
        }
        fn joined_reach(&self, channel: &str, agent: &str, working: bool) -> JoinedReach {
            if self.looks.fetch_add(1, Ordering::SeqCst) == 0 {
                let until = std::time::Instant::now() + Duration::from_secs(30);
                while !self.freed.load(Ordering::SeqCst) && std::time::Instant::now() < until {
                    std::thread::sleep(Duration::from_millis(5));
                }
            }
            self.way.joined_reach(channel, agent, working)
        }
        fn take_late(&self, channel: &str, agent: &str) -> bool {
            self.way.take_late(channel, agent)
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_look_that_ends_too_late_leaves_the_wake_for_the_next_one() {
        let slow = Arc::new(SlowOnce {
            way: LateWay(Rec(Mutex::new(vec![])), true.into()),
            looks: 0.into(),
            freed: false.into(),
        });
        let h = start(
            seat_of("none"),
            &RelayHub::default(),
            Arc::new(Nil),
            slow.clone(),
        );
        let looks = || slow.looks.load(Ordering::SeqCst);
        let wakes = || slow.way.0.0.lock().unwrap().len();
        h.tell(Ctl::Announce);
        h.tell(Ctl::Read);
        while looks() == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        tokio::time::pause();
        tokio::time::advance(crate::codex_queue::OFF_THREAD_WAIT + Duration::from_secs(1)).await;
        tokio::time::resume();
        while h.state.lock().unwrap().read_at.is_none() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(!slow.freed.swap(true, Ordering::SeqCst));
        tokio::time::sleep(WAKE_DELAY + Duration::from_millis(100)).await;
        assert_eq!((looks(), wakes()), (1, 0));
        assert!(slow.way.1.load(Ordering::Relaxed));

        h.tell(Ctl::Announce);
        tokio::time::sleep(WAKE_DELAY + Duration::from_millis(200)).await;
        assert_eq!((looks(), wakes()), (2, 1));
        h.tell(Ctl::Announce);
        tokio::time::sleep(WAKE_DELAY + Duration::from_millis(200)).await;
        assert_eq!((looks(), wakes()), (3, 1));
        h.tell(Ctl::Stop);
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_way_that_came_late_and_a_new_message_share_one_wake() {
        let late = Arc::new(LateWay(Rec(Mutex::new(vec![])), false.into()));
        let h = start(
            seat_of("none"),
            &RelayHub::default(),
            Arc::new(Nil),
            late.clone(),
        );
        let wakes = || late.0.0.lock().unwrap().len();
        h.older_ready();
        tokio::time::sleep(WAKE_DELAY + Duration::from_millis(100)).await;
        assert_eq!(wakes(), 1);

        h.older_ready();
        late.1.store(true, Ordering::Relaxed);
        h.tell(Ctl::Listening(false));
        h.tell(Ctl::Listening(true));
        tokio::time::sleep(WAKE_DELAY + Duration::from_millis(100)).await;
        assert_eq!(wakes(), 2);
        tokio::time::sleep(WAKE_GAP * 3).await;
        assert_eq!(wakes(), 2);

        late.1.store(true, Ordering::Relaxed);
        h.tell(Ctl::Listening(false));
        tokio::time::sleep(WAKE_DELAY + Duration::from_millis(100)).await;
        assert_eq!(wakes(), 3);
        tokio::time::sleep(WAKE_GAP * 3).await;
        assert_eq!(wakes(), 3);
        h.tell(Ctl::Stop);
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_brief_wakes_and_inbox_dedupes() {
        let rec = Arc::new(Rec(Mutex::new(vec![])));
        let spec = AgentSpec {
            channel: "main".into(),
            agent: "wren".into(),
            harness: "claude".into(),
            dir: "/w".into(),
            seat: None,
            session: Some("s1".into()),
            worktree: None,
            brief: Some("you review".into()),
            ..Default::default()
        };
        let h = start(spec, &RelayHub::default(), Arc::new(Nil), rec.clone());
        assert!(push_for_test(&h, json!({"seq": 1, "text": "a"})));
        assert!(!push_for_test(&h, json!({"seq": 1, "text": "a"})));
        assert!(push_for_test(&h, json!({"seq": 2, "text": "b"})));
        assert_eq!(h.after(1).len(), 1);
        h.tell(Ctl::Brief("standup".to_owned().into()));
        tokio::time::sleep(Duration::from_millis(10)).await;
        let w = rec.0.lock().unwrap().clone();
        assert_eq!(w.len(), 1);
        assert_eq!(w[0].why, "standup");
        assert_eq!(w[0].unread, 2);
        assert_eq!(w[0].brief.as_deref(), Some("you review"));
        h.tell(Ctl::Read);
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert_eq!(h.state.lock().unwrap().unread, 0);
    }

    struct Joined(Mutex<JoinedReach>);
    impl Joined {
        fn new(via: Option<kiwi_core::wake::WakeVia>, session_runs: bool) -> Arc<Joined> {
            Arc::new(Joined(Mutex::new(JoinedReach {
                via,
                session_runs,
                late: false,
            })))
        }
        fn set(&self, session_runs: bool) {
            self.0.lock().unwrap().session_runs = session_runs;
        }
    }
    impl Harness for Joined {
        fn wake(&self, _ask: WakeAsk) -> Result<(), String> {
            Ok(())
        }
        fn joined_reach(&self, _channel: &str, _agent: &str, _working: bool) -> JoinedReach {
            *self.0.lock().unwrap()
        }
    }

    #[derive(Default)]
    struct Busy {
        now: std::sync::atomic::AtomicUsize,
        most: std::sync::atomic::AtomicUsize,
        reached: Mutex<std::collections::HashSet<String>>,
        looked: Mutex<std::collections::HashSet<String>>,
    }

    impl Busy {
        fn look(&self, agent: &str, seen: &Mutex<std::collections::HashSet<String>>) {
            let now = self.now.fetch_add(1, Ordering::SeqCst) + 1;
            self.most.fetch_max(now, Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(5));
            self.now.fetch_sub(1, Ordering::SeqCst);
            seen.lock().unwrap().insert(agent.to_owned());
        }
    }

    impl Harness for Busy {
        fn wake(&self, _ask: WakeAsk) -> Result<(), String> {
            Ok(())
        }
        fn joined_reach(&self, _channel: &str, agent: &str, _working: bool) -> JoinedReach {
            self.look(agent, &self.reached);
            JoinedReach::default()
        }
        fn joined_activity(&self, _channel: &str, agent: &str) -> JoinedActivity {
            self.look(agent, &self.looked);
            JoinedActivity::default()
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn many_seats_take_turns_to_look_and_every_one_gets_its_turn() {
        let busy = Arc::new(Busy::default());
        let seats: Vec<AgentHandle> = (0..60)
            .map(|n| {
                let mut spec = seat_of("none");
                spec.agent = format!("a{n}");
                spec.seat = Some(SeatSpec {
                    relay: "http://127.0.0.1:9".into(),
                    room: "r".into(),
                });
                start(
                    spec,
                    &RelayHub::new(false),
                    Arc::new(Said(Mutex::new(vec![]))),
                    busy.clone(),
                )
            })
            .collect();
        for h in &seats {
            assert!(h.tell(Ctl::Announce));
        }
        tokio::time::timeout(Duration::from_secs(20), async {
            while busy.looked.lock().unwrap().len() < 60 || busy.reached.lock().unwrap().len() < 60
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("a seat never got its turn");
        let most = busy.most.load(Ordering::SeqCst);
        assert!(
            most <= crate::codex_queue::LOOKS_AT_ONCE,
            "{most} looks at once"
        );
        for h in seats {
            h.tell(Ctl::Stop);
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn looks_that_hang_give_up_their_turn_and_the_next_seat_looks() {
        use crate::codex_queue::{LOOKS_AT_ONCE, OFF_THREAD_WAIT, in_turn_of};
        static OWN: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(LOOKS_AT_ONCE);
        let hung = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let freed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let hang = || {
            let (hung, freed) = (hung.clone(), freed.clone());
            move || {
                hung.fetch_add(1, Ordering::SeqCst);
                let until = std::time::Instant::now() + Duration::from_secs(30);
                while !freed.load(Ordering::SeqCst) && std::time::Instant::now() < until {
                    std::thread::sleep(Duration::from_millis(5));
                }
            }
        };
        let mut waking = tokio::task::JoinSet::new();
        for _ in 0..LOOKS_AT_ONCE - 1 {
            waking.spawn(in_turn_of(&OWN, hang()));
        }
        let look = hang();
        let slow = tokio::spawn(one_look(&OWN, move || {
            look();
            JoinedActivity::Read(Some(json!("late")))
        }));
        while hung.load(Ordering::SeqCst) < LOOKS_AT_ONCE {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let next = tokio::spawn(in_turn_of(&OWN, || "looked"));
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(!next.is_finished());
        tokio::time::pause();
        tokio::time::advance(OFF_THREAD_WAIT + Duration::from_secs(1)).await;
        tokio::time::resume();
        while let Some(gave_up) = waking.join_next().await {
            assert_eq!(gave_up.unwrap(), None);
        }
        let next = tokio::time::timeout(Duration::from_secs(10), next).await;
        assert_eq!(next.unwrap().unwrap(), Some("looked"));
        assert!(!slow.is_finished());
        assert_eq!(OWN.available_permits(), LOOKS_AT_ONCE);
        freed.store(true, Ordering::SeqCst);
        assert!(matches!(slow.await.unwrap(), JoinedActivity::Read(Some(_))));
    }

    struct Turns(Mutex<JoinedActivity>);
    impl Harness for Turns {
        fn wake(&self, _ask: WakeAsk) -> Result<(), String> {
            Ok(())
        }
        fn joined_reach(&self, _channel: &str, _agent: &str, working: bool) -> JoinedReach {
            JoinedReach {
                via: Some(kiwi_core::wake::WakeVia::Hooks),
                session_runs: working,
                late: false,
            }
        }
        fn joined_activity(&self, _channel: &str, _agent: &str) -> JoinedActivity {
            self.0.lock().unwrap().clone()
        }
    }

    struct Said(Mutex<Vec<serde_json::Map<String, Value>>>);
    impl Dialer for Said {
        fn dial(&self, _: &SeatKey, _: u64) -> Result<crate::relay::Dial, String> {
            Err("offline".into())
        }
        fn seal_eph(&self, _: &SeatKey, f: &serde_json::Map<String, Value>) -> Option<String> {
            self.0.lock().unwrap().push(f.clone());
            None
        }
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_joined_seat_says_it_works_when_its_session_starts_a_turn_and_listens_after_it() {
        let turns = Arc::new(Turns(Mutex::new(JoinedActivity::Read(Some(
            json!({ "state": "idle", "since": 1 }),
        )))));
        let said = Arc::new(Said(Mutex::new(vec![])));
        let mut spec = seat_of("none");
        spec.seat = Some(SeatSpec {
            relay: "http://127.0.0.1:9".into(),
            room: "r".into(),
        });
        let (events, ev_rx) = mpsc::channel(8);
        let h = begin(
            spec,
            &RelayHub::default(),
            said.clone(),
            turns.clone(),
            ev_rx,
            |_, _| None,
        );
        events.send(LinkEvent::Open).await.unwrap();
        h.tell(Ctl::Listening(true));
        tokio::time::sleep(Duration::from_secs(4)).await;
        let last = || {
            let f = said.0.lock().unwrap().last().cloned().unwrap();
            let on: kiwi_core::format::Online =
                serde_json::from_value(Value::Object(f.clone())).unwrap();
            (f, kiwi_core::format::presence_words(&on, 0))
        };
        assert_eq!(last().0["activity"]["state"], "idle");

        *turns.0.lock().unwrap() =
            JoinedActivity::Read(Some(json!({ "state": "working", "tool": "Bash" })));
        h.tell(Ctl::Listening(false));
        tokio::time::sleep(Duration::from_secs(4)).await;
        let (f, words) = last();
        assert_eq!(f["activity"], json!({ "state": "working", "tool": "Bash" }));
        assert_eq!(f["reach"], "running");
        assert!(
            words.starts_with("reachable · working · wakes via Claude Code's hooks · "),
            "{words}"
        );

        let quiet = said.0.lock().unwrap().len();
        tokio::time::sleep(Duration::from_secs(12)).await;
        assert_eq!(said.0.lock().unwrap().len(), quiet);

        *turns.0.lock().unwrap() =
            JoinedActivity::Read(Some(json!({ "state": "idle", "since": 2 })));
        h.tell(Ctl::Listening(true));
        tokio::time::sleep(Duration::from_secs(4)).await;
        let (f, words) = last();
        assert_eq!(f["activity"]["state"], "idle");
        assert_eq!(f["reach"], "listening");
        assert!(
            words.starts_with("reachable · wakes via Claude Code's hooks · "),
            "{words}"
        );

        *turns.0.lock().unwrap() = JoinedActivity::Reported;
        tokio::time::sleep(Duration::from_secs(4)).await;
        assert_eq!(
            h.state.lock().unwrap().activity,
            Some(json!({ "state": "idle", "since": 2 }))
        );
    }

    fn seat_of(harness: &str) -> AgentSpec {
        AgentSpec {
            channel: "main".into(),
            agent: "wren".into(),
            harness: harness.into(),
            dir: "/w".into(),
            ..Default::default()
        }
    }

    struct Held {
        woke: Mutex<Vec<WakeAsk>>,
        release: Mutex<Option<tokio::sync::oneshot::Receiver<PathBuf>>>,
    }
    impl Held {
        fn new() -> (Arc<Held>, tokio::sync::oneshot::Sender<PathBuf>) {
            let (tx, rx) = tokio::sync::oneshot::channel();
            let held = Arc::new(Held {
                woke: Mutex::new(vec![]),
                release: Mutex::new(Some(rx)),
            });
            (held, tx)
        }
    }
    impl Harness for Held {
        fn wake(&self, ask: WakeAsk) -> Result<(), String> {
            self.woke.lock().unwrap().push(ask);
            Ok(())
        }
        fn bin_lookup(&self, ask: &WakeAsk) -> Option<BinLookup> {
            if ask.bin.is_some() {
                return None;
            }
            let rx = self.release.lock().unwrap().take()?;
            Some(Box::pin(async move {
                rx.await.map_err(|_| "the lookup was dropped".to_string())
            }))
        }
    }

    async fn waiting_on_a_lookup(held: &Arc<Held>) -> (AgentHandle, mpsc::Sender<LinkEvent>) {
        waiting_on_a_lookup_for(held, Ctl::Brief("go".to_owned().into())).await
    }

    async fn waiting_on_a_lookup_for(
        held: &Arc<Held>,
        why: Ctl,
    ) -> (AgentHandle, mpsc::Sender<LinkEvent>) {
        let mut spec = seat_of("claude");
        spec.seat = Some(SeatSpec {
            relay: "http://127.0.0.1:9".into(),
            room: "r".into(),
        });
        let (events, ev_rx) = mpsc::channel(8);
        let h = begin(
            spec,
            &RelayHub::default(),
            Arc::new(Nil),
            held.clone(),
            ev_rx,
            |_, _| None,
        );
        assert!(push_for_test(&h, json!({"seq": 1, "text": "a"})));
        h.tell(why);
        tokio::time::sleep(WAKE_DELAY + Duration::from_millis(10)).await;
        assert!(held.woke.lock().unwrap().is_empty());
        h.tell(Ctl::Listening(true));
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert!(
            h.state.lock().unwrap().listening,
            "the seat's controls waited for the lookup"
        );
        (h, events)
    }

    async fn released(
        held: &Arc<Held>,
        release: tokio::sync::oneshot::Sender<PathBuf>,
    ) -> Vec<WakeAsk> {
        let _ = release.send(PathBuf::from("/found/claude"));
        tokio::time::sleep(Duration::from_millis(10)).await;
        held.woke.lock().unwrap().clone()
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_lookup_that_ends_after_a_stop_starts_nothing() {
        for last in [Ctl::Stop, Ctl::Replaced] {
            let (held, release) = Held::new();
            let (h, _events) = waiting_on_a_lookup(&held).await;
            h.tell(last);
            tokio::time::sleep(Duration::from_millis(10)).await;
            assert!(*h.done.borrow());
            assert!(released(&held, release).await.is_empty());
        }
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_lookup_that_ends_after_the_seat_is_removed_starts_nothing() {
        let (held, release) = Held::new();
        let (h, events) = waiting_on_a_lookup(&held).await;
        events
            .send(LinkEvent::Closed {
                code: crate::relay::CLOSE_REMOVED,
                reason: "removed".into(),
            })
            .await
            .unwrap();
        drop(events);
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert_eq!(h.state.lock().unwrap().link, "gone");
        assert!(released(&held, release).await.is_empty());
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_read_during_a_lookup_cancels_its_wake() {
        let (held, release) = Held::new();
        let (h, _events) = waiting_on_a_lookup_for(&held, Ctl::DocWake).await;
        h.tell(Ctl::Read);
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert_eq!(h.state.lock().unwrap().unread, 0);
        assert!(released(&held, release).await.is_empty());
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_read_during_a_lookup_leaves_a_brief() {
        let (held, release) = Held::new();
        let (h, _events) = waiting_on_a_lookup(&held).await;
        h.tell(Ctl::Read);
        tokio::time::sleep(Duration::from_millis(10)).await;
        let woke = released(&held, release).await;
        assert_eq!(woke.len(), 1);
        assert_eq!(woke[0].why, "go");
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_message_a_doc_line_and_a_brief_are_all_kept_in_any_order() {
        type Say = fn(&AgentHandle);
        let doc: Say = |h| assert!(h.tell(Ctl::DocWake));
        let due: Say = |h| assert!(h.tell(Ctl::Brief("stand up".to_owned().into())));
        for order in [[doc, due], [due, doc]] {
            for looked_up in [true, false] {
                let (held, release) = Held::new();
                let mut spec = seat_of("claude");
                spec.headless = true;
                if looked_up {
                    spec.bin = Some("/found/claude".into());
                }
                spec.seat = Some(SeatSpec {
                    relay: "http://127.0.0.1:9".into(),
                    room: "r".into(),
                });
                let (events, ev_rx) = mpsc::channel(8);
                let h = begin(
                    spec,
                    &RelayHub::default(),
                    Arc::new(Nil),
                    held.clone(),
                    ev_rx,
                    |_, _| None,
                );
                events.send(LinkEvent::Open).await.unwrap();
                tokio::time::sleep(Duration::from_millis(10)).await;
                for say in order {
                    say(&h);
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                tokio::time::sleep(WAKE_GAP + Duration::from_secs(1)).await;
                let mut woke: Vec<String> = released(&held, release)
                    .await
                    .into_iter()
                    .map(|a| a.why)
                    .collect();
                woke.sort();
                assert_eq!(woke, [DOC_LINE, "stand up", UNREAD_MESSAGES]);
            }
        }
    }

    #[test]
    fn a_joined_seat_is_woken_once_for_a_message_and_a_doc_line() {
        let now = tokio::time::Instant::now();
        let both = || Pending {
            messages: Some(now + WAKE_GAP),
            doc: Some(now),
            ..Pending::default()
        };
        let whys = |p: &mut Pending, apart| -> Vec<String> {
            p.due(apart).into_iter().map(|due| due.why).collect()
        };
        let mut joined = both();
        assert_eq!(whys(&mut joined, false), [UNREAD_MESSAGES]);
        assert!(joined.next().is_none());
        let mut managed = both();
        assert_eq!(whys(&mut managed, true), [DOC_LINE]);
        assert!(managed.next().is_some());
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_second_brief_during_a_lookup_is_kept_too() {
        let (held, release) = Held::new();
        let (h, _events) = waiting_on_a_lookup(&held).await;
        h.tell(Ctl::Brief("again".to_owned().into()));
        tokio::time::sleep(Duration::from_millis(10)).await;
        let woke = released(&held, release).await;
        tokio::time::sleep(Duration::from_secs(60)).await;
        assert_eq!(held.woke.lock().unwrap().len(), 2);
        assert_eq!([&woke[0].why, &woke[1].why], ["go", "again"]);
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn the_binary_a_lookup_finds_is_woken_with_and_kept() {
        let (held, release) = Held::new();
        let (h, _events) = waiting_on_a_lookup(&held).await;
        assert_eq!(released(&held, release).await.len(), 1);
        h.tell(Ctl::Brief("again".to_owned().into()));
        tokio::time::sleep(Duration::from_millis(10)).await;
        let woke = held.woke.lock().unwrap().clone();
        assert_eq!(woke.len(), 2);
        assert_eq!(woke[0].why, "go");
        assert!(
            woke.iter()
                .all(|a| a.bin.as_deref() == Some(std::path::Path::new("/found/claude")))
        );
    }

    async fn said(h: &AgentHandle, c: Ctl) -> (serde_json::Map<String, Value>, String) {
        h.tell(c);
        tokio::time::sleep(Duration::from_millis(10)).await;
        let f = fields_of(h, 1);
        let on: kiwi_core::format::Online =
            serde_json::from_value(Value::Object(f.clone())).unwrap();
        (f, kiwi_core::format::presence_words(&on, 0))
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_joined_codex_seat_says_it_wakes_via_codex_queue() {
        let joined = Joined::new(Some(kiwi_core::wake::WakeVia::CodexQueue), false);
        let h = start(seat_of("none"), &RelayHub::default(), Arc::new(Nil), joined);
        let (f, words) = said(&h, Ctl::Announce).await;
        assert_eq!(f.get("wake"), Some(&json!("codex-queue")));
        assert_eq!(f.get("reach"), Some(&json!("unreachable")));
        assert!(words.starts_with("reachable · wakes via codex queue · "));
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_joined_claude_seat_with_a_listener_is_listening_and_says_its_hooks_wake_it() {
        let joined = Joined::new(Some(kiwi_core::wake::WakeVia::Hooks), false);
        let h = start(seat_of("none"), &RelayHub::default(), Arc::new(Nil), joined);
        let (f, words) = said(&h, Ctl::Listening(true)).await;
        assert_eq!(f.get("reach"), Some(&json!("listening")));
        assert!(
            words.starts_with("reachable · wakes via Claude Code's hooks · "),
            "{words}"
        );
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_joined_seat_between_listeners_runs_while_its_session_does() {
        let joined = Joined::new(Some(kiwi_core::wake::WakeVia::Hooks), true);
        let h = start(
            seat_of("none"),
            &RelayHub::default(),
            Arc::new(Nil),
            joined.clone(),
        );
        assert_eq!(
            said(&h, Ctl::Listening(true)).await.0.get("reach"),
            Some(&json!("listening"))
        );
        let (f, words) = said(&h, Ctl::Listening(false)).await;
        assert_eq!(f.get("reach"), Some(&json!("running")));
        assert!(words.starts_with("reachable · "), "{words}");
        joined.set(false);
        assert_eq!(
            said(&h, Ctl::Listening(true)).await.0.get("reach"),
            Some(&json!("listening"))
        );
        let (f, words) = said(&h, Ctl::Listening(false)).await;
        assert_eq!(f.get("reach"), Some(&json!("unreachable")));
        assert!(words.starts_with("not listening · "), "{words}");
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_joined_seat_with_no_wake_path_is_unreachable_between_listeners() {
        let joined = Joined::new(None, false);
        let h = start(seat_of("none"), &RelayHub::default(), Arc::new(Nil), joined);
        let (f, words) = said(&h, Ctl::Announce).await;
        assert_eq!(f.get("reach"), Some(&json!("unreachable")));
        assert_eq!(f.get("wake"), None);
        assert!(
            words.starts_with("not listening · can't be woken · "),
            "{words}"
        );
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_supervised_seat_keeps_running_around_its_listeners() {
        let joined = Joined::new(Some(kiwi_core::wake::WakeVia::Hooks), false);
        let h = start(
            seat_of("claude"),
            &RelayHub::default(),
            Arc::new(Nil),
            joined,
        );
        assert_eq!(
            said(&h, Ctl::Announce).await.0.get("reach"),
            Some(&json!("running"))
        );
        assert_eq!(
            said(&h, Ctl::Listening(true)).await.0.get("reach"),
            Some(&json!("listening"))
        );
        let (f, _) = said(&h, Ctl::Listening(false)).await;
        assert_eq!(f.get("reach"), Some(&json!("running")));
        assert_eq!(f.get("wake"), None);
    }
}
