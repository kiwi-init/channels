//! The `listen` hook: port of src/hooks/listen.ts for Claude Code's async-rewake hook. It
//! waits, for up to the hook's days, until a message for one of the session's seats comes,
//! then prints the unread lines to stderr and exits 2, which wakes the session with them.
//! While it waits, the seat counts as listened to (a `listen` hold on the daemon), so the stop
//! hook doesn't remind the agent to start a listener of its own.
//!
//! MiMo's plugin and Pi's extension ack each wake: the hook prints a token to stdout, keeps what
//! it handed as `<alias>.<as>.<session>.<token>.pending`, and the cursor moves only when the next
//! listen (from Pi, any next hook) says that token landed (listen.ts Handoff, delivered.ts
//! settlePending). Otherwise (Claude Code, an older Pi extension) the daemon owns the cursor, so
//! it moves it as it prints, and what it printed is lost if the program ends just then. The words
//! of a scheduled task are handed over the same way.

use super::config::Config;
use super::here::Here;
use super::procs::{self, Env, Procs};
use super::seats::Ctx;
use super::{Binding, Plan, SeatPlan, alias, as_option, channel_option, mc_bin, s, taken_text};
use crate::Shared;
use crate::doc_wakes::DocWakes;
use crate::said::{book::Said, terminal};
use crate::session::behind::Handed;
use kiwi_core::hook_text::answer::{
    Fitted, doc_unread, hand_over, message_unread, seat_budget, with_handed,
};
use kiwi_core::hook_text::docs::DocWakeItem;
use kiwi_core::js;
use kiwi_ipc::HookResult;
use serde_json::{Map, Value, json};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

pub const LISTEN_SECONDS: u64 = 7 * 24 * 3600;
const SETTLE_MS: u64 = 400;
const ALIVE_EVERY_MS: u64 = 2_000;
const WAITS_AGAIN_MS: u64 = if cfg!(test) { 100 } else { 60_000 };
/// Without the hosted agent's feed, how often to look at the relay.
const POLL_EVERY_MS: u64 = 15_000;
/// Marks a scheduled task's words in a pending file, among the blocks of doc wakes.
const WORDS: &str = "words:";
const NO_NEWS: &str =
    "Kiwi Channels: a day with no messages for you. Nothing to do; just end your turn.\n";

fn len(s: &str) -> i64 {
    js::len(s) as i64
}

/// listen.ts listenHead.
pub fn listen_head(alias: &str, mc: &str, share: i64, messages: bool) -> String {
    let full = if messages {
        format!(
            "New Kiwi Channels messages for you ({alias}). Handle them; answer with `{mc} reply N \"…\"`:"
        )
    } else {
        format!(
            "New lines for you in Kiwi Channels ({alias}) that aren't messages. Each says what to do next:"
        )
    };
    if len(&full) + 2 <= share {
        return full;
    }
    let short = format!("New Kiwi Channels messages ({alias}):");
    if len(&short) + 2 <= share {
        short
    } else {
        js::slice_to(&short, (share - 2).max(0) as usize).to_string()
    }
}

/// listen.ts Handoff "acked" with its Refused: the token whose wake landed (None when the
/// extension's last wake handed nothing, or isn't a token), and how often it was refused first.
#[derive(Clone, Debug)]
pub struct Acked {
    pub landed: Option<String>,
    pub refused: Option<(u64, String)>,
}

pub(super) fn is_token(t: &str) -> bool {
    let b = t.as_bytes();
    b.len() == 36
        && b.iter().enumerate().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => *c == b'-',
            _ => matches!(c, b'0'..=b'9' | b'a'..=b'f'),
        })
}

/// listen.ts handoffFrom + refusedFrom.
pub fn acked_from(input: &Map<String, Value>) -> Option<Acked> {
    let landed = input.get("landed")?;
    let refused = input.get("refused").and_then(|r| {
        let tries = r.get("tries")?.as_u64().filter(|t| *t >= 1)?;
        let error = r.get("error")?.as_str()?;
        let words: Vec<&str> = error.split_whitespace().collect();
        Some((tries, js::slice_to(&words.join(" "), 200).to_string()))
    });
    Some(Acked {
        landed: landed.as_str().filter(|t| is_token(t)).map(str::to_string),
        refused,
    })
}

fn refused_why(tries: u64, error: &str) -> String {
    let times = if tries == 1 {
        "once".to_string()
    } else {
        format!("{tries} times")
    };
    let error = if error.is_empty() {
        "no reason given"
    } else {
        error
    };
    format!("MiMoCode refused the wake {times} before it landed: {error}")
}

fn pending_file(
    home: &Path,
    alias: &str,
    agent: &str,
    session: &str,
    token: &str,
) -> std::path::PathBuf {
    let enc = super::marks::encode_uri_component;
    home.join("listen-hooks").join(format!(
        "{}.{}.{}.{}.pending",
        enc(alias),
        enc(agent),
        enc(session),
        enc(token)
    ))
}

/// delivered.ts noteDelivered: the seq this session's listeners handed it, kept at its highest.
pub(super) fn note_delivered(home: &Path, alias: &str, agent: &str, session: &str, seq: i64) {
    let enc = super::marks::encode_uri_component;
    let _writing = super::prune::writing();
    let file = home.join("listen-hooks").join(format!(
        "{}.{}.{}.delivered",
        enc(alias),
        enc(agent),
        enc(session)
    ));
    let was = std::fs::read_to_string(&file)
        .ok()
        .and_then(|t| {
            t.split_whitespace()
                .next()
                .and_then(|n| n.parse::<i64>().ok())
        })
        .unwrap_or(0);
    let _ = crate::paths::write_note(
        &file,
        format!("{} 0 {} {}", seq.max(was), enc(alias), enc(agent)).as_bytes(),
    );
}

fn token() -> String {
    let mut b = [0u8; 16];
    let _ = getrandom::getrandom(&mut b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &h[0..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..32]
    )
}

/// delivered.ts settlePending for each seat: the wake under `landed` reached the session, so
/// what it handed is delivered (cursor, read mark, its doc wakes), and its refusals are logged.
pub(super) async fn settle(shared: &Shared, plan: &Plan, acked: &Acked) {
    let via = via_of(plan);
    let Some(landed) = acked.landed.as_deref() else {
        return;
    };
    let session = plan.who.session.clone().unwrap_or_default();
    for seat in &plan.seats {
        let file = pending_file(&shared.home, &seat.alias, &seat.agent, &session, landed);
        let Ok(text) = std::fs::read_to_string(&file) else {
            continue;
        };
        let mut lines = text.split('\n');
        let seq = lines
            .next()
            .and_then(|l| l.trim().parse::<i64>().ok())
            .filter(|n| *n >= 0);
        let handed: Option<Handed> = lines.next().and_then(|l| serde_json::from_str(l).ok());
        if let (Some(seq), Some(handed)) = (seq, handed)
            && let Some(s) = shared.session(&seat.alias, &seat.agent)
        {
            let mut s = s.lock().await;
            if s.access.id.pk != handed.member {
                let _ = std::fs::remove_file(&file);
                continue;
            }
            if seq > 0 {
                note_delivered(&shared.home, &seat.alias, &seat.agent, &session, seq);
                s.commit_delivered(&shared.store, seq).await;
            }
            s.landed(&shared.store, &handed);
        }
        let (words, docs): (Vec<&str>, Vec<&str>) = lines
            .filter(|l| !l.is_empty())
            .partition(|l| l.starts_with(WORDS));
        for n in words.iter().filter_map(|l| l[WORDS.len()..].parse().ok()) {
            let _ = shared.store.said_set(n, "due", "answered", None);
        }
        let docs: Vec<String> = docs.into_iter().map(str::to_string).collect();
        let _ = DocWakes::new(&shared.home, &seat.alias, &seat.agent).tell(&docs);
        let _ = std::fs::remove_file(&file);
        if let (Some((tries, error)), "mimo-plugin" | "pi-extension") = (&acked.refused, via) {
            crate::wake_log::append(
                &shared.home,
                &crate::wake_log::WakeRow {
                    at: crate::store::now_ms(),
                    alias: &seat.alias,
                    agent: &seat.agent,
                    via,
                    unread: 0,
                    result: "failed",
                    why: Some(&refused_why(*tries, error)),
                    cursor: seq.unwrap_or(0),
                },
            );
        }
    }
}

/// What run_planned hands the listen hook: the seats, or the answer it already has (the
/// session lost a seat, or Claude Code can't be woken this way).
pub fn plan(
    ctx: &Ctx,
    cfg: &Config,
    env: &Env,
    home: &Path,
    who: &Here,
    served: &[Binding],
    input: &Map<String, Value>,
) -> (HookResult, Option<Plan>) {
    if !super::reach::hooks_listen(env, who) {
        return (HookResult::default(), None);
    }
    let mc = mc_bin(env, home);
    let acked = acked_from(input);
    if acked.is_none() || who.harness.as_deref() == Some("pi") {
        let channels = cfg
            .get("channels")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let taken = super::seats::claim_taken(ctx, who.session.as_deref(), served);
        if let Some(lost) = taken_text(&taken, &channels, &mc) {
            return (
                HookResult {
                    stderr: Some(format!("{lost}\n")),
                    exit: Some(2),
                    ..HookResult::default()
                },
                None,
            );
        }
    }
    let many = served.len() > 1;
    let seats = served
        .iter()
        .filter_map(|b| {
            let (al, ag) = (alias(b).to_string(), s(b, "as")?.to_string());
            // A seat that can't open (its key is gone) gives its slot back, so the next hook
            // listens for it once it can (listen.ts openSeats).
            let room = cfg
                .get("channels")
                .and_then(|c| c.get(&al))
                .and_then(|c| c.get("roomId"))
                .and_then(Value::as_str);
            if let Some(room) = room
                && !crate::session::people::members_in(cfg, home, room).contains(&ag)
            {
                return None;
            }
            let mc = if many {
                format!("{mc} {} {}", channel_option(&al), as_option(&ag))
            } else {
                mc.clone()
            };
            Some(SeatPlan {
                waking: super::reach::wake_on(cfg, &al, &ag),
                alias: al,
                agent: ag,
                mc,
                listen: String::new(),
                rearm: None,
                check: super::reach::ListenCheck::Skip,
            })
        })
        .collect();
    let plan = Plan {
        event: super::LISTEN.into(),
        kind: String::new(),
        seats,
        mc,
        delivery: super::answer::loop_delivery(env),
        who: who.clone(),
        home: home.to_path_buf(),
        fresh: None,
        followup: false,
        context_line: false,
        place: None,
        real: None,
        transcript: None,
        stop_active: false,
        acked,
        cwd: None,
    };
    (HookResult::default(), Some(plan))
}

static HOLDS: AtomicU64 = AtomicU64::new(0);

/// The `listen` holds this hook keeps on the daemon while it waits, dropped when it ends.
struct Holds<'a> {
    shared: &'a Shared,
    ids: Vec<u64>,
}

/// listen.ts holderWords: who holds a listen slot, for the wake log.
fn holder_words(h: &Value) -> String {
    if h.is_null() {
        return "a listener the daemon didn't name".into();
    }
    let txt = |k: &str| h.get(k).and_then(Value::as_str).filter(|x| !x.is_empty());
    let num = |v: Option<&Value>| v.and_then(Value::as_u64).filter(|n| *n > 0);
    let mut parts = vec![match txt("session") {
        Some(s) => format!("session {s}"),
        None => "no session".into(),
    }];
    if let Some(pid) = num(h.get("pid")) {
        parts.push(format!("{} pid {pid}", txt("harness").unwrap_or("harness")));
    }
    if let Some(pid) = num(h.get("proc").and_then(|p| p.get("pid"))) {
        parts.push(format!("listener pid {pid}"));
    }
    parts.join(", ")
}

/// listeners.ts legacySlotHolder: an older kiwi's hook listener, by its slot file.
fn legacy_holder(home: &Path, alias: &str, agent: &str, session: &str) -> Option<Value> {
    let enc = super::marks::encode_uri_component;
    let file =
        home.join("listen-hooks")
            .join(format!("{}.{}.{}", enc(alias), enc(agent), enc(session)));
    let pid: u32 = std::fs::read_to_string(&file).ok()?.trim().parse().ok()?;
    if pid > 0 && procs::System.alive(pid) {
        return Some(
            json!({ "session": session, "pid": null, "harness": null, "proc": { "pid": pid } }),
        );
    }
    let _ = std::fs::remove_file(&file);
    None
}

impl Holds<'_> {
    /// listeners.ts takeListenSlot: this session's hook slot for the seat, or who holds it.
    fn hold(&mut self, seat: &SeatPlan, who: &Here, legacy: Option<Value>) -> Result<(), String> {
        let session = who.session.clone().unwrap_or_default();
        let taken = |h: Value| {
            format!(
                "the listen slot for {} in {} is held by {}",
                seat.agent,
                seat.alias,
                holder_words(&h)
            )
        };
        if let Some(h) = legacy {
            return Err(taken(h));
        }
        self.take(seat, who, &session).map_err(taken)?;
        crate::session::resolve::tell_listening(
            self.shared,
            &[(seat.alias.clone(), seat.agent.clone())],
        );
        Ok(())
    }

    fn take(&mut self, seat: &SeatPlan, who: &Here, session: &str) -> Result<(), Value> {
        let mut held = self.shared.held.lock().unwrap();
        if let Some((_, h)) = held.iter().find(|(_, h)| {
            h["kind"] == "hook"
                && h["channel"] == seat.alias.as_str()
                && h["agent"] == seat.agent.as_str()
                && h["session"].as_str().unwrap_or_default() == session
        }) {
            return Err(
                json!({ "session": h["session"], "pid": h["pid"], "harness": h["harness"], "proc": h["proc"] }),
            );
        }
        // Ids from the top of the range, so they never meet a connection's.
        let id = u64::MAX - HOLDS.fetch_add(1, Ordering::Relaxed);
        let l = json!({
            "channel": seat.alias, "agent": seat.agent, "kind": "hook", "harness": who.harness,
            "session": session, "pid": who.pid, "proc": { "pid": std::process::id() },
            "at": crate::store::now_ms(),
        });
        held.push((id, l));
        self.ids.push(id);
        // The hook is the seat's listener too, one that marks nothing read (tune's holdListening).
        let id = u64::MAX - HOLDS.fetch_add(1, Ordering::Relaxed);
        held.push((
            id,
            json!({
                "channel": seat.alias, "agent": seat.agent, "kind": "listen", "harness": who.harness,
                "session": session, "pid": who.pid, "proc": { "pid": std::process::id() },
                "marks": false, "at": crate::store::now_ms(),
            }),
        ));
        self.ids.push(id);
        Ok(())
    }

    /// Give the last slot taken back, with its listener entry.
    fn release_last(&mut self) {
        let n = self.ids.len().saturating_sub(2);
        let gone: Vec<u64> = self.ids.drain(n..).collect();
        self.release(&gone);
    }

    fn release(&self, gone: &[u64]) {
        let seats: Vec<(String, String)> = match self.shared.held.lock() {
            Ok(mut held) => {
                let mut seats: Vec<(String, String)> = held
                    .iter()
                    .filter(|(c, _)| gone.contains(c))
                    .filter_map(|(_, l)| crate::session::resolve::listening_seat(l))
                    .collect();
                seats.dedup();
                held.retain(|(c, _)| !gone.contains(c));
                seats
            }
            Err(_) => Vec::new(),
        };
        crate::session::resolve::tell_listening(self.shared, &seats);
    }
}

impl Drop for Holds<'_> {
    fn drop(&mut self) {
        let gone = std::mem::take(&mut self.ids);
        self.release(&gone);
    }
}

fn via_of(plan: &Plan) -> &'static str {
    match plan.who.harness.as_deref() {
        Some("mimo") => "mimo-plugin",
        Some("pi") => "pi-extension",
        _ => "hooks",
    }
}

/// Whether the session the hook serves (the harness's process, when it named one) and the
/// hook process that asked (the socket's peer, when the socket names one) both still run.
async fn session_up(who: &Here, peer: Option<u32>) -> bool {
    let session = match who.pid {
        Some(pid) => procs::alive_off_thread(pid).await,
        None => true,
    };
    let caller = match peer {
        Some(pid) if Some(pid) != who.pid => procs::alive_off_thread(pid).await,
        _ => true,
    };
    session && caller
}

/// Wait for news, then hand it over (exit 2), or end quietly when the session ends.
pub async fn run(shared: &Arc<Shared>, plan: &Plan, peer: Option<u32>) -> HookResult {
    let via = via_of(plan);
    if let Some(acked) = &plan.acked {
        settle(shared, plan, acked).await;
    }
    let mut listeners = super::daemon_listeners(shared);
    let home = plan.home.clone();
    listeners.extend(
        tokio::task::spawn_blocking(move || super::file_listeners(&home, &procs::System))
            .await
            .unwrap_or_default(),
    );
    let mut holds = Holds {
        shared,
        ids: vec![],
    };
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<()>();
    let mut forwards = vec![];
    let mut armed: Vec<&SeatPlan> = vec![];
    let mut failed: Vec<(&SeatPlan, String)> = vec![];
    for seat in &plan.seats {
        let listened = listeners
            .iter()
            .any(|l| l.alias == seat.alias && l.agent == seat.agent);
        if !seat.waking || listened {
            continue;
        }
        let legacy = {
            let (home, alias, agent) =
                (shared.home.clone(), seat.alias.clone(), seat.agent.clone());
            let session = plan.who.session.clone().unwrap_or_default();
            crate::codex_queue::on_blocking_pool(move || {
                legacy_holder(&home, &alias, &agent, &session)
            })
            .await
        };
        let legacy = match legacy {
            Ok(legacy) => legacy,
            Err(e) => {
                failed.push((
                    seat,
                    format!("it couldn't check for an older listener ({e})"),
                ));
                continue;
            }
        };
        if let Err(why) = holds.hold(seat, &plan.who, legacy) {
            failed.push((seat, why));
            continue;
        }
        if shared.session(&seat.alias, &seat.agent).is_none() {
            holds.release_last();
            failed.push((seat, format!("it couldn't open {} to listen", seat.alias)));
            continue;
        }
        if let Some(h) = shared.seat_for(&seat.alias, &seat.agent) {
            // The seat has a listener now: its docs are worth following.
            let _ = h.docs.send(serde_json::json!({ "t": "wanted" }));
            let mut feed = h.feed.subscribe();
            let mut older = h.older.subscribe();
            let tx = tx.clone();
            forwards.push(tokio::spawn(async move {
                loop {
                    let news = tokio::select! {
                        m = feed.recv() => m.map(|_| ()),
                        o = older.recv() => o,
                    };
                    match news {
                        Ok(()) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                            if tx.send(()).is_err() {
                                return;
                            }
                        }
                        Err(_) => return,
                    }
                }
            }));
        }
        armed.push(seat);
    }
    for (seat, why) in &failed {
        crate::wake_log::append(
            &shared.home,
            &crate::wake_log::WakeRow {
                at: crate::store::now_ms(),
                alias: &seat.alias,
                agent: &seat.agent,
                via,
                unread: 0,
                result: "failed",
                why: Some(&format!("the hook listener didn't arm: {why}")),
                cursor: 0,
            },
        );
    }
    let polled = forwards.len() < armed.len();
    drop(tx);
    let result = wait_and_tell(shared, plan, &armed, peer, &mut rx, polled, via).await;
    for f in forwards {
        f.abort();
    }
    drop(holds);
    result
}

/// Someone wrote to one of these seats in a shared doc.
fn docs_waiting(shared: &Shared, seats: &[&SeatPlan]) -> bool {
    seats.iter().any(|seat| {
        !DocWakes::new(&shared.home, &seat.alias, &seat.agent)
            .pending()
            .is_empty()
    })
}

/// The words of scheduled tasks kept for these seats, whether they may be handed over or not.
fn words_kept(shared: &Shared, seats: &[&SeatPlan]) -> Vec<i64> {
    let rooms = seats
        .iter()
        .filter_map(|seat| Some((shared.room_of(&seat.alias)?, seat.agent.as_str())));
    rooms
        .flat_map(|(room, agent)| shared.store.words_due(&room, agent).unwrap_or_default())
        .map(|s| s.n)
        .collect()
}

async fn has_news(shared: &Shared, plan: &Plan, seats: &[&SeatPlan]) -> bool {
    if docs_waiting(shared, seats) {
        return true;
    }
    for seat in seats {
        let Some(s) = shared.session(&seat.alias, &seat.agent) else {
            continue;
        };
        let mut s = s.lock().await;
        s.look_again();
        let now = crate::store::now_ms();
        let unread = s.unread(&shared.store, now, &plan.delivery).await;
        if unread.is_ok_and(|u| {
            u.has_news() || !terminal::ready(&shared.store, &s, &u.state, now).is_empty()
        }) {
            return true;
        }
    }
    false
}

async fn any_waits(shared: &Shared, seats: &[&SeatPlan]) -> bool {
    for seat in seats {
        if let Some(s) = shared.session(&seat.alias, &seat.agent)
            && s.lock().await.waits_for_a_key()
        {
            return true;
        }
    }
    false
}

async fn wait_and_tell(
    shared: &Shared,
    plan: &Plan,
    armed: &[&SeatPlan],
    peer: Option<u32>,
    news: &mut tokio::sync::mpsc::UnboundedReceiver<()>,
    polled: bool,
    via: &str,
) -> HookResult {
    if armed.is_empty() {
        return HookResult::default();
    }
    let day_ends = Instant::now() + Duration::from_secs(LISTEN_SECONDS);
    let mut last_poll = Instant::now();
    let mut look = true;
    let mut again = None;
    let mut words = words_kept(shared, armed);
    loop {
        if look && has_news(shared, plan, armed).await {
            // Let a burst land, so one wake carries all of it.
            tokio::time::sleep(Duration::from_millis(SETTLE_MS)).await;
            while news.try_recv().is_ok() {}
            if has_news(shared, plan, armed).await {
                break;
            }
        }
        let now = Instant::now();
        if look {
            let waits = any_waits(shared, armed).await;
            again = waits.then(|| now + Duration::from_millis(WAITS_AGAIN_MS));
        }
        look = false;
        if now >= day_ends {
            return told(shared, plan, armed, via).await;
        }
        tokio::select! {
            got = news.recv(), if !news.is_closed() => {
                look = got.is_some();
            }
            _ = tokio::time::sleep(Duration::from_millis(ALIVE_EVERY_MS).min(day_ends - now)) => {
                if !session_up(&plan.who, peer).await {
                    return HookResult::default();
                }
                if docs_waiting(shared, armed) || again.is_some_and(|at| Instant::now() >= at) {
                    look = true;
                }
                let kept = words_kept(shared, armed);
                if kept != words {
                    (words, look) = (kept, true);
                }
                if polled && last_poll.elapsed() >= Duration::from_millis(POLL_EVERY_MS) {
                    last_poll = Instant::now();
                    look = true;
                }
            }
        }
    }
    if !session_up(&plan.who, peer).await {
        return HookResult::default();
    }
    told(shared, plan, armed, via).await
}

struct Found<'a> {
    seat: &'a SeatPlan,
    session: tokio::sync::OwnedMutexGuard<crate::session::state::Session>,
    unread: crate::session::state::Unread,
    wakes: DocWakes,
    docs: Vec<DocWakeItem>,
    words: Vec<Said>,
}

struct Fitting {
    head: String,
    words: terminal::Fits,
    hand: Fitted,
}

impl Found<'_> {
    fn fits(&self, share: i64, now: i64) -> Fitting {
        let (u, me, mc) = (&self.unread, self.session.me(), self.seat.mc.as_str());
        let head = listen_head(&self.seat.alias, mc, share, u.has_news());
        let head = match u.gone {
            Some(gone) => format!("{head}\n{}", crate::session::behind::gone_note(gone)),
            None => head,
        };
        let waits = kiwi_core::format::handed_note(&u.state, me, mc, &[], now);
        let to = kiwi_core::request::Reader {
            state: &u.state,
            me,
            now,
            mc,
        };
        let items: Vec<_> = u
            .messages
            .iter()
            .map(|m| message_unread(m, &u.linked, &to, share))
            .chain(self.docs.iter().map(|w| doc_unread(w, mc)))
            .collect();
        let room = share - len(&head) - 2 - waits.as_deref().map_or(0, |w| len(w) + 1);
        let words = terminal::fit(&self.words, mc, room);
        let hand = hand_over(&items, words.room_under(room).max(0), mc);
        Fitting { head, words, hand }
    }

    fn shows_any(&self, share: i64, now: i64) -> bool {
        let fit = self.fits(share, now);
        fit.hand.count > 0 || !fit.words.taken.is_empty() || self.unread.gone.is_some()
    }
}

/// The seats one confirmed wake speaks for: those whose share shows something. When no share
/// does, one seat gets the whole room and the others come with the next wakes.
fn in_this_wake(mut found: Vec<Found<'_>>, now: i64) -> (Vec<Found<'_>>, i64) {
    let share = seat_budget(found.len().max(1) as i64);
    if found.iter().any(|f| f.shows_any(share, now)) {
        found.retain(|f| f.shows_any(share, now));
        return (found, share);
    }
    let whole = seat_budget(1);
    let alone = found.into_iter().find(|f| f.shows_any(whole, now));
    (alone.into_iter().collect(), whole)
}

/// The unread lines of each seat with news, within its share; the cursor moves past what
/// was shown.
async fn told(shared: &Shared, plan: &Plan, armed: &[&SeatPlan], via: &str) -> HookResult {
    let session = plan.who.session.clone().unwrap_or_default();
    let tok = plan.acked.as_ref().map(|_| token());
    let now = crate::store::now_ms();
    let mut found = vec![];
    for seat in armed {
        let Some(s) = shared.session(&seat.alias, &seat.agent) else {
            continue;
        };
        let mut guard = s.clone().lock_owned().await;
        guard.look_again();
        let Ok(u) = guard.unread(&shared.store, now, &plan.delivery).await else {
            continue;
        };
        let wakes = DocWakes::new(&shared.home, &seat.alias, &seat.agent);
        let docs = wakes.pending();
        let words = terminal::ready(&shared.store, &guard, &u.state, now);
        if u.has_news() || !docs.is_empty() || !words.is_empty() {
            found.push(Found {
                seat,
                session: guard,
                unread: u,
                wakes,
                docs,
                words,
            });
        }
    }
    let (found, share) = if tok.is_some() {
        in_this_wake(found, now)
    } else {
        let share = seat_budget(found.len().max(1) as i64);
        (found, share)
    };
    let mut blocks = vec![];
    for f in found {
        let Fitting { head, words, hand } = f.fits(share, now);
        let Found {
            seat,
            session: mut s,
            unread: u,
            wakes,
            docs,
            ..
        } = f;
        let me = s.me().to_string();
        let mc = seat.mc.as_str();
        let count = hand.count.min(u.messages.len());
        let shown: Vec<i64> = u.messages[..count].iter().map(|m| m.seq).collect();
        let shown_docs: Vec<String> = docs[..hand.count - count]
            .iter()
            .map(|w| w.block.clone())
            .collect();
        let shown_to = match count {
            _ if count == u.messages.len() => None,
            0 => Some(0),
            _ => shown.last().copied(),
        };
        if let Some(tok) = &tok {
            // Acked: delivered once the extension says this wake landed.
            let upto = u.reach(shown_to);
            let file = pending_file(&shared.home, &seat.alias, &seat.agent, &session, tok);
            let handed = serde_json::to_string(&s.handed(&u, shown_to)).unwrap_or_default();
            let body: Vec<String> = [upto.to_string(), handed]
                .into_iter()
                .chain(words.taken.iter().map(|n| format!("{WORDS}{n}")))
                .chain(shown_docs.iter().cloned())
                .collect();
            let writing = super::prune::writing();
            let noted = crate::paths::write_note(&file, body.join("\n").as_bytes());
            drop(writing);
            if let Err(e) = noted {
                let why = format!("the wake couldn't be noted, so it wasn't given: {e}");
                crate::wake_log::append(
                    &shared.home,
                    &crate::wake_log::WakeRow {
                        at: now,
                        alias: &seat.alias,
                        agent: &seat.agent,
                        via,
                        unread: shown.len() as i64,
                        result: "failed",
                        why: Some(&why),
                        cursor: u.since(),
                    },
                );
                continue;
            }
        } else {
            let _ = wakes.tell(&shown_docs);
            words.took(&shared.store);
        }
        crate::session::resolve::note_heard(
            &shared.home,
            plan.who.session.as_deref(),
            &seat.alias,
            &seat.agent,
            &shown,
        );
        if tok.is_none() && (count > 0 || u.messages.is_empty()) {
            s.commit(&shared.store, &u, shown_to).await;
        }
        if via != "hooks" {
            crate::wake_log::append(
                &shared.home,
                &crate::wake_log::WakeRow {
                    at: now,
                    alias: &seat.alias,
                    agent: &seat.agent,
                    via,
                    unread: shown.len() as i64,
                    result: "handed",
                    why: None,
                    cursor: u.since(),
                },
            );
        }
        let note = kiwi_core::format::handed_note(&u.state, &me, mc, &shown, now);
        let text = words.above(&with_handed(&hand.text, note.as_deref()));
        blocks.push(format!("{head}\n{text}\n"));
    }
    if via != "hooks" && blocks.is_empty() {
        // An extension wakes only with news.
        return HookResult::default();
    }
    HookResult {
        stdout: tok,
        stderr: Some(if blocks.is_empty() {
            NO_NEWS.to_string()
        } else {
            blocks.join("\n")
        }),
        exit: Some(2),
        ..HookResult::default()
    }
}

#[cfg(test)]
pub(crate) fn seat_plan() -> SeatPlan {
    SeatPlan {
        alias: "main".into(),
        agent: "wren".into(),
        mc: "kiwi".into(),
        listen: String::new(),
        rearm: None,
        check: super::reach::ListenCheck::Skip,
        waking: true,
    }
}

#[cfg(test)]
pub(crate) fn plan_for_test(home: &Path, pid: Option<u32>) -> Plan {
    Plan {
        event: super::LISTEN.into(),
        kind: String::new(),
        seats: vec![seat_plan()],
        mc: "kiwi".into(),
        delivery: Default::default(),
        who: Here {
            harness: Some("claude".into()),
            session: Some("s1".into()),
            pid,
            model: None,
        },
        home: home.to_path_buf(),
        fresh: None,
        followup: false,
        context_line: false,
        place: None,
        real: None,
        transcript: None,
        stop_active: false,
        acked: None,
        cwd: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn heads_fit_the_share() {
        assert!(
            listen_head("main", "kiwi", 500, true)
                .starts_with("New Kiwi Channels messages for you (main). Handle them")
        );
        assert_eq!(
            listen_head("main", "kiwi", 40, true),
            "New Kiwi Channels messages (main):"
        );
        assert_eq!(listen_head("main", "kiwi", 12, true), "New Kiwi C");
    }

    async fn until(what: &str, ok: impl Fn() -> bool) {
        for _ in 0..500 {
            if ok() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("{what}");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_held_hook_slot_makes_its_joined_seat_listening_until_it_is_given_back() {
        let home = tempfile::tempdir().unwrap();
        let d = crate::Daemon::start(home.path(), crate::Plugins::default())
            .await
            .unwrap();
        let shared = d.shared.clone();
        let spec = crate::agent::AgentSpec {
            channel: "main".into(),
            agent: "wren".into(),
            harness: "none".into(),
            dir: "/w".into(),
            ..Default::default()
        };
        let h = crate::agent::start(
            spec,
            &shared.hub,
            shared.plugins.dialer.clone(),
            shared.plugins.harness.clone(),
        );
        shared
            .agents
            .lock()
            .unwrap()
            .insert(("main".into(), "wren".into()), h.clone());
        let reach = || h.state.lock().unwrap().reach;
        let who = Here {
            harness: Some("claude".into()),
            session: Some("s1".into()),
            ..Default::default()
        };
        let seat = seat_plan();
        {
            let mut holds = Holds {
                shared: &shared,
                ids: vec![],
            };
            holds.hold(&seat, &who, None).unwrap();
            until("listening while the hook holds its slot", || {
                reach() == Some("listening")
            })
            .await;
            holds.release_last();
            until("unreachable once the slot is given back", || {
                reach() == Some("unreachable")
            })
            .await;
            holds.hold(&seat, &who, None).unwrap();
            until("listening again", || reach() == Some("listening")).await;
        }
        until("unreachable once the hook ends", || {
            reach() == Some("unreachable")
        })
        .await;
        d.shared.stop();
        d.wait().await;
    }

    async fn a_quiet_channel(dropped: bool) {
        use crate::session::behind::tests::Channel;
        let ch = Channel::new(850, |seq| match seq {
            11 => ("ash", "@wren look".into()),
            _ => ("wren", format!("note {seq}")),
        })
        .await;
        let (home, d) = ch.daemon().await;
        let h = home.path();
        let shared = d.shared.clone();
        let cursor = || shared.store.cursor_read(h, "main", "wren").unwrap();
        if dropped {
            ch.kept.lock().unwrap().oldest = 300;
        }

        let mut plan = plan_for_test(h, None);
        plan.who.harness = Some("pi".into());
        plan.acked = Some(Acked {
            landed: None,
            refused: None,
        });
        let woken = tokio::time::timeout(Duration::from_secs(60), run(&shared, &plan, None))
            .await
            .expect("nothing woke the listener");
        let said = woken.stderr.unwrap();
        assert_eq!(said.contains("@wren look"), !dropped, "{said}");
        let notice = said.contains("Messages #11 to #299 were dropped");
        assert_eq!(notice, dropped, "{said}");
        assert_eq!(cursor(), Some(10));

        let runners = crate::runner_live::Runners::default();
        let _ = runners.shared.set(Arc::downgrade(&shared));
        let mut unread = 0;
        for _ in 0..200 {
            unread = runners.wanted("main", "wren").await.unwrap().unread;
            if unread > 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(unread, 1);

        let landed = woken.stdout.unwrap();
        let file = |t: &str| pending_file(h, "main", "wren", "s1", t);
        let body = std::fs::read_to_string(file(&landed)).unwrap();
        let other = token();
        std::fs::write(file(&other), body.replace(&ch.wren.pk, "someone-before")).unwrap();
        let scanned = if dropped { 299 } else { 260 };
        for (token, at) in [(other, 10), (landed, scanned)] {
            let acked = Acked {
                landed: Some(token),
                refused: None,
            };
            settle(&shared, &plan, &acked).await;
            assert_eq!(cursor(), Some(at));
        }
        assert!(!has_news(&shared, &plan, &[&seat_plan()]).await);
        shared.stop();
        d.wait().await;
    }

    #[tokio::test]
    async fn a_handoff_that_leaves_the_cursor_at_the_start_still_notes_what_was_shown() {
        use crate::session::behind::tests::Channel;
        let ch = Channel::new(2, |seq| ("ash", format!("@wren look {seq}"))).await;
        let (home, d) = ch.daemon().await;
        let h = home.path();
        let shared = d.shared.clone();
        let plan = plan_for_test(h, None);
        let hand = |member: &str| {
            let landed = token();
            let file = pending_file(h, "main", "wren", "s1", &landed);
            let _ = std::fs::create_dir_all(file.parent().unwrap());
            let handed = serde_json::json!({ "member": member, "seen": [2], "gone": null });
            std::fs::write(&file, format!("0\n{handed}")).unwrap();
            Acked {
                landed: Some(landed),
                refused: None,
            }
        };
        shared.store.cursor_write(h, "main", "wren", 0).unwrap();
        let seen = || shared.store.seen_read(h, "main", "wren").unwrap();
        let before = shared.store.cursor_read(h, "main", "wren").unwrap();
        settle(&shared, &plan, &hand("someone-before")).await;
        assert!(seen().is_empty());
        settle(&shared, &plan, &hand(&ch.wren.pk)).await;
        assert!(seen().contains(&2));
        assert_eq!(shared.store.cursor_read(h, "main", "wren").unwrap(), before);
        shared.stop();
        d.wait().await;
    }

    #[tokio::test]
    async fn a_message_that_waited_wakes_a_quiet_listener_once_its_key_is_here() {
        use crate::session::behind::tests::Channel;
        let ch = Channel::new(11, |seq| ("ash", format!("said {seq}"))).await;
        let newer = kiwi_proto::crypto::new_channel_key();
        let mut waits = crate::session::state::tests::envelope(&ch.ash, &newer, 12, "@wren look");
        waits["e"] = serde_json::json!(1);
        ch.kept.lock().unwrap().envs.push(waits);
        let (home, d) = ch.daemon().await;
        let shared = d.shared.clone();
        let plan = plan_for_test(home.path(), None);
        let seats: Vec<&SeatPlan> = plan.seats.iter().collect();
        let (_quiet, mut news) = tokio::sync::mpsc::unbounded_channel();
        let keyed = async {
            let seat = shared.session("main", "wren").unwrap();
            while !seat.lock().await.waits_for_a_key() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            let mut s = seat.lock().await;
            s.access.keys.insert("1".into(), serde_json::json!(newer));
            s.access.epoch = 1;
        };
        let listening = wait_and_tell(&shared, &plan, &seats, None, &mut news, false, "hooks");
        let both = async { tokio::join!(listening, keyed).0 };
        let woken = tokio::time::timeout(Duration::from_secs(60), both)
            .await
            .expect("nothing woke the listener");
        assert!(woken.stderr.unwrap().contains("@wren look"));
        assert!(!any_waits(&shared, &seats).await);
        shared.stop();
        d.wait().await;
    }

    #[tokio::test]
    async fn an_older_message_that_waited_wakes_a_quiet_listener_once_its_key_is_here() {
        use crate::session::behind::tests::Channel;
        let ch = Channel::new(850, |seq| ("wren", format!("note {seq}"))).await;
        let (home, d) = ch.daemon().await;
        let newer = kiwi_proto::crypto::new_channel_key();
        let mut waits = crate::session::state::tests::envelope(&ch.ash, &newer, 11, "@wren look");
        waits["e"] = serde_json::json!(1);
        ch.kept.lock().unwrap().envs[10] = waits;
        let shared = d.shared.clone();
        let mut plan = plan_for_test(home.path(), None);
        plan.who.harness = Some("pi".into());
        plan.acked = Some(Acked {
            landed: None,
            refused: None,
        });
        let keyed = async {
            let seat = shared.session("main", "wren").unwrap();
            while !seat.lock().await.waits_for_a_key() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
            let mut s = seat.lock().await;
            s.access.keys.insert("1".into(), serde_json::json!(newer));
            s.access.epoch = 1;
        };
        let both = async { tokio::join!(run(&shared, &plan, None), keyed).0 };
        let woken = tokio::time::timeout(Duration::from_secs(60), both)
            .await
            .expect("nothing woke the listener");
        assert!(woken.stderr.unwrap().contains("@wren look"));
        shared.stop();
        d.wait().await;
    }

    #[tokio::test]
    async fn an_older_message_wakes_the_listener_of_a_quiet_channel() {
        a_quiet_channel(false).await;
    }

    #[tokio::test]
    async fn a_loss_notice_alone_wakes_the_listener_of_a_quiet_channel() {
        a_quiet_channel(true).await;
    }
}
