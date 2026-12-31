//! Waking a joined seat's harness from outside it, when a message for it arrives: part of
//! src/daemon/wake.ts (seatWakes). The seat's newest record in config.json says which harness
//! and session it is; `wake_path` says how. Ported: a Kimi Code session its Kimi server hosts
//! (POST a prompt to that server), a routine webhook (grok-bot), OpenCode's service, typing into
//! its tmux pane (wake_pane.rs) and Codex's queue (codex_queue.rs). Each wake is a wake.log row.

use crate::agent::{JoinedActivity, WAKE_DELAY, WAKE_GAP};
use crate::claude_bg::Look;
use crate::codex_queue::{Books, Flight, World, key_of, ran_why};
use crate::hooks::config::Config;
use crate::hooks::procs::{Env, System};
use crate::hooks::reach::kimi_server;
use crate::joined_activity::Reads;
use crate::settings::{self, Settings};
use crate::store::Store;
use crate::wake_pane::{Life, Next, PANE_ENDED, Typed, life, older_pane, server_of, untyped};
use kiwi_core::wake::{
    WakeCommand, WakeHarness, WakePath, WakeRecord, WakeVia, typed_in_tmux, wake_argv, wake_key,
    wake_path, wake_prompt, wake_words,
};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

const WAKE_RUN: Duration = Duration::from_secs(60);

pub(crate) fn one_line(text: &str) -> String {
    let words: Vec<&str> = text.split_whitespace().collect();
    kiwi_core::js::slice_to(&words.join(" "), 200).to_string()
}

/// TS seatRecordFor: the seat's newest record in config.json's bindings.
#[cfg(test)]
pub(crate) fn record_for(cfg: &Config, alias: &str, agent: &str) -> Option<Value> {
    cfg.get("bindings")?
        .as_object()?
        .values()
        .flat_map(|v| match v {
            Value::Array(xs) => xs.clone(),
            x => vec![x.clone()],
        })
        .filter(|r| {
            r.get("alias").and_then(Value::as_str) == Some(alias)
                && r.get("as").and_then(Value::as_str) == Some(agent)
        })
        .fold(None, |best: Option<Value>, r| match best {
            Some(b) if when(&b) >= when(&r) => Some(b),
            _ => Some(r),
        })
}

fn when(r: &Value) -> i64 {
    r.get("seen")
        .or_else(|| r.get("at"))
        .and_then(Value::as_i64)
        .unwrap_or(0)
}

pub(crate) type SeatRecords = HashMap<(String, String), Value>;

pub(crate) fn all_records(cfg: &Config) -> impl Iterator<Item = ((String, String), &Value)> {
    let bindings = cfg.get("bindings").and_then(Value::as_object);
    let folders = bindings.into_iter().flat_map(|b| b.values());
    let records = folders.flat_map(|v| match v {
        Value::Array(xs) => xs.as_slice(),
        x => std::slice::from_ref(x),
    });
    records.filter_map(|r| {
        let said = |k: &str| r.get(k).and_then(Value::as_str).map(str::to_owned);
        Some(((said("alias")?, said("as")?), r))
    })
}

pub(crate) fn records_by_seat(cfg: &Config) -> SeatRecords {
    let mut newest = SeatRecords::new();
    all_records(cfg).for_each(|(seat, r)| {
        let seat = newest.entry(seat).or_insert_with(|| r.clone());
        if when(r) > when(seat) {
            *seat = r.clone();
        }
    });
    newest
}

fn daemon_env() -> Env {
    std::env::vars().collect()
}

async fn post(url: &str, headers: &[(&str, &str)], body: &Value) -> Result<(u16, Value), String> {
    let bytes = serde_json::to_vec(body).unwrap_or_default();
    let mut h: Vec<(&str, &str)> = vec![("content-type", "application/json")];
    h.extend_from_slice(headers);
    match crate::session::http::request(url, "POST", &h, Some(&bytes), WAKE_RUN).await {
        Ok(res) => Ok((
            res.status,
            serde_json::from_slice(&res.body).unwrap_or(Value::Null),
        )),
        Err(e) => Err(one_line(&e.why)),
    }
}

fn passes(status: u16) -> bool {
    matches!(status, 408 | 425 | 429 | 500..=599)
}

pub(crate) fn retry_after(tries: u32) -> Duration {
    let minutes = 1u64 << tries.saturating_sub(1).min(5);
    crate::relay::jitter(Duration::from_secs(60 * minutes.min(30)))
}

/// kimi-server.ts promptKimi.
async fn prompt_kimi(origin: &str, token: &str, session: &str, text: &str) -> Typed {
    let url = format!(
        "{origin}/api/v1/sessions/{}/prompts",
        crate::hooks::marks::encode_uri_component(session)
    );
    let auth = format!("Bearer {token}");
    let body = json!({ "content": [{ "type": "text", "text": text }] });
    match post(&url, &[("authorization", auth.as_str())], &body).await {
        Ok((status, b)) if (200..300).contains(&status) && b.get("code") == Some(&json!(0)) => {
            Ok(())
        }
        Ok((status, b)) => untyped(
            format!(
                "Kimi's server answered {status}{}",
                b.get("msg")
                    .and_then(Value::as_str)
                    .map(|m| format!(": {}", kiwi_core::js::slice_to(m, 160)))
                    .unwrap_or_default()
            ),
            passes(status),
        ),
        Err(why) => untyped(format!("Kimi's server unreachable: {why}"), true),
    }
}

/// wake.ts postWake.
async fn post_wake(hook: &Value, alias: &str, agent: &str, unread: usize, prompt: &str) -> Typed {
    let Some(url) = hook.get("url").and_then(Value::as_str) else {
        return untyped("no webhook set", false);
    };
    if !crate::session::http::callable(url) {
        return untyped(
            "Kiwi can't call the saved webhook address: set it again with kiwi wake webhook",
            false,
        );
    }
    let auth = hook.get("authorization").and_then(Value::as_str);
    let headers: Vec<(&str, &str)> = auth.map(|a| vec![("authorization", a)]).unwrap_or_default();
    let body = json!({ "channel": alias, "agent": agent, "unread": unread, "prompt": prompt });
    match post(url, &headers, &body).await {
        Ok((status, _)) if (200..300).contains(&status) => Ok(()),
        Ok((status, _)) => untyped(format!("webhook answered {status}"), passes(status)),
        Err(why) => untyped(format!("webhook unreachable: {why}"), true),
    }
}

fn has_way_with(
    read: &Settings,
    alias: &str,
    agent: &str,
    look: Look,
    env: impl Fn() -> Env,
    store: Option<&Store>,
) -> bool {
    read.record(alias, agent)
        .and_then(|rec| prepared(&read.cfg, rec.clone(), alias, agent, look, env, store))
        .is_some_and(|p| matches!(p.path, WakePath::Command { .. }))
}

#[derive(Clone)]
pub(crate) struct Ways {
    pub reads: Arc<Reads>,
    store: Store,
}

impl Ways {
    pub(crate) fn new(store: Store) -> Ways {
        Ways {
            reads: Arc::default(),
            store,
        }
    }

    pub(crate) fn clock(&self) -> u64 {
        self.store.wait_clock()
    }

    pub(crate) async fn waits(&self, home: &std::path::Path, alias: &str, agent: &str, since: u64) {
        self.store.note_wait(alias, agent, since);
        let (home, seat, name) = (home.to_path_buf(), alias.to_owned(), agent.to_owned());
        let look = move || seat_gone(&home, &seat, &name);
        let gone = crate::codex_queue::in_turn(look).await;
        if gone == Some(true) {
            self.forget(alias, agent);
        }
    }

    pub(crate) fn settled(&self, alias: &str, agent: &str, read_at: u64) {
        self.store.wait_over(alias, agent, read_at);
    }

    pub(crate) fn forget(&self, alias: &str, agent: &str) {
        self.store.drop_waits(alias, Some(agent));
    }

    pub(crate) fn late(&self, home: &std::path::Path, alias: &str, agent: &str) -> bool {
        self.store.wait_due(alias, agent)
            && settings::read(home).is_some_and(|read| {
                has_way_with(
                    &read,
                    alias,
                    agent,
                    Look::Known,
                    daemon_env,
                    Some(&self.store),
                )
            })
    }

    pub(crate) fn take_late(&self, alias: &str, agent: &str) -> bool {
        self.store.take_wait(alias, agent)
    }

    async fn open(&self, home: &std::path::Path, alias: &str, agent: &str) -> bool {
        let store = self.store.clone();
        let (home, seat, name) = (home.to_path_buf(), alias.to_owned(), agent.to_owned());
        crate::codex_queue::in_turn(move || {
            settings::read(&home).is_some_and(|read| {
                has_way_with(&read, &seat, &name, Look::Now, daemon_env, Some(&store))
            })
        })
        .await
        .unwrap_or(false)
    }

    pub(crate) async fn open_or_wait(
        &self,
        runners: &crate::runner_live::Runners,
        home: &std::path::Path,
        alias: &str,
        agent: &str,
        since: u64,
    ) -> bool {
        if self.open(home, alias, agent).await {
            self.store.take_wait(alias, agent);
            return true;
        }
        self.waits(home, alias, agent, since).await;
        let looked = tokio::time::Instant::now();
        starts_reading(runners, alias, agent).await;
        tokio::time::sleep_until(looked + WAKE_DELAY).await;
        if self.open(home, alias, agent).await
            && let Some(shared) = runners.shared()
            && let Ok(agents) = shared.agents.lock()
            && let Some(h) = agents.get(&(alias.to_owned(), agent.to_owned()))
        {
            h.tell(crate::agent::Ctl::Announce);
        }
        false
    }
}

fn seat_gone(home: &std::path::Path, alias: &str, agent: &str) -> bool {
    let Some(read) = settings::read(home) else {
        return false;
    };
    let room = crate::hooks::config::channel(&read.cfg, alias)
        .and_then(|c| c.get("roomId"))
        .and_then(Value::as_str);
    room.is_none_or(|room| {
        let key = crate::session::join::identity_path(home, room, agent);
        matches!(key.try_exists(), Ok(false))
    })
}

async fn starts_reading(runners: &crate::runner_live::Runners, alias: &str, agent: &str) {
    let Some(shared) = runners.shared() else {
        return;
    };
    if !matches!(
        shared.store.cursor_read(&shared.home, alias, agent),
        Ok(None)
    ) {
        return;
    }
    let Some(seat) = shared.session(alias, agent) else {
        return;
    };
    let _ = tokio::time::timeout(crate::codex_queue::UNREAD_CHECK, async {
        seat.lock().await.cursor(&shared.store).await
    })
    .await;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Unread {
    Message(i64),
    Doc(String),
}

/// What a joined seat hasn't read, messages and lines in shared docs, for a wake: nothing
/// once it was ended or stopped. None when that can't be read.
pub(crate) async fn unread(
    runners: &crate::runner_live::Runners,
    home: &std::path::Path,
    alias: &str,
    agent: &str,
) -> Option<Vec<Unread>> {
    let wanted = runners
        .wanted_within(alias, agent, crate::codex_queue::UNREAD_CHECK)
        .await?;
    let (home, alias, agent) = (home.to_path_buf(), alias.to_owned(), agent.to_owned());
    crate::codex_queue::off_thread(move || {
        if let Some(at) = wanted.ended {
            let read = settings::read(&home)?;
            let record = read.record(&alias, &agent);
            if !record.is_some_and(|r| back_since(r, at, &crate::hooks::procs::System)) {
                return Some(vec![]);
            }
        }
        let docs = crate::doc_wakes::DocWakes::new(&home, &alias, &agent).pending();
        let messages = wanted.seqs.into_iter().map(Unread::Message);
        let docs = docs.into_iter().map(|w| Unread::Doc(w.block));
        Some(messages.chain(docs).collect())
    })
    .await
    .flatten()
}

pub(crate) fn is_back(record: &Value, end: &kiwi_core::finished::End, now: i64) -> bool {
    let at = record.get("at").and_then(Value::as_i64).unwrap_or(0);
    !end.is_surely_after(at, now) || record_runs(record, &System)
}

fn back_since(record: &Value, ended: i64, procs: &dyn crate::hooks::procs::Procs) -> bool {
    record.get("at").and_then(Value::as_i64).unwrap_or(0) > ended || record_runs(record, procs)
}

/// Wake a joined seat (no harness the daemon runs) that has `unread` new lines, when its
/// record names a way this port knows. Returns whether it tried.
pub(crate) async fn wake<W: World>(w: &W, books: &Books, unread: Vec<Unread>, cursor: i64) -> bool {
    let (mut flight, mut tries) = (None, 0);
    let (mut unread, mut read_at) = (unread, w.since());
    loop {
        let tried = attempt(w, books, &mut flight, unread, cursor).await;
        if !matches!(tried, Attempt::Failed) {
            tries = 0;
        }
        let mut wait = match tried {
            Attempt::NoWay => return false,
            Attempt::Joined => return true,
            Attempt::Done if flight.as_ref().is_none_or(Flight::lands) => {
                over(w, read_at);
                return true;
            }
            Attempt::Done => WAKE_GAP,
            Attempt::Later(wait) => wait,
            Attempt::Failed => {
                if let Some(store) = w.store() {
                    store.keep_wait(w.alias(), w.agent(), w.since());
                }
                tries += 1;
                let nudged = async {
                    match &flight {
                        Some(f) => f.nudged().await,
                        None => std::future::pending().await,
                    }
                };
                tokio::select! {
                    () = tokio::time::sleep(retry_after(tries)) => {}
                    () = nudged => {}
                }
                Duration::ZERO
            }
        };
        unread = loop {
            tokio::time::sleep(wait).await;
            if !w.current() {
                return true;
            }
            let now = w.store().map_or(0, |s| s.wait_clock());
            let left = w.unread().await;
            if left.is_some() {
                read_at = now;
            }
            match left {
                None => wait = WAKE_GAP,
                Some(left) if !left.is_empty() => break left,
                Some(_) if flight.as_ref().is_none_or(Flight::lands) => {
                    over(w, read_at);
                    return true;
                }
                Some(_) => wait = WAKE_DELAY,
            }
        };
    }
}

fn over<W: World>(w: &W, read_at: u64) {
    if let Some(store) = w.store() {
        store.wait_over(w.alias(), w.agent(), read_at);
    }
}

enum Attempt {
    NoWay,
    Done,
    Joined,
    Later(Duration),
    Failed,
}

async fn attempt<W: World>(
    w: &W,
    books: &Books,
    flight: &mut Option<Flight>,
    unread: Vec<Unread>,
    cursor: i64,
) -> Attempt {
    let (home, alias, agent) = (w.home(), w.alias(), w.agent());
    let key = key_of(w);
    if flight.is_none() {
        *flight = books.take_off(&key);
    }
    if flight.is_none() {
        return Attempt::Joined;
    }
    let count = unread.len();
    let env = w.env();
    let prepared = {
        let (home, alias, agent, env, store) = (
            home.to_path_buf(),
            alias.to_owned(),
            agent.to_owned(),
            env.clone(),
            w.store(),
        );
        crate::codex_queue::off_thread(move || prepare(&home, &alias, &agent, &env, store.as_ref()))
            .await
            .flatten()
    };
    let Some(Prepared {
        record,
        path,
        kimi,
        hook,
    }) = prepared
    else {
        return Attempt::NoWay;
    };
    let WakePath::Command { via, session } = path else {
        return Attempt::NoWay;
    };
    let row = |via: &str, result: &str, why: Option<&str>| {
        crate::wake_log::append(
            home,
            &crate::wake_log::WakeRow {
                at: crate::store::now_ms(),
                alias,
                agent,
                via,
                unread: i64::try_from(count).unwrap_or(i64::MAX),
                result,
                why,
                cursor,
            },
        )
    };
    match tokio::time::timeout(HOLD_CHECK, w.held_away()).await {
        Ok(Some(false)) => {}
        Ok(Some(true)) => return Attempt::NoWay,
        Ok(None) | Err(_) => {
            row(WakeVia::from(via).as_str(), "skipped", Some(HOLDER_UNKNOWN));
            return Attempt::Failed;
        }
    }
    let prompt = wake_prompt(alias, agent);
    let (word, tried) = match via {
        WakeCommand::CodexQueue => {
            *flight = None;
            crate::codex_queue::fire(w, books, &session, &prompt, unread).await;
            return Attempt::Done;
        }
        WakeCommand::KimiServer => {
            let tried = match kimi {
                Some(k) => prompt_kimi(&k.origin, &k.token, &session, &prompt).await,
                None => untyped("Kimi's server for this session is gone", false),
            };
            ("kimi-server", tried)
        }
        WakeCommand::Webhook => (
            "webhook",
            post_wake(
                hook.as_ref().unwrap_or(&Value::Null),
                alias,
                agent,
                count,
                &prompt,
            )
            .await,
        ),
        WakeCommand::OpencodeApi | WakeCommand::TmuxTyping | WakeCommand::ClaudeResume => {
            let word = WakeVia::from(via).as_str();
            let to = format!("{word} {session}");
            if books.waits_to_be_read(&key, &to, &unread, w.now()) {
                return Attempt::Later(WAKE_GAP);
            }
            let ran = |why: Option<String>| match why {
                None => Ok(()),
                Some(why) => untyped(why, false),
            };
            let tried = match via {
                WakeCommand::TmuxTyping => match w.type_in(&record, &prompt).await {
                    Err(e) if e.next == Next::Again => return Attempt::Later(TYPE_RETRY),
                    typed => typed,
                },
                WakeCommand::ClaudeResume => {
                    crate::claude_bg::resume(w, env, &session, &prompt).await
                }
                _ => ran(run_command(w, via, &session, &prompt).await),
            };
            if !w.current() {
                return Attempt::Done;
            }
            if tried.is_ok() {
                books.handed(&key, to, unread, w.now());
            }
            (word, tried)
        }
    };
    match tried {
        Ok(()) => row(word, "ok", None),
        Err(e) => {
            row(word, "failed", Some(&e.why));
            match e.next {
                Next::Again | Next::Unanswered => return Attempt::Failed,
                Next::PaneGone => {
                    if let Some(store) = w.store() {
                        store.note_closed(&record, w.since());
                    }
                    return Attempt::NoWay;
                }
                Next::SessionEnded => return Attempt::NoWay,
                Next::GiveUp => {}
            }
        }
    }
    Attempt::Done
}

async fn run_command<W: World>(
    w: &W,
    via: WakeCommand,
    session: &str,
    prompt: &str,
) -> Option<String> {
    let Some(mut argv) = wake_argv(via, session, prompt) else {
        return Some("command not found on PATH".into());
    };
    match w.exe(&argv[0]).await {
        Ok(exe) => {
            argv[0] = exe;
            ran_why(&w.run(argv, None).await)
        }
        Err(why) => Some(why),
    }
}

const TYPE_RETRY: Duration = Duration::from_secs(10);

const HOLD_CHECK: Duration = Duration::from_secs(5);

pub const HOLDER_UNKNOWN: &str =
    "Kiwi can't tell whether the loop holding this seat still runs, so it doesn't wake it";

struct Prepared {
    record: Value,
    path: WakePath,
    kimi: Option<crate::hooks::reach::KimiServer>,
    hook: Option<Value>,
}

const PANE_CLOSED: &str = "its tmux pane is closed";

fn pane_over(
    record: &Value,
    procs: &dyn crate::hooks::procs::Procs,
    store: Option<&Store>,
) -> Option<String> {
    let closed = store.is_some_and(|s| s.is_closed(record));
    let harness = record.get("harness").and_then(Value::as_str);
    if !typed_in_tmux(harness.and_then(WakeHarness::parse)) || pane_in(record).is_none() {
        return None;
    }
    let started = record.get("started").and_then(Value::as_str);
    let started = started.filter(|s| !s.is_empty());
    if pid_of(record).is_some_and(|pid| life(procs, pid, started) == Life::Ended) {
        return Some(PANE_ENDED.into());
    }
    if server_of(record).is_none() {
        return Some(older_pane());
    }
    closed.then(|| PANE_CLOSED.into())
}

fn pane_in(record: &Value) -> Option<String> {
    let pane = record.get("tmux")?.get("pane")?;
    pane.as_str().map(str::to_string)
}

fn prepare(
    home: &std::path::Path,
    alias: &str,
    agent: &str,
    env: &Env,
    store: Option<&Store>,
) -> Option<Prepared> {
    let read = settings::read(home)?;
    let rec = read.record(alias, agent)?.clone();
    prepared(
        &read.cfg,
        rec,
        alias,
        agent,
        Look::Now,
        || env.clone(),
        store,
    )
}

fn prepared(
    cfg: &Config,
    rec: Value,
    alias: &str,
    agent: &str,
    look: Look,
    env: impl Fn() -> Env,
    store: Option<&Store>,
) -> Option<Prepared> {
    let over = pane_over(&rec, &System, store);
    if !crate::hooks::reach::wake_on(cfg, alias, agent) {
        return None;
    }
    let s = |k: &str| rec.get(k).and_then(Value::as_str).map(str::to_string);
    let harness = s("harness").and_then(|h| WakeHarness::parse(&h));
    let kimi = rec
        .get("pid")
        .and_then(Value::as_u64)
        .and_then(|p| u32::try_from(p).ok())
        .filter(|_| harness == Some(WakeHarness::Kimi))
        .and_then(|p| kimi_server(&env(), p));
    let record = WakeRecord {
        harness,
        session: s("session"),
        harness_session: s("harnessSession"),
        served: kimi.is_some(),
        held: false,
        asleep: crate::claude_bg::asleep(&rec, look, &env, &System),
        tmux_pane: pane_in(&rec).filter(|_| over.is_none()),
    };
    let hook = cfg
        .get("wakeHooks")
        .and_then(|h| h.get(wake_key(alias, agent)))
        .filter(|v| v.is_object())
        .cloned();
    let path = wake_path(Some(&record), false, hook.is_some(), Default::default());
    Some(Prepared {
        record: rec,
        path,
        kimi,
        hook,
    })
}

/// How a joined seat (no harness the daemon runs) is woken now, as `wake` says it (wake.ts
/// pathOf, then pulledPath while one of its listeners runs on this daemon): "wakes via …" or
/// "can't be woken: why".
pub fn joined_how(shared: &crate::Shared, alias: &str, agent: &str) -> String {
    use kiwi_core::wake::via_of;
    let path = joined_path(shared, alias, agent);
    match (&path, via_of(&path)) {
        (_, Some(via)) => format!("wakes via {}", wake_words(via)),
        (WakePath::None { why }, None) => format!("can't be woken: {why}"),
        _ => "can't be woken".into(),
    }
}

pub fn joined_path(shared: &crate::Shared, alias: &str, agent: &str) -> WakePath {
    let read = settings::shown(&shared.home).unwrap_or_default();
    path_in(shared, &read.cfg, read.record(alias, agent), alias, agent)
}

fn path_in(
    shared: &crate::Shared,
    cfg: &Config,
    rec: Option<&Value>,
    alias: &str,
    agent: &str,
) -> WakePath {
    use kiwi_core::wake::{PullSeat, WakeExtensions, pulled_path};
    let attached = shared.held.lock().is_ok_and(|h| {
        h.iter().any(|(_, l)| {
            l.get("kind").and_then(Value::as_str) == Some("listen")
                && l.get("channel").and_then(Value::as_str) == Some(alias)
                && l.get("agent").and_then(Value::as_str) == Some(agent)
        })
    });
    let env = daemon_env();
    let over = rec.and_then(|r| {
        let over = pane_over(r, &System, Some(&shared.store));
        over.filter(|_| r.get("hold").is_none())
    });
    let record = rec.map(|r| {
        let s = |k: &str| r.get(k).and_then(Value::as_str).map(str::to_string);
        let harness = s("harness").and_then(|h| WakeHarness::parse(&h));
        let pid = r
            .get("pid")
            .and_then(Value::as_u64)
            .and_then(|p| u32::try_from(p).ok());
        WakeRecord {
            harness,
            session: s("session"),
            harness_session: s("harnessSession"),
            served: harness == Some(WakeHarness::Kimi)
                && pid.is_some_and(|p| kimi_server(&env, p).is_some()),
            held: r.get("hold").is_some(),
            asleep: crate::claude_bg::asleep(r, Look::Known, &|| env.clone(), &System),
            tmux_pane: pane_in(r).filter(|_| over.is_none()),
        }
    });
    let as_env: serde_json::Map<String, Value> =
        env.iter().map(|(k, v)| (k.clone(), json!(v))).collect();
    let claude_hooks = {
        let dir = crate::loops::claude::claude_dir(&env.clone().into_iter().collect());
        std::fs::read_to_string(dir.join("settings.json")).is_ok_and(|t| t.contains("hook listen"))
    };
    let webhook = cfg
        .get("wakeHooks")
        .and_then(|h| h.get(wake_key(alias, agent)))
        .is_some_and(Value::is_object);
    let ext = WakeExtensions {
        pi: crate::cmds::tools::extra_installed("pi", &as_env),
        mimo: crate::cmds::tools::extra_installed("mimo", &as_env),
    };
    let path = match (wake_path(record.as_ref(), claude_hooks, webhook, ext), over) {
        (WakePath::None { .. }, Some(why)) => WakePath::None { why },
        (path, _) => path,
    };
    let seat = record.as_ref().map(|r| PullSeat {
        harness: r.harness,
        held: r.held,
    });
    pulled_path(&path, seat.as_ref(), attached)
}

pub fn joined_activity(
    shared: &crate::Shared,
    reads: &crate::joined_activity::Reads,
    env: &crate::joined_activity::Env,
    alias: &str,
    agent: &str,
) -> JoinedActivity {
    let run = shared.held.lock().is_ok_and(|h| {
        h.iter().any(|(_, l)| {
            let said = |k: &str| l.get(k).and_then(Value::as_str);
            said("kind") == Some("runner")
                && said("channel") == Some(alias)
                && said("agent") == Some(agent)
        })
    });
    let Some(read) = settings::shown(&shared.home).filter(|_| !run) else {
        return JoinedActivity::Reported;
    };
    JoinedActivity::Read(
        read.record(alias, agent)
            .and_then(|r| reads.now(&shared.home, r, env, &crate::hooks::procs::System)),
    )
}

pub fn joined_reach(
    shared: &crate::Shared,
    alias: &str,
    agent: &str,
    working: bool,
) -> crate::agent::JoinedReach {
    let procs = &crate::hooks::procs::System;
    joined_reach_with(shared, alias, agent, working, procs)
}

fn joined_reach_with(
    shared: &crate::Shared,
    alias: &str,
    agent: &str,
    working: bool,
    procs: &dyn crate::hooks::procs::Procs,
) -> crate::agent::JoinedReach {
    let read = settings::shown(&shared.home).unwrap_or_default();
    let rec = read.record(alias, agent);
    let path = path_in(shared, &read.cfg, rec, alias, agent);
    let via = kiwi_core::wake::via_of(&path)
        .filter(|_| crate::hooks::reach::wake_on(&read.cfg, alias, agent));
    let heard = working || !matches!(path, WakePath::None { .. });
    let session_runs = rec.is_some_and(|r| {
        if pid_of(r).is_some() {
            heard && record_runs(r, procs)
        } else {
            working && writes_without_a_pid(r)
        }
    });
    crate::agent::JoinedReach {
        via,
        session_runs,
        late: false,
    }
}

fn writes_without_a_pid(r: &Value) -> bool {
    let said = |k: &str| r.get(k).and_then(Value::as_str);
    match (said("harness"), said("session")) {
        (Some("grok"), _) => true,
        (Some("codex"), Some(thread)) => {
            let home = crate::loops::codex::codex_home(&std::env::vars().collect());
            crate::codex_queue::writing(&home, thread, crate::store::now_ms())
        }
        _ => false,
    }
}

pub(crate) fn pid_of(r: &Value) -> Option<u32> {
    r.get("pid")
        .and_then(Value::as_u64)
        .and_then(|p| u32::try_from(p).ok())
        .filter(|p| *p > 0)
}

pub(crate) fn record_runs(r: &Value, procs: &dyn crate::hooks::procs::Procs) -> bool {
    let Some(pid) = pid_of(r) else {
        return false;
    };
    if !procs.alive(pid) {
        return false;
    }
    match r
        .get("started")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        Some(started) => procs.start(pid).as_deref() == Some(started),
        None => true,
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::hooks::procs::fake::FakeProcs;
    use std::sync::Mutex;

    fn bound(home: &std::path::Path, record: Value) {
        std::fs::write(
            home.join("config.json"),
            json!({ "channels": {}, "bindings": { "/w": record } }).to_string(),
        )
        .unwrap();
    }

    #[test]
    fn every_way_to_wake_a_joined_seat_counts_as_one() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let kimi = h.join("kimi");
        std::fs::create_dir_all(kimi.join("server/instances")).unwrap();
        std::fs::write(
            kimi.join("server/instances/1.json"),
            json!({ "pid": std::process::id(), "host": "", "port": 9 }).to_string(),
        )
        .unwrap();
        std::fs::write(kimi.join("server.token"), "made-up").unwrap();
        let env: Env = [(
            "KIMI_CODE_HOME".to_string(),
            kimi.to_string_lossy().into_owned(),
        )]
        .into();
        let hook = json!({ wake_key("main", "wren"): { "url": "http://127.0.0.1:9" } });
        let has = |record: Value, hooks: &Value, off: Value| {
            let mut seat = json!({ "alias": "main", "as": "wren", "at": 1 });
            let fields = record.as_object().unwrap().clone();
            seat.as_object_mut().unwrap().extend(fields);
            let config = json!({ "channels": {}, "bindings": { "/w": seat }, "wakeHooks": hooks, "wakeOff": off });
            std::fs::write(h.join("config.json"), config.to_string()).unwrap();
            let read = settings::read(h).unwrap();
            has_way_with(&read, "main", "wren", Look::Now, || env.clone(), None)
        };
        let ways = [
            json!({ "harness": "codex", "session": "t1" }),
            json!({ "harness": "opencode", "session": "s1" }),
            json!({ "harness": "gemini", "tmux": { "pane": "%1", "where": { "server": "1" } } }),
            json!({ "harness": "agy", "tmux": { "pane": "%1", "where": { "server": "1" } } }),
            json!({ "harness": "kimi", "harnessSession": "k1", "pid": std::process::id() }),
            json!({ "harness": "grok-bot" }),
        ];
        for way in ways {
            assert!(has(way.clone(), &hook, json!([])), "{way}");
            assert!(
                !has(way.clone(), &hook, json!([wake_key("main", "wren")])),
                "waking is off: {way}"
            );
        }
        for wayless in [
            json!({}),
            json!({ "harness": "claude", "session": "c1" }),
            json!({ "harness": "gemini" }),
            json!({ "harness": "gemini", "tmux": { "pane": "%1" } }),
            json!({ "harness": "grok-bot" }),
        ] {
            assert!(!has(wayless.clone(), &json!({}), json!([])), "{wayless}");
        }
    }

    fn paned(harness: &str, pid: Value, started: Option<String>) -> Value {
        json!({
            "alias": "main", "as": "gone", "harness": harness, "at": 2,
            "pid": pid, "started": started,
            "tmux": { "socket": "/nonexistent/tmux.sock", "pane": "%1", "where": { "server": "1" } },
        })
    }

    fn this_process() -> (Value, Option<String>) {
        let pid = std::process::id();
        (json!(pid), crate::hooks::procs::start_now(pid))
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_pane_is_a_way_only_while_its_recorded_process_runs() {
        let home = tempfile::tempdir().unwrap();
        let d = crate::Daemon::start(home.path(), crate::Plugins::default())
            .await
            .unwrap();
        let (pid, started) = this_process();
        let earlier = Some("earlier".to_owned());
        for harness in ["agy", "gemini", "deepcode", "mcode"] {
            for (record, way) in [
                (paned(harness, pid.clone(), started.clone()), true),
                (paned(harness, Value::Null, None), true),
                (paned(harness, pid.clone(), earlier.clone()), false),
            ] {
                bound(home.path(), record.clone());
                let read = settings::read(home.path()).unwrap();
                let found = has_way_with(&read, "main", "gone", Look::Now, Env::default, None);
                assert_eq!(found, way, "{record}");
                let said = joined_how(&d.shared, "main", "gone");
                let want = match way {
                    true => "wakes via typing into its tmux pane",
                    false => "can't be woken: the session it ran in has ended",
                };
                assert_eq!(said, want, "{record}");
            }
        }
        d.shared.stop();
        d.wait().await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_closed_pane_is_forgotten_whatever_way_its_agent_joins_anew() {
        let home = tempfile::tempdir().unwrap();
        let d = crate::Daemon::start(home.path(), crate::Plugins::default())
            .await
            .unwrap();
        let store = &d.shared.store;
        let (pid, started) = this_process();
        let closed = paned("agy", pid, started);
        let mut serverless = closed.clone();
        serverless["at"] = json!(3);
        serverless["tmux"].as_object_mut().unwrap().remove("where");
        let mut held = closed.clone();
        held["at"] = json!(3);
        held["hold"] = json!({ "pid": 1 });
        let paneless = json!({ "alias": "main", "as": "gone", "harness": "agy", "at": 3 });
        let webhook = json!({ "alias": "main", "as": "gone", "harness": "grok-bot", "at": 3 });
        for record in [serverless, held, paneless, webhook] {
            for reads_way in [true, false] {
                store.note_closed(&closed, 0);
                bound(home.path(), closed.clone());
                joined_how(&d.shared, "main", "gone");
                assert_eq!(store.closed_panes(), 1);
                bound(home.path(), record.clone());
                if reads_way {
                    prepare(home.path(), "main", "gone", &Env::default(), Some(store));
                } else {
                    joined_how(&d.shared, "main", "gone");
                }
                assert_eq!(store.closed_panes(), 0, "{record}");
            }
        }
        d.shared.stop();
        d.wait().await;
    }

    struct Seats {
        home: tempfile::TempDir,
        config: Value,
        daemon: crate::Daemon,
        sup: Arc<crate::supervised::Supervised>,
    }

    struct Offline;
    impl crate::Dialer for Offline {
        fn dial(&self, _: &crate::relay::SeatKey, _: u64) -> Result<crate::relay::Dial, String> {
            Err("offline".into())
        }
    }

    impl Seats {
        async fn start() -> Seats {
            Seats::with(&[]).await
        }

        async fn with(said: &[&str]) -> Seats {
            Seats::noted(said, &[]).await
        }

        async fn noted(said: &[&str], notes: &[&str]) -> Seats {
            use crate::session::state::tests::{envelope, record, relay_with};
            let home = tempfile::tempdir().unwrap();
            let h = home.path();
            let owner = kiwi_proto::Identity::generate("owner");
            let key = kiwi_proto::crypto::new_channel_key();
            let envs = (1..)
                .zip(said)
                .map(|(seq, body)| envelope(&owner, &key, seq, body))
                .collect();
            let (relay, _) = relay_with(envs, json!([record(&owner, &key, &owner)])).await;
            for name in ["gone", "wayless", "codex"] {
                let id = kiwi_proto::Identity::generate(name);
                crate::session::join::save_identity(h, "ROOM", &id).unwrap();
            }
            let config = json!({
                "channels": { "main": {
                    "roomId": "ROOM", "relay": relay, "ownerPk": owner.pk,
                    "epoch": 0, "keys": { "0": key },
                } },
                "bindings": {
                    "/wayless": { "alias": "main", "as": "wayless", "at": 1 },
                    "/codex": { "alias": "main", "as": "codex", "harness": "codex", "session": "t1", "at": 1 },
                },
            });
            std::fs::write(h.join("config.json"), config.to_string()).unwrap();
            let before = crate::store::Store::open(&crate::paths::store_path(h)).unwrap();
            notes.iter().for_each(|n| before.note_wait("main", n, 0));
            drop(before);
            let daemon = crate::Daemon::start(h, crate::Plugins::default())
                .await
                .unwrap();
            let runners = crate::runner_live::Runners::default();
            let _ = runners
                .shared
                .set(std::sync::Arc::downgrade(&daemon.shared));
            let sup = Arc::new(crate::supervised::Supervised::start(
                h.to_path_buf(),
                daemon.shared.store.clone(),
                runners,
            ));
            for agent in ["gone", "wayless", "codex"] {
                let handle = crate::agent::start(
                    crate::agent::AgentSpec {
                        channel: "main".into(),
                        agent: agent.into(),
                        harness: "none".into(),
                        ..Default::default()
                    },
                    &crate::relay::RelayHub::default(),
                    Arc::new(Offline),
                    sup.clone(),
                );
                let seat = ("main".to_owned(), agent.to_owned());
                daemon.shared.agents.lock().unwrap().insert(seat, handle);
            }
            Seats {
                home,
                config,
                daemon,
                sup,
            }
        }

        fn message_for(&self, agent: &str) {
            self.tell(agent, crate::agent::Ctl::Older);
        }

        fn tell(&self, agent: &str, what: crate::agent::Ctl) {
            let seat = ("main".to_owned(), agent.to_owned());
            assert!(self.daemon.shared.agents.lock().unwrap()[&seat].tell(what));
        }

        fn opened(&self) -> Vec<String> {
            let all = self.daemon.shared.sessions.lock().unwrap();
            all.iter()
                .filter(|(_, seat)| seat.try_lock().is_ok_and(|s| s.has_read()))
                .map(|((_, agent), _)| agent.clone())
                .collect()
        }

        async fn opens(&self, agent: &str) {
            tokio::time::timeout(Duration::from_secs(10), async {
                while !self.opened().iter().any(|a| a == agent) {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("the seat's channel was never read");
        }

        fn cursor(&self, agent: &str) -> Option<i64> {
            let store = &self.daemon.shared.store;
            store.cursor_read(self.home.path(), "main", agent).unwrap()
        }

        async fn end(self) {
            self.daemon.shared.stop();
            self.daemon.wait().await;
        }

        fn saved(&self) -> Vec<String> {
            self.daemon.shared.store.doc_keys("waiting-wakes").unwrap()
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_message_opens_the_channel_only_for_a_seat_that_can_be_woken() {
        let seats = Seats::start().await;
        for agent in ["gone", "wayless", "codex"] {
            seats.message_for(agent);
        }
        seats.opens("codex").await;
        tokio::time::sleep(WAKE_DELAY + Duration::from_millis(500)).await;
        assert_eq!(seats.opened(), ["codex"]);
        seats.end().await;
    }

    pub(crate) async fn webhook() -> (String, Arc<Mutex<Vec<Value>>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/wake", l.local_addr().unwrap());
        let posts = Arc::new(Mutex::new(vec![]));
        let got = posts.clone();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                let mut raw = vec![];
                let mut chunk = [0u8; 4096];
                let body = loop {
                    let n = s.read(&mut chunk).await.unwrap_or(0);
                    raw.extend_from_slice(&chunk[..n]);
                    let text = String::from_utf8_lossy(&raw);
                    let body = text
                        .split_once("\r\n\r\n")
                        .and_then(|(_, b)| serde_json::from_str::<Value>(b).ok());
                    if n == 0 || body.is_some() {
                        break body;
                    }
                };
                got.lock().unwrap().extend(body);
                let _ = s
                    .write_all(
                        b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}",
                    )
                    .await;
            }
        });
        (url, posts)
    }

    impl Seats {
        fn gets_a_way(&mut self, agent: &str, url: &str) {
            self.config["bindings"][format!("/{agent}")] =
                json!({ "alias": "main", "as": agent, "harness": "grok-bot", "at": 2 });
            self.config["wakeHooks"] = json!({ wake_key("main", agent): { "url": url } });
            self.save(&self.config.to_string());
        }

        fn moves_to_a_pane(&mut self, (pid, started): (Value, Option<String>)) {
            self.config["bindings"]["/gone"] = paned("agy", pid, started);
            self.save(&self.config.to_string());
        }

        fn wakes(&self) -> usize {
            std::fs::read_to_string(self.home.path().join("wake.log"))
                .unwrap_or_default()
                .lines()
                .count()
        }

        fn save(&self, config: &str) {
            std::fs::write(self.home.path().join("config.json"), config).unwrap();
        }

        fn reads_to(&self, agent: &str, seq: i64) {
            let store = &self.daemon.shared.store;
            store
                .cursor_write(self.home.path(), "main", agent, seq)
                .unwrap();
        }

        async fn waits(&self, agent: &str) {
            soon("the message was never kept for later", || {
                self.daemon.shared.store.wait_due("main", agent)
            })
            .await;
        }

        fn beacon(&self, agent: &str) {
            self.tell(agent, crate::agent::Ctl::Announce);
        }
    }

    async fn soon(why: &str, done: impl Fn() -> bool) {
        tokio::time::timeout(Duration::from_secs(15), async {
            while !done() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("{why}"));
    }

    async fn woken_once(posts: &Mutex<Vec<Value>>) {
        soon("the seat was never woken", || {
            !posts.lock().unwrap().is_empty()
        })
        .await;
        tokio::time::sleep(WAKE_DELAY + Duration::from_millis(500)).await;
        let posts = posts.lock().unwrap();
        assert_eq!(posts.len(), 1, "{posts:?}");
        assert_eq!(posts[0]["agent"], "gone");
        assert_eq!(posts[0]["unread"], 1);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_seat_that_gets_its_way_while_a_message_comes_is_woken_once() {
        let (url, posts) = webhook().await;
        let mut seats = Seats::with(&["hello", "@gone look"]).await;
        seats.reads_to("gone", 0);
        seats.message_for("gone");
        seats.waits("gone").await;
        assert!(seats.opened().is_empty());
        seats.gets_a_way("gone", &url);
        woken_once(&posts).await;
        seats.end().await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_way_that_comes_late_wakes_once_without_another_message() {
        let (url, posts) = webhook().await;
        let mut seats = Seats::with(&["hello", "@gone look"]).await;
        seats.reads_to("gone", 0);
        seats.message_for("gone");
        seats.waits("gone").await;
        tokio::time::sleep(Duration::from_secs(3)).await;
        seats.beacon("gone");
        assert!(posts.lock().unwrap().is_empty());
        assert!(seats.opened().is_empty());
        seats.gets_a_way("gone", &url);
        seats.beacon("gone");
        seats.beacon("gone");
        woken_once(&posts).await;
        seats.end().await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_message_waits_while_the_pane_is_gone_and_a_new_one_gets_one_wake() {
        let mut seats = Seats::with(&["hello", "@gone look"]).await;
        seats.reads_to("gone", 0);
        let (pid, started) = this_process();
        seats.moves_to_a_pane((pid.clone(), Some("earlier".into())));
        seats.message_for("gone");
        seats.waits("gone").await;
        seats.message_for("gone");
        seats.beacon("gone");
        tokio::time::sleep(WAKE_DELAY + Duration::from_millis(500)).await;
        assert_eq!(seats.wakes(), 0);
        assert!(
            seats.opened().is_empty(),
            "its channel was read for nothing"
        );
        seats.moves_to_a_pane((pid, started));
        seats.beacon("gone");
        soon("the new session was never woken", || seats.wakes() > 0).await;
        tokio::time::sleep(WAKE_DELAY + Duration::from_millis(500)).await;
        assert_eq!(seats.wakes(), 1);
        seats.end().await;
    }

    struct OwnTmux(String);

    impl OwnTmux {
        fn run(&self, args: &[&str]) -> Option<String> {
            let mut tmux = std::process::Command::new("tmux");
            let out = tmux.args(["-u", "-S", &self.0]).args(args).output().ok()?;
            let said = String::from_utf8_lossy(&out.stdout).trim().to_owned();
            out.status.success().then_some(said)
        }
    }

    impl Drop for OwnTmux {
        fn drop(&mut self) {
            self.run(&["kill-server"]);
        }
    }

    fn closed_pane(dir: &std::path::Path) -> Option<(OwnTmux, Value)> {
        let tmux = OwnTmux(dir.join("own.sock").to_string_lossy().into_owned());
        tmux.run(&["-V"])?;
        let facts = ["-d", "-P", "-F", "#{pane_id} #{start_time}", "sleep 60"];
        tmux.run(&[&["new-session"], &facts[..]].concat()).unwrap();
        let said = tmux.run(&[&["new-window"], &facts[..]].concat()).unwrap();
        let (pane, server) = said.split_once(' ').unwrap();
        tmux.run(&["kill-pane", "-t", pane]).unwrap();
        let place = json!({ "socket": tmux.0, "pane": pane, "where": { "server": server, "address": "0:1.0" } });
        Some((tmux, place))
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_missing_tmux_socket_keeps_the_message_and_closes_nothing() {
        let mut seats = Seats::with(&["hello", "@gone look"]).await;
        seats.reads_to("gone", 0);
        seats.moves_to_a_pane(this_process());
        seats.message_for("gone");
        soon("the pane was never tried", || seats.wakes() > 0).await;
        soon("the message was never kept", || !seats.saved().is_empty()).await;
        tokio::time::sleep(WAKE_DELAY + Duration::from_millis(500)).await;
        assert_eq!(seats.wakes(), 1);
        assert_eq!(seats.saved(), [r#"["main","gone"]"#]);
        assert!(!seats.daemon.shared.store.wait_due("main", "gone"));
        assert_eq!(
            joined_how(&seats.daemon.shared, "main", "gone"),
            "wakes via typing into its tmux pane"
        );
        seats.end().await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_pane_recorded_without_its_tmux_server_keeps_the_message_for_a_new_session() {
        let (url, posts) = webhook().await;
        let mut seats = Seats::with(&["hello", "@gone look"]).await;
        seats.reads_to("gone", 0);
        let mut record = paned("agy", this_process().0, this_process().1);
        record["tmux"].as_object_mut().unwrap().remove("where");
        seats.config["bindings"]["/gone"] = record;
        seats.save(&seats.config.to_string());
        seats.message_for("gone");
        seats.waits("gone").await;
        assert_eq!(seats.wakes(), 0);
        assert_eq!(seats.saved(), [r#"["main","gone"]"#]);
        let how = joined_how(&seats.daemon.shared, "main", "gone");
        assert!(
            how.contains("older Kiwi") && how.contains("rejoin"),
            "{how}"
        );
        seats.gets_a_way("gone", &url);
        seats.beacon("gone");
        woken_once(&posts).await;
        seats.end().await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_closed_pane_is_tried_once_and_the_message_waits_for_a_new_session() {
        let (url, posts) = webhook().await;
        let mut seats = Seats::with(&["hello", "@gone look"]).await;
        seats.reads_to("gone", 0);
        let Some((_tmux, place)) = closed_pane(seats.home.path()) else {
            eprintln!("no tmux here: skipped");
            seats.end().await;
            return;
        };
        let mut record = paned("agy", this_process().0, this_process().1);
        record["tmux"] = place;
        seats.config["bindings"]["/gone"] = record;
        seats.save(&seats.config.to_string());
        seats.message_for("gone");
        soon("the closed pane was never tried", || seats.wakes() > 0).await;
        seats.waits("gone").await;
        for _ in 0..3 {
            seats.message_for("gone");
            seats.beacon("gone");
            tokio::time::sleep(WAKE_DELAY + Duration::from_millis(200)).await;
        }
        assert_eq!(seats.wakes(), 1, "a closed pane was tried again");
        assert_eq!(seats.saved(), [r#"["main","gone"]"#]);
        assert_eq!(
            joined_how(&seats.daemon.shared, "main", "gone"),
            "can't be woken: its tmux pane is closed"
        );
        assert_eq!(seats.daemon.shared.store.closed_panes(), 1);
        seats.gets_a_way("gone", &url);
        seats.beacon("gone");
        woken_once(&posts).await;
        assert_eq!(seats.daemon.shared.store.closed_panes(), 0);
        seats.end().await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_config_that_breaks_while_the_channel_is_read_keeps_the_message_for_later() {
        let (url, posts) = webhook().await;
        let mut seats = Seats::with(&["hello", "@gone look"]).await;
        seats.reads_to("gone", 0);
        seats.gets_a_way("gone", &url);
        let seat = seats.daemon.shared.session("main", "gone").unwrap();
        let held = seat.lock().await;
        let before = Arc::strong_count(&seat);
        seats.message_for("gone");
        soon("nobody came to read the channel", || {
            Arc::strong_count(&seat) > before
        })
        .await;
        seats.save("{ half");
        drop(held);
        seats.waits("gone").await;
        assert!(posts.lock().unwrap().is_empty());
        seats.save(&seats.config.to_string());
        seats.beacon("gone");
        woken_once(&posts).await;
        seats.end().await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_way_that_comes_after_a_restart_wakes_once() {
        let (url, posts) = webhook().await;
        let mut seats = Seats::noted(&["hello", "@gone look"], &["gone"]).await;
        seats.reads_to("gone", 0);
        seats.beacon("gone");
        tokio::time::sleep(WAKE_DELAY + Duration::from_millis(500)).await;
        assert!(posts.lock().unwrap().is_empty());
        assert!(seats.opened().is_empty(), "a restart opened a channel");
        assert_eq!(seats.saved(), [r#"["main","gone"]"#]);
        seats.gets_a_way("gone", &url);
        seats.beacon("gone");
        woken_once(&posts).await;
        assert!(seats.saved().is_empty());
        seats.end().await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_first_look_that_takes_too_long_after_a_restart_is_tried_again() {
        let (url, posts) = webhook().await;
        let mut seats = Seats::noted(&["hello", "@gone look"], &["gone"]).await;
        seats.reads_to("gone", 0);
        seats.gets_a_way("gone", &url);
        let seat = seats.daemon.shared.session("main", "gone").unwrap();
        let held = seat.lock().await;
        let before = Arc::strong_count(&seat);
        let harness: &dyn crate::agent::Harness = &*seats.sup;
        for _ in 0..2 {
            assert!(harness.joined_reach("main", "gone", false).late);
        }
        assert!(harness.take_late("main", "gone"));
        assert!(!harness.joined_reach("main", "gone", false).late);
        seats.sup.wake_joined("main".into(), "gone".into());
        soon("nobody came to read the channel", || {
            Arc::strong_count(&seat) > before
        })
        .await;
        assert!(!seats.daemon.shared.store.wait_due("main", "gone"));
        tokio::time::pause();
        tokio::time::advance(crate::codex_queue::UNREAD_CHECK + Duration::from_secs(1)).await;
        tokio::time::resume();
        seats.waits("gone").await;
        assert!(posts.lock().unwrap().is_empty());
        drop(held);
        for _ in 0..2 {
            assert!(harness.joined_reach("main", "gone", false).late);
        }
        assert!(harness.take_late("main", "gone"));
        assert!(!harness.joined_reach("main", "gone", false).late);
        seats.sup.wake_joined("main".into(), "gone".into());
        woken_once(&posts).await;
        assert!(seats.saved().is_empty());
        seats.end().await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_seat_with_nothing_unread_is_not_woken_after_a_restart() {
        let (url, posts) = webhook().await;
        let mut seats = Seats::noted(&["hello", "for nobody"], &["gone"]).await;
        seats.reads_to("gone", 2);
        seats.gets_a_way("gone", &url);
        seats.beacon("gone");
        soon("the seat is still kept for later", || {
            seats.saved().is_empty()
        })
        .await;
        assert!(posts.lock().unwrap().is_empty());
        seats.end().await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn many_seats_that_wait_parse_the_config_once() {
        let home = tempfile::tempdir().unwrap();
        let config =
            json!({ "channels": { "main": { "roomId": "ROOM", "relay": "http://127.0.0.1:9" } } });
        std::fs::write(home.path().join("config.json"), config.to_string()).unwrap();
        let ways = Ways::new(Store::open(&home.path().join("kiwi.db")).unwrap());
        let mut all = tokio::task::JoinSet::new();
        for n in 0..30 {
            let (ways, home) = (ways.clone(), home.path().to_path_buf());
            all.spawn(async move {
                ways.waits(&home, "main", &format!("a{n}"), ways.clock())
                    .await
            });
        }
        while let Some(done) = all.join_next().await {
            done.unwrap();
        }
        assert_eq!(settings::parsed(home.path()), 1);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_seat_that_left_or_ended_keeps_no_note() {
        let seats = Seats::noted(&["hello"], &["gone", "wayless", "codex"]).await;
        let (home, shared) = (seats.home.path(), seats.daemon.shared.clone());
        use crate::session::people::{Forgot, forget_gone, forget_member, seat_here};
        let gone = seat_here(home, "ROOM", "gone");
        forget_member(home, &shared.store, "main", "gone", &gone).unwrap();
        assert_eq!(
            seats.saved(),
            [r#"["main","codex"]"#, r#"["main","wayless"]"#]
        );
        let ways = &seats.sup.ways;
        ways.waits(home, "main", "gone", ways.clock()).await;
        assert!(!shared.store.wait_due("main", "gone"));
        let under_way = ways.clock();
        crate::cmds::run::forget_for_good(&shared, "main", "wayless");
        ways.waits(home, "main", "wayless", under_way).await;
        assert_eq!(seats.saved(), [r#"["main","codex"]"#]);
        let under_way = ways.clock();
        let harness: &dyn crate::agent::Harness = &*seats.sup;
        harness.seat_gone("main", "codex", None);
        ways.waits(home, "main", "codex", under_way).await;
        assert!(seats.saved().is_empty());
        ways.waits(home, "main", "codex", ways.clock()).await;
        assert_eq!(seats.saved(), [r#"["main","codex"]"#]);
        let codex = seat_here(home, "ROOM", "codex");
        let forgot = forget_gone(home, &shared.store, "main", "codex", &codex, true);
        assert!(matches!(forgot, Ok(Forgot::Channel(_))), "{forgot:?}");
        assert!(seats.saved().is_empty());
        seats.end().await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn hooks_are_no_late_way() {
        let mut seats = Seats::start().await;
        seats.message_for("wayless");
        seats.waits("wayless").await;
        seats.config["bindings"]["/wayless"] = json!({ "alias": "main", "as": "wayless", "harness": "claude", "session": "c1", "at": 2 });
        seats.save(&seats.config.to_string());
        seats.beacon("wayless");
        tokio::time::sleep(WAKE_DELAY + Duration::from_millis(500)).await;
        seats.waits("wayless").await;
        assert!(seats.opened().is_empty());
        seats.end().await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_config_that_cannot_be_read_keeps_the_message_for_later() {
        let (url, posts) = webhook().await;
        let mut seats = Seats::with(&["hello", "@gone look"]).await;
        seats.reads_to("gone", 0);
        seats.gets_a_way("gone", &url);
        seats.save("{ half");
        seats.message_for("gone");
        seats.waits("gone").await;
        seats.beacon("gone");
        seats.save(&seats.config.to_string());
        seats.beacon("gone");
        woken_once(&posts).await;
        seats.end().await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_seat_nobody_can_wake_starts_reading_at_the_newest_message() {
        let seats = Seats::with(&["one", "two", "three"]).await;
        seats.reads_to("wayless", 1);
        seats.message_for("gone");
        seats.message_for("wayless");
        soon("the seat never got a place to read from", || {
            seats.cursor("gone").is_some()
        })
        .await;
        seats.waits("wayless").await;
        assert_eq!(seats.cursor("gone"), Some(3));
        assert_eq!(seats.cursor("wayless"), Some(1));
        assert!(seats.opened().is_empty());
        seats.end().await;
    }

    #[test]
    fn a_first_read_position_never_replaces_one_that_is_there() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let store = crate::store::Store::open(&h.join("kiwi.db")).unwrap();
        store.cursor_write(h, "main", "first", 9).unwrap();
        assert_eq!(store.cursor_start(h, "main", "first", 3).unwrap(), 9);
        assert_eq!(store.cursor_start(h, "main", "second", 3).unwrap(), 3);
        store.cursor_write(h, "main", "second", 9).unwrap();
        assert_eq!(store.cursor_start(h, "main", "second", 4).unwrap(), 9);
    }

    #[tokio::test]
    async fn many_seats_that_look_whether_they_can_be_woken_parse_the_config_once() {
        let home = tempfile::tempdir().unwrap();
        let bindings: serde_json::Map<String, Value> = (0..30)
            .map(|n| {
                let seat = json!({ "alias": "main", "as": format!("a{n}"), "harness": "codex", "session": "t1", "at": 1 });
                (format!("/w{n}"), seat)
            })
            .collect();
        let config = json!({ "channels": {}, "bindings": bindings });
        std::fs::write(home.path().join("config.json"), config.to_string()).unwrap();
        let d = crate::Daemon::start(home.path(), crate::Plugins::default())
            .await
            .unwrap();
        let before = settings::parsed(home.path());
        for n in 0..30 {
            let reach = joined_reach(&d.shared, "main", &format!("a{n}"), false);
            assert_eq!(reach.via, Some(WakeVia::CodexQueue));
        }
        assert_eq!((before, settings::parsed(home.path())), (1, 1));
        d.shared.stop();
        d.wait().await;
    }

    #[tokio::test]
    async fn a_message_for_many_seats_parses_the_config_once() {
        let home = tempfile::tempdir().unwrap();
        bound(
            home.path(),
            json!({ "alias": "main", "as": "wren", "at": 1 }),
        );
        let ways = Ways::new(crate::store::Store::memory().unwrap());
        let looks = (0..30).map(|_| {
            let (ways, home) = (ways.clone(), home.path().to_path_buf());
            tokio::spawn(async move { ways.open(&home, "main", "wren").await })
        });
        for look in looks.collect::<Vec<_>>() {
            assert!(!look.await.unwrap());
        }
        assert_eq!(settings::parsed(home.path()), 1);
    }

    #[test]
    fn a_record_runs_while_its_process_lives_and_is_the_same_one() {
        let procs = FakeProcs::default().with(41, 1, "codex");
        assert!(record_runs(&json!({ "pid": 41, "started": "s41" }), &procs));
        assert!(record_runs(&json!({ "pid": 41 }), &procs));
        assert!(!record_runs(
            &json!({ "pid": 41, "started": "earlier" }),
            &procs
        ));
        assert!(!record_runs(
            &json!({ "pid": 42, "started": "s42" }),
            &procs
        ));
        assert!(!record_runs(&json!({}), &procs));
    }

    #[test]
    fn an_ended_seat_is_back_once_bound_again_or_while_its_session_lives() {
        let procs = FakeProcs::default().with(41, 1, "agy");
        assert!(!back_since(&json!({ "at": 5 }), 5, &procs));
        assert!(!back_since(&json!({ "at": 5, "pid": 42 }), 9, &procs));
        assert!(back_since(&json!({ "at": 10 }), 9, &procs));
        assert!(back_since(&json!({ "at": 5, "pid": 41 }), 9, &procs));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_joined_seat_runs_only_while_its_recorded_session_lives_and_has_a_wake_path() {
        let home = tempfile::tempdir().unwrap();
        let d = crate::Daemon::start(home.path(), crate::Plugins::default())
            .await
            .unwrap();
        let live = FakeProcs::default().with(41, 1, "codex");
        let gone = FakeProcs::default();
        let record = json!({ "alias": "main", "as": "wren", "harness": "codex", "session": "t1", "pid": 41, "started": "s41", "at": 1 });
        bound(home.path(), record.clone());
        let reach = joined_reach_with(&d.shared, "main", "wren", false, &live);
        assert_eq!(reach.via, Some(WakeVia::CodexQueue));
        assert!(reach.session_runs);
        assert!(!joined_reach_with(&d.shared, "main", "wren", false, &gone).session_runs);
        let mut sessionless = record;
        sessionless["session"] = Value::Null;
        bound(home.path(), sessionless);
        let reach = joined_reach_with(&d.shared, "main", "wren", false, &live);
        assert_eq!(reach.via, None);
        assert!(!reach.session_runs);
        assert!(joined_reach_with(&d.shared, "main", "wren", true, &live).session_runs);
        assert!(!joined_reach_with(&d.shared, "main", "wren", true, &gone).session_runs);
        d.shared.stop();
        d.wait().await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_seat_with_waking_off_names_no_wake_yet_still_runs_while_its_session_lives() {
        let home = tempfile::tempdir().unwrap();
        let d = crate::Daemon::start(home.path(), crate::Plugins::default())
            .await
            .unwrap();
        let live = FakeProcs::default().with(41, 1, "codex");
        std::fs::write(
            home.path().join("config.json"),
            json!({
                "channels": {},
                "wakeOff": [wake_key("main", "wren")],
                "bindings": { "/w": { "alias": "main", "as": "wren", "harness": "codex", "session": "t1", "pid": 41, "started": "s41", "at": 1 } },
            })
            .to_string(),
        )
        .unwrap();
        let reach = joined_reach_with(&d.shared, "main", "wren", false, &live);
        assert_eq!(reach.via, None);
        assert!(reach.session_runs);
        d.shared.stop();
        d.wait().await;
    }
}
