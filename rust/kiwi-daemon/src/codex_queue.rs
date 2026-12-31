use crate::seat_wake::Unread;
use crate::wake_log::{self, WakeRow};
use crate::wake_pane::Typed;
use kiwi_core::wake::{WakeCommand, wake_argv};
use kiwi_harness::Quiet;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::future::Future;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub const CODEX_QUIET_MS: i64 = 10 * 60_000;
pub const WAKE_TAKE_MS: i64 = 60_000;
pub const WAKE_OUTSTANDING_MS: i64 = 10 * 60_000;
pub const WAKE_RUN: Duration = Duration::from_secs(60);
const RPC_WAIT: Duration = Duration::from_secs(10);
pub const UNREAD_CHECK: Duration = Duration::from_secs(30);
const CHUNK: u64 = 256 * 1024;
const UNTAKEN_WHY_MAX: usize = 300;
const VIA: &str = "codex-queue";

pub fn control_socket(codex_home: &Path) -> PathBuf {
    codex_home
        .join("app-server-control")
        .join("app-server-control.sock")
}

fn state_db_number(name: &str) -> Option<u64> {
    name.strip_prefix("state_")?
        .strip_suffix(".sqlite")
        .filter(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))?
        .parse()
        .ok()
}

pub fn rollout(codex_home: &Path, thread: &str) -> Option<PathBuf> {
    in_threads(
        codex_home,
        thread,
        "SELECT rollout_path FROM threads WHERE id = ?1",
        |path| Some(PathBuf::from(path)).filter(|p| p.exists()),
    )
}

pub(crate) fn writing(codex_home: &Path, thread: &str, now: i64) -> bool {
    rollout(codex_home, thread)
        .and_then(|file| mtime_ms(&file))
        .is_some_and(|at| now - at < CODEX_QUIET_MS)
}

pub(crate) fn in_threads<T>(
    codex_home: &Path,
    thread: &str,
    sql: &str,
    read: impl Fn(String) -> Option<T>,
) -> Option<T> {
    let mut dbs: Vec<(u64, PathBuf)> = std::fs::read_dir(codex_home)
        .ok()?
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            state_db_number(&name).map(|n| (n, e.path()))
        })
        .collect();
    dbs.sort_by_key(|d| std::cmp::Reverse(d.0));
    dbs.into_iter().find_map(|(_, db)| {
        let conn = rusqlite::Connection::open_with_flags(
            &db,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .ok()?;
        read(conn.query_row(sql, [thread], |r| r.get(0)).ok()?)
    })
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LastTurn {
    None,
    Running { at: i64, quiet_for: i64 },
    Done { at: i64 },
    Aborted { at: i64, turn: String },
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum TurnEvent {
    Started(i64),
    Complete(i64),
    Aborted(i64, String),
}

fn turn_event(line: &str) -> Option<TurnEvent> {
    if !line.contains("task_started")
        && !line.contains("task_complete")
        && !line.contains("turn_aborted")
    {
        return None;
    }
    let event: Value = serde_json::from_str(line).ok()?;
    let at = event
        .get("timestamp")
        .and_then(Value::as_str)?
        .parse::<jiff::Timestamp>()
        .ok()?
        .as_millisecond();
    let payload = event.get("payload").filter(|p| p.is_object());
    match payload.and_then(|p| p.get("type")).and_then(Value::as_str) {
        Some("turn_aborted") => Some(TurnEvent::Aborted(
            at,
            payload
                .and_then(|p| p.get("turn_id"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
        )),
        Some("task_complete") => Some(TurnEvent::Complete(at)),
        Some("task_started") => Some(TurnEvent::Started(at)),
        _ => None,
    }
}

fn find_backwards<T>(file: &Path, mut found: impl FnMut(&str) -> Option<T>) -> Option<T> {
    let mut f = std::fs::File::open(file).ok()?;
    let mut end = f.metadata().ok()?.len();
    let mut carry: Vec<u8> = Vec::new();
    while end > 0 {
        let len = end.min(CHUNK);
        let mut buf = vec![0u8; usize::try_from(len).ok()?];
        f.seek(SeekFrom::Start(end - len)).ok()?;
        f.read_exact(&mut buf).ok()?;
        end -= len;
        buf.extend_from_slice(&carry);
        let Some(first) = buf.iter().position(|b| *b == b'\n') else {
            carry = buf;
            continue;
        };
        carry = buf[..first].to_vec();
        let lines = String::from_utf8_lossy(&buf[first + 1..]).into_owned();
        if let Some(t) = lines.split('\n').rev().find_map(&mut found) {
            return Some(t);
        }
    }
    if carry.is_empty() {
        return None;
    }
    found(&String::from_utf8_lossy(&carry))
}

fn mtime_ms(file: &Path) -> Option<i64> {
    let t = std::fs::metadata(file).ok()?.modified().ok()?;
    i64::try_from(t.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis()).ok()
}

pub fn last_turn(rollout: &Path, now: i64) -> LastTurn {
    match find_backwards(rollout, turn_event) {
        None => LastTurn::None,
        Some(TurnEvent::Aborted(at, turn)) => LastTurn::Aborted { at, turn },
        Some(TurnEvent::Complete(at)) => LastTurn::Done { at },
        Some(TurnEvent::Started(at)) => LastTurn::Running {
            at,
            quiet_for: now - mtime_ms(rollout).unwrap_or(now),
        },
    }
}

const TAKES_VALUE: [&str; 18] = [
    "-c",
    "--config",
    "--enable",
    "--disable",
    "--remote",
    "--remote-auth-token-env",
    "-m",
    "--model",
    "--local-provider",
    "-p",
    "--profile",
    "-s",
    "--sandbox",
    "-C",
    "--cd",
    "--add-dir",
    "-a",
    "--ask-for-approval",
];
const FLAGS: [&str; 11] = [
    "--all",
    "--include-non-interactive",
    "--strict-config",
    "--oss",
    "--approve-for-me",
    "--dangerously-bypass-approvals-and-sandbox",
    "--dangerously-bypass-hook-trust",
    "--worktree",
    "--search",
    "--no-alt-screen",
    "--no-daemon",
];

fn glued_short_value(word: &str) -> bool {
    let mut cs = word.chars();
    cs.next() == Some('-') && cs.next().is_some_and(|c| "cmpsCa".contains(c)) && cs.next().is_some()
}

pub fn resumed_session(args: &[String]) -> Option<String> {
    let mut resuming = false;
    let mut i = 0;
    while i < args.len() {
        let word = args[i].as_str();
        if word == "--" {
            return if resuming {
                args.get(i + 1).cloned()
            } else {
                None
            };
        }
        if word.starts_with('-') && word != "-" {
            match word.find('=') {
                Some(eq) if word.starts_with("--") && eq > 0 => {
                    if !TAKES_VALUE.contains(&&word[..eq]) {
                        return None;
                    }
                }
                _ => {
                    if TAKES_VALUE.contains(&word) {
                        i += 1;
                    } else if !glued_short_value(word) && !FLAGS.contains(&word) {
                        return None;
                    }
                }
            }
            i += 1;
            continue;
        }
        if resuming {
            return Some(word.to_owned());
        }
        if word != "resume" {
            return None;
        }
        resuming = true;
        i += 1;
    }
    None
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Restart {
    Restarted { at: i64 },
    Live { at: i64 },
    Unknown { why: String },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Proc {
    pub pid: u32,
    pub ppid: u32,
    pub start: Option<i64>,
    pub args: String,
}

fn base_name(word: &str) -> &str {
    word.rsplit('/').next().unwrap_or(word)
}

fn is_codex(word: &str, bin: Option<&str>) -> bool {
    base_name(word) == "codex" || bin.is_some_and(|b| word == b)
}

fn runs_codex(p: &Proc, bin: Option<&str>) -> bool {
    p.args.split_whitespace().take(2).any(|w| is_codex(w, bin))
}

fn unknown(why: &str) -> Restart {
    Restart::Unknown { why: why.into() }
}

pub fn window_restart_of(
    pane_pid: Option<u32>,
    procs: &[Proc],
    argv_of: &dyn Fn(u32) -> Option<Vec<String>>,
    bin: Option<&str>,
    thread: &str,
    aborted_at: i64,
) -> Restart {
    let Some(pane_pid) = pane_pid.filter(|p| *p > 1) else {
        return unknown("its tmux window is gone");
    };
    let mut in_pane = std::collections::HashSet::from([pane_pid]);
    let mut grew = true;
    while grew {
        grew = false;
        for p in procs {
            if !in_pane.contains(&p.pid) && in_pane.contains(&p.ppid) {
                in_pane.insert(p.pid);
                grew = true;
            }
        }
    }
    let codexes: Vec<&Proc> = procs
        .iter()
        .filter(|p| in_pane.contains(&p.pid) && runs_codex(p, bin))
        .collect();
    if codexes.is_empty() {
        return unknown("no Codex runs in its tmux window");
    }
    let argvs: Vec<(&Proc, Vec<String>)> = codexes
        .iter()
        .filter_map(|p| argv_of(p.pid).map(|a| (*p, a)))
        .collect();
    if argvs.len() < codexes.len() {
        return unknown(
            "the exact command line of the Codex in its tmux window can't be read here",
        );
    }
    let starts: Vec<Option<i64>> = argvs
        .iter()
        .filter(|(_, argv)| {
            argv.iter()
                .take(2)
                .position(|w| is_codex(w, bin))
                .is_some_and(|at| resumed_session(&argv[at + 1..]).as_deref() == Some(thread))
        })
        .map(|(p, _)| p.start)
        .collect();
    if starts.is_empty() {
        return unknown("no Codex in its tmux window was started as codex resume of this thread");
    }
    let Some(started) = starts.iter().copied().collect::<Option<Vec<i64>>>() else {
        return unknown("its Codex process's start time can't be read");
    };
    let Some(started) = started.into_iter().min() else {
        return unknown("its Codex process's start time can't be read");
    };
    if started.div_euclid(1000) > aborted_at.div_euclid(1000) {
        Restart::Restarted { at: started }
    } else {
        Restart::Live { at: started }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Ran {
    Exited { code: i32, err: String },
    Late(Duration),
    NotStarted(String),
}

pub(crate) fn ran_why(ran: &Ran) -> Option<String> {
    match ran {
        Ran::Exited { code: 0, .. } => None,
        Ran::Exited { code, err } => {
            let err = crate::seat_wake::one_line(err);
            Some(if err.is_empty() {
                format!("exit {code}")
            } else {
                format!("exit {code}: {err}")
            })
        }
        Ran::Late(limit) => Some(format!("no answer in {} s", limit.as_secs_f64())),
        Ran::NotStarted(e) => Some(format!(
            "could not start: {}",
            crate::seat_wake::one_line(e)
        )),
    }
}

pub(crate) trait Rpc {
    fn call(
        &mut self,
        method: &str,
        params: Value,
    ) -> impl Future<Output = Result<Value, String>> + Send;
}

pub(crate) trait World: Clone + Send + Sync + 'static {
    type Conn: Rpc + Send;
    fn home(&self) -> &Path;
    fn alias(&self) -> &str;
    fn agent(&self) -> &str;
    fn env(&self) -> crate::hooks::procs::Env;
    fn now(&self) -> i64;
    fn take_ms(&self) -> i64;
    fn current(&self) -> bool;
    fn store(&self) -> Option<crate::store::Store>;
    fn since(&self) -> u64;
    fn record(&self) -> impl Future<Output = Option<Value>> + Send;
    fn unread(&self) -> impl Future<Output = Option<Vec<Unread>>> + Send;
    fn exe(&self, cmd: &str) -> impl Future<Output = Result<String, String>> + Send;
    fn run(&self, argv: Vec<String>, cwd: Option<PathBuf>) -> impl Future<Output = Ran> + Send;
    fn rollout(&self, thread: &str) -> impl Future<Output = Option<PathBuf>> + Send;
    fn last_turn(&self, rollout: &Path) -> impl Future<Output = LastTurn> + Send;
    fn window_restart(
        &self,
        record: &Value,
        thread: &str,
        aborted_at: i64,
    ) -> impl Future<Output = Restart> + Send;
    fn app_server(&self) -> impl Future<Output = Result<Self::Conn, String>> + Send;
    fn untaken(&self, why: Option<&str>) -> bool;
    fn held_away(&self) -> impl Future<Output = Option<bool>> + Send;
    fn type_in(&self, record: &Value, prompt: &str) -> impl Future<Output = Typed> + Send;
}

#[derive(Clone, Debug)]
struct Outstanding {
    unread: Vec<Unread>,
    to: String,
    at: i64,
}

impl Outstanding {
    fn covers(&self, to: &str, unread: &[Unread], now: i64) -> bool {
        self.to == to
            && now - self.at < WAKE_OUTSTANDING_MS
            && self.unread.iter().all(|u| unread.contains(u))
    }
}

#[derive(Default)]
struct Book {
    waking: bool,
    flight: Option<Arc<Aloft>>,
    outstanding: Option<Outstanding>,
    taking: Option<tokio::task::AbortHandle>,
}

#[derive(Clone, Default)]
pub struct Books(Arc<Mutex<HashMap<String, Book>>>);

impl Books {
    pub fn forget(&self, alias: &str, agent: &str) {
        let gone = self
            .0
            .lock()
            .ok()
            .and_then(|mut b| b.remove(&kiwi_core::wake::wake_key(alias, agent)));
        if let Some(t) = gone.and_then(|b| b.taking) {
            t.abort();
        }
    }

    fn with<T>(&self, key: &str, f: impl FnOnce(&mut Book) -> T) -> Option<T> {
        let mut books = self.0.lock().ok()?;
        Some(f(books.entry(key.to_owned()).or_default()))
    }

    pub(crate) fn take_off(&self, key: &str) -> Option<Flight> {
        self.with(key, |b| {
            if let Some(aloft) = &b.flight {
                if let Ok(mut again) = aloft.again.lock() {
                    *again = true;
                }
                aloft.nudge.notify_one();
                return None;
            }
            let aloft = Arc::new(Aloft::default());
            b.flight = Some(aloft.clone());
            Some(Flight {
                books: self.clone(),
                key: key.to_owned(),
                aloft,
            })
        })
        .flatten()
    }

    pub(crate) fn waits_to_be_read(
        &self,
        key: &str,
        to: &str,
        unread: &[Unread],
        now: i64,
    ) -> bool {
        self.with(key, |b| {
            let waits = b
                .outstanding
                .as_ref()
                .is_some_and(|p| p.covers(to, unread, now));
            if !waits {
                b.outstanding = None;
            }
            waits
        })
        .unwrap_or(false)
    }

    pub(crate) fn handed(&self, key: &str, to: String, unread: Vec<Unread>, at: i64) {
        self.with(key, |b| {
            b.outstanding = Some(Outstanding { unread, to, at })
        });
    }
}

#[derive(Default)]
struct Aloft {
    again: Mutex<bool>,
    nudge: tokio::sync::Notify,
}

impl Aloft {
    fn asked_again(&self) -> bool {
        self.again
            .lock()
            .is_ok_and(|mut again| std::mem::take(&mut *again))
    }
}

pub(crate) struct Flight {
    books: Books,
    key: String,
    aloft: Arc<Aloft>,
}

impl Flight {
    pub(crate) fn lands(&self) -> bool {
        let Ok(mut books) = self.books.0.lock() else {
            return true;
        };
        if self.aloft.asked_again() {
            return false;
        }
        self.leave(&mut books);
        true
    }

    pub(crate) async fn nudged(&self) {
        while !self.aloft.asked_again() {
            self.aloft.nudge.notified().await;
        }
    }

    fn leave(&self, books: &mut HashMap<String, Book>) {
        if let Some(b) = books.get_mut(&self.key)
            && b.flight
                .as_ref()
                .is_some_and(|f| Arc::ptr_eq(f, &self.aloft))
        {
            b.flight = None;
        }
    }
}

impl Drop for Flight {
    fn drop(&mut self) {
        if let Ok(mut books) = self.books.0.lock() {
            self.leave(&mut books);
        }
    }
}

pub(crate) fn key_of<W: World>(w: &W) -> String {
    kiwi_core::wake::wake_key(w.alias(), w.agent())
}

fn log<W: World>(w: &W, unread: usize, result: &str, why: Option<&str>) {
    wake_log::append(
        w.home(),
        &WakeRow {
            at: w.now(),
            alias: w.alias(),
            agent: w.agent(),
            via: VIA,
            unread: i64::try_from(unread).unwrap_or(i64::MAX),
            result,
            why,
            cursor: 0,
        },
    );
}

fn utc(at: i64) -> String {
    let iso = kiwi_core::shown::iso_ms(at).unwrap_or_default();
    format!("{} UTC", iso.get(11..16).unwrap_or_default())
}

fn rejoin_hint<W: World>(w: &W) -> String {
    format!(
        "run `kiwi -c {} --as {} join` in the Codex session you use now, so Kiwi wakes that one",
        w.alias(),
        w.agent()
    )
}

pub(crate) async fn fire<W: World>(
    w: &W,
    books: &Books,
    session: &str,
    prompt: &str,
    unread: Vec<Unread>,
) {
    let key = key_of(w);
    let count = unread.len();
    let to = format!("{VIA} {session}");
    let now = w.now();
    let busy = books.with(&key, |b| {
        if b.waking {
            return Some("a wake for this seat is still running".to_owned());
        }
        if let Some(p) = &b.outstanding {
            if p.covers(&to, &unread, now) {
                return Some(format!(
                    "Kiwi queued a wake for thread {session} at {} for these messages and waits for a turn to read them",
                    utc(p.at)
                ));
            }
        }
        b.outstanding = None;
        b.waking = true;
        None
    });
    match busy {
        Some(Some(why)) => return log(w, count, "skipped", Some(&why)),
        Some(None) => {}
        None => {
            return log(
                w,
                count,
                "failed",
                Some("Kiwi's wake bookkeeping can't be read"),
            );
        }
    }
    let why = match (
        wake_argv(WakeCommand::CodexQueue, session, prompt),
        w.exe("codex").await,
    ) {
        (None, _) => Some("command not found on PATH".to_owned()),
        (Some(_), Err(why)) => Some(why),
        (Some(mut argv), Ok(exe)) => {
            argv[0] = exe;
            ran_why(&w.run(argv, None).await)
        }
    };
    let at = w.now();
    books.with(&key, |b| {
        b.waking = false;
        if why.is_none() {
            b.outstanding = Some(Outstanding {
                unread: unread.clone(),
                to,
                at,
            });
        }
    });
    log(
        w,
        count,
        if why.is_none() { "ok" } else { "failed" },
        why.as_deref(),
    );
    if why.is_none() {
        watch(
            w,
            books,
            Taking {
                thread: session.to_owned(),
                unread,
                at,
                resumed: false,
            },
        );
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Taking {
    pub thread: String,
    pub unread: Vec<Unread>,
    pub at: i64,
    pub resumed: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Take {
    Settled,
    Again(Taking),
}

pub(crate) fn watch<W: World>(w: &W, books: &Books, t: Taking) {
    let world = w.clone();
    let task = tokio::spawn(async move {
        let mut t = t;
        loop {
            let wait = u64::try_from(world.take_ms()).unwrap_or(0);
            tokio::time::sleep(Duration::from_millis(wait)).await;
            match check_take(&world, t).await {
                Take::Settled => return,
                Take::Again(next) => t = next,
            }
        }
    });
    let old = books.with(&key_of(w), |b| b.taking.replace(task.abort_handle()));
    if let Some(Some(old)) = old {
        old.abort();
    }
}

fn set_untaken<W: World>(w: &W, t: &Taking, why: Option<String>) {
    let text = why.map(|s| kiwi_core::js::slice_to(&s, UNTAKEN_WHY_MAX).to_owned());
    if w.untaken(text.as_deref()) && text.is_some() {
        log(w, t.unread.len(), "failed", text.as_deref());
    }
}

async fn bound<W: World>(w: &W, thread: &str) -> Option<Value> {
    w.record().await.filter(|r| {
        r.get("harness").and_then(Value::as_str) == Some("codex")
            && r.get("session").and_then(Value::as_str) == Some(thread)
    })
}

enum Left {
    Unknown,
    Read,
    Owed,
}

async fn left<W: World>(w: &W, t: &Taking) -> Left {
    match w.unread().await {
        None => Left::Unknown,
        Some(now) if t.unread.iter().any(|u| now.contains(u)) => Left::Owed,
        Some(_) => Left::Read,
    }
}

pub(crate) async fn check_take<W: World>(w: &W, t: Taking) -> Take {
    if !w.current() {
        return Take::Settled;
    }
    let Some(record) = bound(w, &t.thread).await else {
        set_untaken(w, &t, None);
        return Take::Settled;
    };
    match left(w, &t).await {
        Left::Unknown => return Take::Again(t),
        Left::Read => {
            set_untaken(w, &t, None);
            return Take::Settled;
        }
        Left::Owed => {}
    }
    let thread = t.thread.clone();
    let Some(rollout) = w.rollout(&thread).await else {
        set_untaken(
            w,
            &t,
            Some(format!(
                "Codex took the wake but has no record of thread {thread}: {}",
                rejoin_hint(w)
            )),
        );
        return Take::Again(t);
    };
    let now = w.now();
    let last = w.last_turn(&rollout).await;
    let (aborted_at, turn) = match last {
        LastTurn::Running { quiet_for, .. } if quiet_for < CODEX_QUIET_MS => {
            set_untaken(w, &t, None);
            return Take::Again(t);
        }
        LastTurn::Running { at, quiet_for } => {
            let turn = if at < t.at {
                format!(
                    "the wake is queued behind thread {thread}'s turn that started at {}, before the wake, and is still running",
                    utc(at)
                )
            } else {
                format!(
                    "a turn on thread {thread} started at {}, after the wake, but hasn't read it yet",
                    utc(at)
                )
            };
            set_untaken(
                w,
                &t,
                Some(format!(
                    "{turn}; nothing written to it since {}: if the session moved to another thread, {}",
                    utc(now - quiet_for),
                    rejoin_hint(w)
                )),
            );
            return Take::Again(t);
        }
        LastTurn::Done { at } if now - at < w.take_ms() => return Take::Again(t),
        LastTurn::Done { .. } | LastTurn::None => {
            set_untaken(
                w,
                &t,
                Some(format!(
                    "Codex queued the wake for thread {thread} but no turn read it in {} s: if the session moved to another thread, {}",
                    (w.take_ms() + 500).div_euclid(1000),
                    rejoin_hint(w)
                )),
            );
            return Take::Again(t);
        }
        LastTurn::Aborted { at, turn } => (at, turn),
    };
    match w.window_restart(&record, &thread, aborted_at).await {
        Restart::Live { .. } => {
            set_untaken(
                w,
                &t,
                Some(format!(
                    "paused by you: the turn was interrupted at {} in the running session, so Codex holds its queue until you type in its window",
                    utc(aborted_at)
                )),
            );
            Take::Again(t)
        }
        Restart::Unknown { why } => {
            set_untaken(
                w,
                &t,
                Some(format!(
                    "paused: Codex holds thread {thread}'s queue since its turn was interrupted at {}, and Kiwi can't tell if the session restarted since ({why}); type in its window to continue",
                    utc(aborted_at)
                )),
            );
            Take::Again(t)
        }
        Restart::Restarted { .. } if t.resumed => {
            set_untaken(
                w,
                &t,
                Some(format!(
                    "Kiwi resumed thread {thread}'s paused queue, but no turn has read the wake yet; type in its window to continue"
                )),
            );
            Take::Again(t)
        }
        Restart::Restarted { .. } => resume_paused(w, t, &rollout, aborted_at, &turn).await,
    }
}

enum Owed {
    Yes { restarted_at: i64 },
    Settled,
    Not,
}

async fn still_owed<W: World>(
    w: &W,
    t: &Taking,
    rollout: &Path,
    aborted_at: i64,
    turn: &str,
) -> Owed {
    let owed = left(w, t).await;
    if !w.current() {
        return Owed::Not;
    }
    let Some(now) = bound(w, &t.thread).await else {
        return Owed::Settled;
    };
    match owed {
        Left::Unknown => return Owed::Not,
        Left::Read => return Owed::Settled,
        Left::Owed => {}
    }
    match w.last_turn(rollout).await {
        LastTurn::Aborted { turn: now_turn, .. } if now_turn == turn => {}
        _ => return Owed::Not,
    }
    match w.window_restart(&now, &t.thread, aborted_at).await {
        Restart::Restarted { at } => Owed::Yes { restarted_at: at },
        _ => Owed::Not,
    }
}

enum QueueStart {
    Started { restarted_at: i64 },
    Abandoned { settled: bool },
    Failed { why: String },
}

async fn start_queue<W: World>(
    w: &W,
    t: &Taking,
    rollout: &Path,
    aborted_at: i64,
    turn: &str,
) -> QueueStart {
    let mut conn = match w.app_server().await {
        Ok(c) => c,
        Err(why) => return QueueStart::Failed { why },
    };
    let thread = t.thread.as_str();
    match still_owed(w, t, rollout, aborted_at, turn).await {
        Owed::Yes { .. } => {}
        Owed::Settled => return QueueStart::Abandoned { settled: true },
        Owed::Not => return QueueStart::Abandoned { settled: false },
    }
    if let Err(e) = conn
        .call("thread/resume", json!({ "threadId": thread }))
        .await
    {
        return QueueStart::Failed {
            why: format!("Codex couldn't resume thread {thread}: {e}"),
        };
    }
    let restarted_at = match still_owed(w, t, rollout, aborted_at, turn).await {
        Owed::Yes { restarted_at } => restarted_at,
        Owed::Settled => return QueueStart::Abandoned { settled: true },
        Owed::Not => return QueueStart::Abandoned { settled: false },
    };
    match conn
        .call("thread/queue/start", json!({ "threadId": thread }))
        .await
    {
        Ok(_) => QueueStart::Started { restarted_at },
        Err(e) if queue_already_running(&e) => QueueStart::Started { restarted_at },
        Err(e) => QueueStart::Failed {
            why: format!("Codex couldn't start thread {thread}'s queue: {e}"),
        },
    }
}

fn queue_already_running(error: &str) -> bool {
    let e = error.to_lowercase();
    e.contains("active or pending turn") || e.contains("queue is empty")
}

async fn resume_paused<W: World>(
    w: &W,
    t: Taking,
    rollout: &Path,
    aborted_at: i64,
    turn: &str,
) -> Take {
    let started = start_queue(w, &t, rollout, aborted_at, turn).await;
    let (result, why) = match &started {
        QueueStart::Abandoned { settled: true } => {
            set_untaken(w, &t, None);
            return Take::Settled;
        }
        QueueStart::Abandoned { settled: false } => return Take::Again(t),
        QueueStart::Started { restarted_at } => (
            "ok",
            format!(
                "resumed Codex's paused queue: the session restarted at {}, after its turn was interrupted at {}",
                utc(*restarted_at),
                utc(aborted_at)
            ),
        ),
        QueueStart::Failed { why } => ("failed", why.clone()),
    };
    log(w, t.unread.len(), result, Some(&why));
    if let QueueStart::Failed { why } = started {
        set_untaken(
            w,
            &t,
            Some(format!(
                "Codex paused thread {}'s queue when its turn was interrupted at {}, and resuming it failed: {why}",
                t.thread,
                utc(aborted_at)
            )),
        );
        return Take::Again(t);
    }
    set_untaken(w, &t, None);
    Take::Again(Taking { resumed: true, ..t })
}

#[derive(Clone)]
pub struct Live {
    home: PathBuf,
    alias: String,
    agent: String,
    runners: crate::runner_live::Runners,
    env: crate::hooks::procs::Env,
    seat: Option<Arc<Mutex<crate::agent::AgentState>>>,
    run_limit: Duration,
    since: u64,
}

impl Live {
    pub fn new(
        home: &Path,
        alias: &str,
        agent: &str,
        runners: crate::runner_live::Runners,
        env: crate::hooks::procs::Env,
        run_limit: Duration,
    ) -> Live {
        let seat = runners
            .shared()
            .and_then(|s| s.agent(alias, agent))
            .map(|h| h.state.clone());
        Live {
            home: home.to_path_buf(),
            alias: alias.to_owned(),
            agent: agent.to_owned(),
            runners,
            env,
            seat,
            run_limit,
            since: 0,
        }
    }

    pub(crate) fn began(self, since: u64) -> Live {
        Live { since, ..self }
    }

    fn codex_home(&self) -> PathBuf {
        crate::loops::codex::codex_home(&self.env.clone().into_iter().collect())
    }

    fn handle(&self) -> Option<crate::agent::AgentHandle> {
        let h = self.runners.shared()?.agent(&self.alias, &self.agent)?;
        let seat = self.seat.as_ref()?;
        Arc::ptr_eq(&h.state, seat).then_some(h)
    }
}

const PROBE_WAIT: Duration = Duration::from_secs(5);

pub const OFF_THREAD_WAIT: Duration = Duration::from_secs(30);

pub(crate) async fn off_thread<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> Option<T> {
    tokio::time::timeout(OFF_THREAD_WAIT, tokio::task::spawn_blocking(work))
        .await
        .ok()?
        .ok()
}

pub(crate) const LOOKS_AT_ONCE: usize = 8;
pub(crate) static LOOKS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(LOOKS_AT_ONCE);

pub(crate) async fn in_turn<T: Send + 'static>(
    look: impl FnOnce() -> T + Send + 'static,
) -> Option<T> {
    in_turn_of(&LOOKS, look).await
}

pub(crate) async fn in_turn_of<T: Send + 'static>(
    looks: &tokio::sync::Semaphore,
    look: impl FnOnce() -> T + Send + 'static,
) -> Option<T> {
    let turn = looks.acquire().await;
    let seen = off_thread(look).await;
    drop(turn);
    seen
}

pub(crate) async fn on_blocking_pool<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|e| e.to_string())
}

enum Ended {
    Done(std::process::Output),
    Late,
    NotStarted(String),
}

fn spawn_child(mut cmd: tokio::process::Command) -> std::io::Result<tokio::process::Child> {
    cmd.spawn()
}

async fn finish<S>(mut cmd: tokio::process::Command, limit: Duration, spawn: S) -> Ended
where
    S: FnOnce(tokio::process::Command) -> std::io::Result<tokio::process::Child> + Send + 'static,
{
    cmd.kill_on_drop(true);
    let work = async move {
        match tokio::task::spawn_blocking(move || spawn(cmd)).await {
            Ok(Ok(child)) => child.wait_with_output().await.map_err(|e| e.to_string()),
            Ok(Err(e)) => Err(e.to_string()),
            Err(e) => Err(e.to_string()),
        }
    };
    match tokio::time::timeout(limit, work).await {
        Ok(Ok(out)) => Ended::Done(out),
        Ok(Err(e)) => Ended::NotStarted(e),
        Err(_) => Ended::Late,
    }
}

async fn run_argv<S>(argv: Vec<String>, cwd: Option<PathBuf>, limit: Duration, spawn: S) -> Ran
where
    S: FnOnce(tokio::process::Command) -> std::io::Result<tokio::process::Child> + Send + 'static,
{
    let Some((exe, rest)) = argv.split_first() else {
        return Ran::NotStarted("no command".into());
    };
    let mut cmd = tokio::process::Command::new(exe);
    cmd.quiet();
    cmd.args(rest)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped());
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    match finish(cmd, limit, spawn).await {
        Ended::Done(out) => Ran::Exited {
            code: exit_code(out.status),
            err: String::from_utf8_lossy(&out.stderr).into_owned(),
        },
        Ended::NotStarted(e) => Ran::NotStarted(e),
        Ended::Late => Ran::Late(limit),
    }
}

pub(crate) async fn probe(program: &str, args: &[&str], env: &[(&str, &str)]) -> Option<String> {
    let mut cmd = tokio::process::Command::new(program);
    cmd.quiet();
    cmd.args(args)
        .envs(env.iter().copied())
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    match finish(cmd, PROBE_WAIT, spawn_child).await {
        Ended::Done(out) => out
            .status
            .success()
            .then(|| String::from_utf8_lossy(&out.stdout).into_owned()),
        Ended::Late | Ended::NotStarted(_) => None,
    }
}

fn record_in(home: &Path, alias: &str, agent: &str) -> Option<Value> {
    crate::settings::read(home)?.record(alias, agent).cloned()
}

fn held_away_in(
    home: &Path,
    env: &crate::hooks::procs::Env,
    alias: &str,
    agent: &str,
) -> Option<bool> {
    let settings = crate::settings::read(home)?;
    Some(crate::hooks::seats::held_away_now(
        home,
        env,
        &settings.cfg,
        alias,
        agent,
    ))
}

fn exe_for(
    home: &Path,
    alias: &str,
    agent: &str,
    env: &crate::hooks::procs::Env,
    cmd: &str,
) -> Result<String, String> {
    let record = record_in(home, alias, agent);
    let field = |k: &str| {
        record
            .as_ref()
            .and_then(|r| r.get(k))
            .and_then(Value::as_str)
            .map(str::to_owned)
    };
    let own_seat = field("harness").as_deref() == Some(cmd);
    if let Some(bin) = field("bin").filter(|_| own_seat) {
        return if crate::hooks::seats::runnable(Path::new(&bin)) {
            Ok(bin)
        } else {
            Err(format!(
                "{cmd} pinned at {bin} is gone; join again from the harness to pin it anew"
            ))
        };
    }
    let Some(found) = crate::hooks::seats::on_path(env, cmd) else {
        return Err(format!("{cmd} not found on PATH"));
    };
    if own_seat {
        pin_seat_bin(home, alias, agent, field("session").as_deref(), &found);
    }
    Ok(found)
}

fn pin_seat_bin(home: &Path, alias: &str, agent: &str, session: Option<&str>, bin: &str) {
    let _ = crate::hooks::config::update(home, |cfg| {
        let Some(bindings) = cfg.get_mut("bindings").and_then(Value::as_object_mut) else {
            return;
        };
        for binding in bindings.values_mut() {
            let seats: Vec<&mut Value> = match binding {
                Value::Array(xs) => xs.iter_mut().collect(),
                x => vec![x],
            };
            for seat in seats {
                let Some(b) = seat.as_object_mut() else {
                    continue;
                };
                let pins = b.get("alias").and_then(Value::as_str) == Some(alias)
                    && b.get("as").and_then(Value::as_str) == Some(agent)
                    && b.get("session").and_then(Value::as_str) == session
                    && !b.contains_key("bin");
                if pins {
                    b.insert("bin".into(), json!(bin));
                }
            }
        }
    });
}

fn exit_code(status: std::process::ExitStatus) -> i32 {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(sig) = status.signal() {
            return 128 + sig;
        }
    }
    status.code().unwrap_or(1)
}

fn utc_start(words: &str) -> Option<i64> {
    let t = jiff::fmt::strtime::parse("%a %b %d %H:%M:%S %Y", words).ok()?;
    let dt = t.to_datetime().ok()?;
    Some(
        dt.to_zoned(jiff::tz::TimeZone::UTC)
            .ok()?
            .timestamp()
            .as_millisecond(),
    )
}

fn proc_line(line: &str) -> Option<Proc> {
    let mut w = line.split_whitespace();
    let pid = w.next()?.parse().ok()?;
    let ppid = w.next()?.parse().ok()?;
    let start: Vec<&str> = w.by_ref().take(5).collect();
    if start.len() < 5 {
        return None;
    }
    Some(Proc {
        pid,
        ppid,
        start: utc_start(&start.join(" ")),
        args: w.collect::<Vec<_>>().join(" "),
    })
}

fn exact_argv(pid: u32) -> Option<Vec<String>> {
    let raw = std::fs::read(format!("/proc/{pid}/cmdline")).ok()?;
    let text = String::from_utf8_lossy(&raw);
    let mut argv: Vec<String> = text.split('\0').map(str::to_owned).collect();
    if argv.last().is_some_and(String::is_empty) {
        argv.pop();
    }
    Some(argv)
}

impl World for Live {
    type Conn = AppServer;

    fn home(&self) -> &Path {
        &self.home
    }

    fn alias(&self) -> &str {
        &self.alias
    }

    fn agent(&self) -> &str {
        &self.agent
    }

    fn env(&self) -> crate::hooks::procs::Env {
        self.env.clone()
    }

    fn now(&self) -> i64 {
        crate::store::now_ms()
    }

    fn take_ms(&self) -> i64 {
        WAKE_TAKE_MS
    }

    fn current(&self) -> bool {
        self.handle().is_some()
    }

    fn store(&self) -> Option<crate::store::Store> {
        self.runners.shared().map(|s| s.store.clone())
    }

    fn since(&self) -> u64 {
        self.since
    }

    async fn record(&self) -> Option<Value> {
        let (home, alias, agent) = (self.home.clone(), self.alias.clone(), self.agent.clone());
        off_thread(move || record_in(&home, &alias, &agent))
            .await
            .flatten()
    }

    async fn unread(&self) -> Option<Vec<Unread>> {
        crate::seat_wake::unread(&self.runners, &self.home, &self.alias, &self.agent).await
    }

    async fn exe(&self, cmd: &str) -> Result<String, String> {
        let (home, alias, agent) = (self.home.clone(), self.alias.clone(), self.agent.clone());
        let (env, wanted) = (self.env.clone(), cmd.to_owned());
        off_thread(move || exe_for(&home, &alias, &agent, &env, &wanted))
            .await
            .unwrap_or_else(|| Err(format!("Kiwi's look for {cmd} ended on an error")))
    }

    async fn run(&self, argv: Vec<String>, cwd: Option<PathBuf>) -> Ran {
        run_argv(argv, cwd, self.run_limit, spawn_child).await
    }

    async fn rollout(&self, thread: &str) -> Option<PathBuf> {
        let (home, thread) = (self.codex_home(), thread.to_owned());
        off_thread(move || rollout(&home, &thread)).await.flatten()
    }

    async fn last_turn(&self, rollout: &Path) -> LastTurn {
        let (rollout, now) = (rollout.to_path_buf(), self.now());
        off_thread(move || last_turn(&rollout, now))
            .await
            .unwrap_or(LastTurn::None)
    }

    async fn window_restart(&self, record: &Value, thread: &str, aborted_at: i64) -> Restart {
        let Some(tmux) = record.get("tmux").filter(|t| t.is_object()) else {
            return unknown("Kiwi doesn't know which window runs this Codex session");
        };
        let field = |k: &str| tmux.get(k).and_then(Value::as_str).unwrap_or_default();
        let bin = self
            .env
            .get("KIWI_TMUX")
            .filter(|b| !b.is_empty())
            .cloned()
            .unwrap_or_else(|| "tmux".into());
        let pane_pid = probe(
            &bin,
            &[
                "-u",
                "-S",
                field("socket"),
                "display-message",
                "-p",
                "-t",
                field("pane"),
                "#{pane_pid}",
            ],
            &[],
        )
        .await
        .and_then(|out| out.trim().parse::<u32>().ok());
        let Some(table) = probe(
            "ps",
            &["-eo", "pid=,ppid=,lstart=,args="],
            &[("LC_ALL", "C"), ("TZ", "UTC0")],
        )
        .await
        else {
            return unknown("this computer's process list can't be read here");
        };
        let procs: Vec<Proc> = table.lines().filter_map(proc_line).collect();
        let bin = record.get("bin").and_then(Value::as_str).map(str::to_owned);
        let thread = thread.to_owned();
        off_thread(move || {
            window_restart_of(
                pane_pid,
                &procs,
                &exact_argv,
                bin.as_deref(),
                &thread,
                aborted_at,
            )
        })
        .await
        .unwrap_or_else(|| unknown("Kiwi's look at its tmux window ended on an error"))
    }

    async fn app_server(&self) -> Result<AppServer, String> {
        AppServer::open(&control_socket(&self.codex_home())).await
    }

    async fn held_away(&self) -> Option<bool> {
        let (home, alias, agent) = (self.home.clone(), self.alias.clone(), self.agent.clone());
        let env = self.env.clone();
        off_thread(move || held_away_in(&home, &env, &alias, &agent))
            .await
            .flatten()
    }

    async fn type_in(&self, record: &Value, prompt: &str) -> Typed {
        crate::wake_pane::type_in(&self.env, record, prompt).await
    }

    fn untaken(&self, why: Option<&str>) -> bool {
        let Some(h) = self.handle() else {
            return false;
        };
        let changed = {
            let Ok(mut s) = h.state.lock() else {
                return false;
            };
            let was = s.untaken.take();
            let same = was
                .as_ref()
                .and_then(|u| u.get("why"))
                .and_then(Value::as_str)
                == why;
            match why {
                None => was.is_some(),
                Some(_) if same => {
                    s.untaken = was;
                    false
                }
                Some(text) => {
                    let since = was
                        .as_ref()
                        .and_then(|u| u.get("since"))
                        .and_then(Value::as_i64)
                        .unwrap_or_else(crate::store::now_ms);
                    s.untaken = Some(json!({ "since": since, "why": text }));
                    true
                }
            }
        };
        if changed {
            h.tell(crate::agent::Ctl::Announce);
        }
        changed
    }
}

const NO_SOCKET: &str = "Codex's app-server isn't running (no control socket)";

pub struct AppServer {
    #[cfg(unix)]
    ws: tokio_tungstenite::WebSocketStream<tokio::net::UnixStream>,
    next: u64,
}

impl AppServer {
    #[cfg(unix)]
    async fn open(socket: &Path) -> Result<AppServer, String> {
        let refused = || "Codex's app-server refused the connection or didn't answer".to_owned();
        let opened = tokio::time::timeout(RPC_WAIT, async {
            let stream = match tokio::net::UnixStream::connect(socket).await {
                Ok(s) => s,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    return Err(NO_SOCKET.to_owned());
                }
                Err(_) => return Err(refused()),
            };
            tokio_tungstenite::client_async("ws://localhost/", stream)
                .await
                .map(|(ws, _)| ws)
                .map_err(|_| refused())
        })
        .await;
        let ws = match opened {
            Ok(Ok(ws)) => ws,
            Ok(Err(why)) => return Err(why),
            Err(_) => return Err(refused()),
        };
        let mut conn = AppServer { ws, next: 1 };
        let hello = json!({
            "clientInfo": { "name": "kiwi", "version": "1" },
            "capabilities": { "experimentalApi": true },
        });
        if let Err(e) = conn.call("initialize", hello).await {
            return Err(format!("Codex's app-server refused Kiwi: {e}"));
        }
        match tokio::time::timeout(RPC_WAIT, conn.send(json!({ "method": "initialized" }))).await {
            Ok(sent) => sent?,
            Err(_) => {
                return Err("Codex's app-server refused the connection or didn't answer".into());
            }
        }
        Ok(conn)
    }

    #[cfg(not(unix))]
    async fn open(socket: &Path) -> Result<AppServer, String> {
        let socket = socket.to_path_buf();
        match off_thread(move || socket.exists()).await {
            Some(false) => Err(NO_SOCKET.into()),
            Some(true) | None => {
                Err("Codex's app-server refused the connection or didn't answer".into())
            }
        }
    }

    #[cfg(unix)]
    async fn send(&mut self, m: Value) -> Result<(), String> {
        use futures_util::SinkExt;
        self.ws
            .send(tokio_tungstenite::tungstenite::Message::Text(m.to_string()))
            .await
            .map_err(|_| "Kiwi closed its connection to Codex's app-server".to_owned())
    }

    #[cfg(unix)]
    async fn answer(&mut self, id: u64) -> Option<Result<Value, String>> {
        use futures_util::StreamExt;
        use tokio_tungstenite::tungstenite::Message;
        while let Some(Ok(m)) = self.ws.next().await {
            let Message::Text(text) = m else {
                continue;
            };
            let Ok(m) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            if m.get("id").and_then(Value::as_u64) != Some(id) {
                continue;
            }
            return Some(match m.get("error").and_then(|e| e.get("message")) {
                Some(Value::String(s)) => Err(s.clone()),
                Some(other) => Err(other.to_string()),
                None => Ok(m.get("result").cloned().unwrap_or(Value::Null)),
            });
        }
        None
    }
}

impl Rpc for AppServer {
    #[cfg(unix)]
    async fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next;
        self.next += 1;
        let asked = async {
            self.send(json!({ "id": id, "method": method, "params": params }))
                .await?;
            self.answer(id)
                .await
                .unwrap_or_else(|| Err("Kiwi closed its connection to Codex's app-server".into()))
        };
        match tokio::time::timeout(RPC_WAIT, asked).await {
            Ok(answer) => answer,
            Err(_) => Err(format!("no answer to {method} in {} s", RPC_WAIT.as_secs())),
        }
    }

    #[cfg(not(unix))]
    async fn call(&mut self, method: &str, _params: Value) -> Result<Value, String> {
        self.next += 1;
        Err(format!("no answer to {method} in {} s", RPC_WAIT.as_secs()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const THREAD: &str = "01a1e000-0000-7000-8000-000000000001";
    const OTHER: &str = "01a1e000-0000-7000-8000-000000000012";

    fn ms(iso: &str) -> i64 {
        iso.parse::<jiff::Timestamp>().unwrap().as_millisecond()
    }

    #[derive(Clone, Copy, Debug, PartialEq)]
    enum Hook {
        Moves,
        Reads,
        Reaborts,
    }

    struct St {
        now: i64,
        current: bool,
        record: Option<Value>,
        unread: Option<Vec<Unread>>,
        exe: Result<String, String>,
        ran: Ran,
        runs: Vec<Vec<String>>,
        dirs: Vec<PathBuf>,
        env: crate::hooks::procs::Env,
        rollout: Option<PathBuf>,
        last: LastTurn,
        restart: Restart,
        socket: Result<(), String>,
        rpc: Vec<String>,
        hooks: Vec<(String, Hook)>,
        untaken: Option<String>,
        holder_hangs: bool,
        typed: Vec<String>,
        panes: std::collections::VecDeque<Typed>,
    }

    #[derive(Clone)]
    struct Fake {
        home: PathBuf,
        store: crate::store::Store,
        st: Arc<Mutex<St>>,
    }

    impl Fake {
        fn new(home: &Path) -> Fake {
            let now = ms("2026-12-18T10:00:00Z");
            Fake {
                home: home.to_path_buf(),
                store: crate::store::Store::memory().unwrap(),
                st: Arc::new(Mutex::new(St {
                    now,
                    current: true,
                    record: Some(
                        json!({ "alias": "test", "as": "claude", "harness": "codex", "session": THREAD }),
                    ),
                    unread: Some(messages(&[7])),
                    exe: Ok("/opt/codex/bin/codex".into()),
                    ran: Ran::Exited {
                        code: 0,
                        err: String::new(),
                    },
                    runs: vec![],
                    dirs: vec![],
                    env: std::env::vars().collect(),
                    rollout: Some(home.join("rollout.jsonl")),
                    last: LastTurn::Done { at: now - 60_000 },
                    restart: unknown("Kiwi doesn't know which window runs this Codex session"),
                    socket: Ok(()),
                    rpc: vec![],
                    hooks: vec![],
                    untaken: None,
                    holder_hangs: false,
                    typed: vec![],
                    panes: Default::default(),
                })),
            }
        }

        fn set(&self, f: impl FnOnce(&mut St)) {
            f(&mut self.st.lock().unwrap());
        }

        fn get<T>(&self, f: impl FnOnce(&St) -> T) -> T {
            f(&self.st.lock().unwrap())
        }

        fn hit(&self, method: &str) {
            let mut st = self.st.lock().unwrap();
            st.rpc.push(method.to_owned());
            let hooks: Vec<Hook> = st
                .hooks
                .iter()
                .filter(|(m, _)| m == method)
                .map(|(_, h)| *h)
                .collect();
            for hook in hooks {
                match hook {
                    Hook::Moves => {
                        st.record = Some(
                            json!({ "alias": "test", "as": "claude", "harness": "codex", "session": OTHER }),
                        )
                    }
                    Hook::Reads => st.unread = Some(vec![]),
                    Hook::Reaborts => {
                        st.last = LastTurn::Aborted {
                            at: st.now,
                            turn: "turn-again".into(),
                        }
                    }
                }
            }
        }
    }

    struct FakeConn(Fake);

    impl Rpc for FakeConn {
        async fn call(&mut self, method: &str, _params: Value) -> Result<Value, String> {
            self.0.hit(method);
            Ok(json!({}))
        }
    }

    impl World for Fake {
        type Conn = FakeConn;
        fn home(&self) -> &Path {
            &self.home
        }
        fn alias(&self) -> &str {
            "test"
        }
        fn agent(&self) -> &str {
            "claude"
        }
        fn env(&self) -> crate::hooks::procs::Env {
            self.get(|s| s.env.clone())
        }
        fn now(&self) -> i64 {
            self.get(|s| s.now)
        }
        fn take_ms(&self) -> i64 {
            1_000
        }
        fn current(&self) -> bool {
            self.get(|s| s.current)
        }
        fn store(&self) -> Option<crate::store::Store> {
            Some(self.store.clone())
        }
        fn since(&self) -> u64 {
            0
        }
        async fn record(&self) -> Option<Value> {
            self.get(|s| s.record.clone())
        }
        async fn unread(&self) -> Option<Vec<Unread>> {
            self.get(|s| s.unread.clone())
        }
        async fn exe(&self, _cmd: &str) -> Result<String, String> {
            self.get(|s| s.exe.clone())
        }
        async fn run(&self, argv: Vec<String>, cwd: Option<PathBuf>) -> Ran {
            let mut st = self.st.lock().unwrap();
            st.runs.push(argv);
            st.dirs.extend(cwd);
            st.ran.clone()
        }
        async fn rollout(&self, _thread: &str) -> Option<PathBuf> {
            self.get(|s| s.rollout.clone())
        }
        async fn last_turn(&self, _rollout: &Path) -> LastTurn {
            self.get(|s| s.last.clone())
        }
        async fn window_restart(
            &self,
            _record: &Value,
            _thread: &str,
            _aborted_at: i64,
        ) -> Restart {
            self.get(|s| s.restart.clone())
        }
        async fn app_server(&self) -> Result<FakeConn, String> {
            self.get(|s| s.socket.clone())?;
            self.hit("initialize");
            self.hit("initialized");
            Ok(FakeConn(self.clone()))
        }
        fn untaken(&self, why: Option<&str>) -> bool {
            let mut st = self.st.lock().unwrap();
            let was = st.untaken.clone();
            st.untaken = why.map(str::to_owned);
            match why {
                None => was.is_some(),
                Some(w) => was.as_deref() != Some(w),
            }
        }
        async fn type_in(&self, record: &Value, prompt: &str) -> Typed {
            let pane = record["tmux"]["pane"].as_str().unwrap_or_default();
            let mut st = self.st.lock().unwrap();
            st.typed.push(format!("{pane} {prompt}"));
            st.panes.pop_front().unwrap_or(Ok(()))
        }
        async fn held_away(&self) -> Option<bool> {
            if self.get(|s| s.holder_hangs) {
                std::future::pending::<()>().await;
            }
            let home = self.home.clone();
            off_thread(move || held_away_in(&home, &std::env::vars().collect(), "test", "claude"))
                .await
                .flatten()
        }
    }

    fn rows(home: &Path) -> Vec<Vec<String>> {
        std::fs::read_to_string(home.join("wake.log"))
            .unwrap_or_default()
            .lines()
            .map(|l| l.split('\t').map(str::to_owned).collect())
            .collect()
    }

    fn messages(seqs: &[i64]) -> Vec<Unread> {
        seqs.iter().copied().map(Unread::Message).collect()
    }

    fn taking() -> Taking {
        Taking {
            thread: THREAD.into(),
            unread: messages(&[7]),
            at: ms("2026-12-18T09:59:00Z"),
            resumed: false,
        }
    }

    fn prompt() -> String {
        kiwi_core::wake::wake_prompt("test", "claude")
    }

    fn bind(home: &Path, seat: Value) {
        crate::hooks::config::update(home, |c| {
            c.insert("bindings".into(), json!({ "/w": seat }));
        })
        .unwrap();
    }

    #[test]
    fn the_thread_a_codex_command_line_resumes() {
        let r = "01a1e000-0000-7000-8000-000000000011";
        let o = OTHER;
        let cases: Vec<(Vec<&str>, Option<&str>)> = vec![
            (vec!["resume", r], Some(r)),
            (
                vec!["resume", "-a", "never", "--search", r, "a", "prompt"],
                Some(r),
            ),
            (vec!["-c", "model=x", "resume", r], Some(r)),
            (
                vec!["resume", "--model=gpt", "-mgpt", "-C", "/w", r],
                Some(r),
            ),
            (vec!["resume", "--", r], Some(r)),
            (vec!["resume", o, r], Some(o)),
            (vec!["exec", "resume", r], None),
            (vec!["resume 01a1e000-0000-7000-8000-000000000011"], None),
            (vec!["resume ", r], None),
            (vec!["resume", "--last", r], None),
            (vec!["resume", "-i", "shot.png", r], None),
            (vec!["resume", "--unknown-flag", r], None),
            (vec!["--", "resume", r], None),
            (vec!["resume"], None),
            (vec![], None),
        ];
        for (args, want) in cases {
            let args: Vec<String> = args.into_iter().map(str::to_owned).collect();
            assert_eq!(
                (args.clone(), resumed_session(&args)),
                (args, want.map(str::to_owned))
            );
        }
    }

    #[test]
    fn the_last_turn_is_found_however_far_back() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("last-turn.jsonl");
        let now = ms("2026-12-18T10:00:00Z");
        let event = |t: &str, at: i64| {
            format!(
                "{}\n",
                json!({ "timestamp": kiwi_core::shown::iso_ms(at).unwrap(), "type": "event_msg", "payload": { "type": t } })
            )
        };
        let item = format!(
            "{}\n",
            json!({ "timestamp": "2026-12-18T10:00:00.000Z", "type": "response_item", "payload": { "type": "message", "text": "y".repeat(2_000) } })
        );
        let huge = format!(
            "{}\n",
            json!({ "timestamp": "2026-12-18T10:00:00.000Z", "type": "response_item", "payload": { "type": "custom_tool_call_output", "output": "z".repeat(300 * 1024) } })
        );
        let started = now - 600_000;
        let body = event("task_complete", started - 1_000)
            + &event("task_started", started)
            + &item.repeat(200)
            + &huge
            + &item.repeat(200);
        std::fs::write(&file, &body).unwrap();
        assert!(matches!(last_turn(&file, now), LastTurn::Running { at, .. } if at == started));
        std::fs::write(&file, body + &event("task_complete", now)).unwrap();
        assert_eq!(last_turn(&file, now), LastTurn::Done { at: now });
        std::fs::write(&file, item.repeat(400)).unwrap();
        assert_eq!(last_turn(&file, now), LastTurn::None);
        std::fs::write(
            &file,
            event("turn_aborted", now).replace("}}", ",\"turn_id\":\"t9\"}}"),
        )
        .unwrap();
        assert_eq!(
            last_turn(&file, now),
            LastTurn::Aborted {
                at: now,
                turn: "t9".into()
            }
        );
    }

    #[test]
    fn a_thread_is_found_in_codexs_newest_state_index() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let rollout_file = home.join("rollout-a.jsonl");
        std::fs::write(&rollout_file, "").unwrap();
        std::fs::write(home.join("state_9.sqlite"), "not a database").unwrap();
        let db = rusqlite::Connection::open(home.join("state_5.sqlite")).unwrap();
        db.execute_batch("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)")
            .unwrap();
        db.execute(
            "INSERT INTO threads (id, rollout_path) VALUES (?1, ?2)",
            [THREAD, rollout_file.to_str().unwrap()],
        )
        .unwrap();
        db.execute(
            "INSERT INTO threads (id, rollout_path) VALUES (?1, ?2)",
            [OTHER, home.join("gone.jsonl").to_str().unwrap()],
        )
        .unwrap();
        drop(db);
        assert_eq!(rollout(home, THREAD), Some(rollout_file));
        assert_eq!(rollout(home, OTHER), None);
        assert_eq!(rollout(home, "nope"), None);
        assert_eq!(rollout(&home.join("missing"), THREAD), None);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_codex_seat_is_woken_through_its_queue_once() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        bind(
            home,
            json!({ "alias": "test", "as": "claude", "harness": "codex", "session": THREAD }),
        );
        let fake = Fake::new(home);
        let books = Books::default();
        assert!(crate::seat_wake::wake(&fake, &books, messages(&[7]), 0).await);
        let runs = fake.get(|s| s.runs.clone());
        assert_eq!(
            runs,
            vec![vec![
                "/opt/codex/bin/codex".to_owned(),
                "queue".into(),
                "--thread".into(),
                THREAD.into(),
                "--message".into(),
                prompt(),
            ]]
        );
        let mut want = wake_argv(WakeCommand::CodexQueue, THREAD, &prompt()).unwrap();
        want[0] = "/opt/codex/bin/codex".into();
        assert_eq!(runs[0], want);
        let rows = rows(home);
        assert_eq!(rows.len(), 1);
        assert_eq!(
            rows[0][1..],
            ["test", "claude", "codex-queue", "1", "ok", "", "0"]
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_codex_seat_its_loop_holds_is_never_woken() {
        use crate::hooks::procs::Procs;
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let pid = std::process::id();
        let started = crate::hooks::procs::System.start(pid).unwrap();
        bind(
            home,
            json!({ "alias": "test", "as": "claude", "harness": "codex", "session": THREAD,
                    "hold": { "holder": { "pid": pid, "started": started } } }),
        );
        let fake = Fake::new(home);
        assert!(!crate::seat_wake::wake(&fake, &Books::default(), messages(&[7]), 0).await);
        assert!(fake.get(|s| s.runs.is_empty()));
        assert!(rows(home).is_empty());
    }

    fn noted(fake: &Fake) -> bool {
        !fake.store.doc_keys("waiting-wakes").unwrap().is_empty()
    }

    fn woken(fake: &Fake, books: &Books) -> tokio::task::JoinHandle<bool> {
        let (fake, books) = (fake.clone(), books.clone());
        let unread = fake.get(|s| s.unread.clone().unwrap());
        tokio::spawn(async move { crate::seat_wake::wake(&fake, &books, unread, 0).await })
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_holder_check_that_never_answers_skips_the_wake_and_asks_again_later() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        bind(
            home,
            json!({ "alias": "test", "as": "claude", "harness": "codex", "session": THREAD,
                    "hold": { "holder": { "pid": 1, "started": "x" } } }),
        );
        let fake = Fake::new(home);
        fake.set(|s| s.holder_hangs = true);
        let wake = woken(&fake, &Books::default());
        tokio::time::sleep(Duration::from_secs(60)).await;
        assert!(fake.get(|s| s.runs.is_empty()) && noted(&fake));
        assert_eq!(
            rows(home)[0][1..],
            [
                "test",
                "claude",
                "codex-queue",
                "1",
                "skipped",
                crate::seat_wake::HOLDER_UNKNOWN,
                "0"
            ]
        );
        fake.set(|s| s.holder_hangs = false);
        assert_eq!(wake.await.ok(), Some(true));
        assert_eq!(fake.get(|s| s.runs.len()), 1);
        assert_eq!(rows(home)[1][5], "ok");
        assert!(!noted(&fake));
    }

    async fn hook_answering(answers: &'static [u16]) -> (String, Arc<Mutex<usize>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/wake", l.local_addr().unwrap());
        let hits = Arc::new(Mutex::new(0));
        let count = hits.clone();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                let mut raw = vec![];
                let mut chunk = [0u8; 4096];
                while !raw.ends_with(b"}") {
                    match s.read(&mut chunk).await {
                        Ok(n) if n > 0 => raw.extend_from_slice(&chunk[..n]),
                        _ => break,
                    }
                }
                let n = {
                    let mut n = count.lock().unwrap();
                    *n += 1;
                    *n
                };
                let status = answers.get(n - 1).copied().unwrap_or(200);
                let head = format!(
                    "HTTP/1.1 {status} X\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
                );
                let _ = s.write_all(head.as_bytes()).await;
            }
        });
        (url, hits)
    }

    fn hooked(home: &Path, url: &str) {
        crate::hooks::config::update(home, |c| {
            c.insert(
                "bindings".into(),
                json!({ "/w": { "alias": "test", "as": "claude", "harness": "grok-bot" } }),
            );
            let key = kiwi_core::wake::wake_key("test", "claude");
            c.insert("wakeHooks".into(), json!({ key: { "url": url } }));
        })
        .unwrap();
    }

    async fn in_time<T>(what: impl Future<Output = T>) -> T {
        tokio::time::timeout(Duration::from_secs(30), what)
            .await
            .expect("it never came")
    }

    async fn soon(done: impl Fn() -> bool) {
        in_time(async {
            while !done() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await;
    }

    #[test]
    fn a_failed_wake_waits_longer_each_time_up_to_half_an_hour() {
        let minutes = [1, 2, 4, 8, 16, 30, 30];
        for (tries, m) in (1..).zip(minutes) {
            let least = Duration::from_secs(m * 60);
            let waits: Vec<Duration> = (0..20)
                .map(|_| crate::seat_wake::retry_after(tries))
                .collect();
            assert!(waits.iter().all(|w| (least..least * 5 / 4).contains(w)));
            assert!(waits.iter().any(|w| *w != waits[0]), "all at once");
        }
        assert!(crate::seat_wake::retry_after(u32::MAX) >= Duration::from_secs(1800));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_saved_webhook_address_kiwi_cannot_call_is_refused_with_the_reason() {
        let dir = tempfile::tempdir().unwrap();
        hooked(dir.path(), "https://");
        let fake = Fake::new(dir.path());
        assert!(
            in_time(crate::seat_wake::wake(
                &fake,
                &Books::default(),
                messages(&[7]),
                0
            ))
            .await
        );
        let row = &rows(dir.path())[0];
        assert_eq!(row[5], "failed");
        assert!(row[6].starts_with("Kiwi can't call the saved webhook address"));
        assert!(!noted(&fake));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_webhook_that_refuses_for_good_is_not_asked_again() {
        let dir = tempfile::tempdir().unwrap();
        let (url, hits) = hook_answering(&[404]).await;
        hooked(dir.path(), &url);
        let fake = Fake::new(dir.path());
        assert!(
            in_time(crate::seat_wake::wake(
                &fake,
                &Books::default(),
                messages(&[7]),
                0
            ))
            .await
        );
        assert_eq!(*hits.lock().unwrap(), 1);
        assert_eq!(
            rows(dir.path())[0][5..7],
            ["failed", "webhook answered 404"]
        );
        assert!(!noted(&fake));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_failed_webhook_is_kept_and_a_new_message_tries_it_at_once() {
        let dir = tempfile::tempdir().unwrap();
        let (url, hits) = hook_answering(&[500, 503]).await;
        hooked(dir.path(), &url);
        let fake = Fake::new(dir.path());
        let books = Books::default();
        let first = woken(&fake, &books);
        for n in [1, 2] {
            soon(|| rows(dir.path()).len() == n && noted(&fake)).await;
            assert_eq!(*hits.lock().unwrap(), n);
            assert_eq!(in_time(woken(&fake, &books)).await.ok(), Some(true));
        }
        assert_eq!(in_time(first).await.ok(), Some(true));
        assert_eq!(*hits.lock().unwrap(), 3);
        let results: Vec<String> = rows(dir.path()).iter().map(|r| r[6].clone()).collect();
        assert_eq!(
            results,
            ["webhook answered 500", "webhook answered 503", ""]
        );
        assert!(!noted(&fake));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_failed_webhook_is_not_asked_again_once_the_messages_are_read() {
        let dir = tempfile::tempdir().unwrap();
        let (url, hits) = hook_answering(&[500]).await;
        hooked(dir.path(), &url);
        let fake = Fake::new(dir.path());
        let first = woken(&fake, &Books::default());
        soon(|| rows(dir.path()).len() == 1 && noted(&fake)).await;
        fake.set(|s| s.unread = Some(vec![]));
        tokio::time::pause();
        let ended = tokio::time::timeout(Duration::from_secs(600), first).await;
        assert_eq!(ended.expect("it never ended").ok(), Some(true));
        assert_eq!(*hits.lock().unwrap(), 1);
        assert!(!noted(&fake));
    }

    fn opencode(home: &Path) {
        bind(
            home,
            json!({ "alias": "test", "as": "claude", "harness": "opencode", "session": "ses_1" }),
        );
    }

    fn agy(home: &Path) {
        bind(
            home,
            json!({ "alias": "test", "as": "claude", "harness": "agy", "session": "conv-1",
                    "tmux": { "socket": "/tmp/t.sock", "pane": "%4", "where": { "server": "1" } } }),
        );
    }

    fn not_now() -> Typed {
        Err(crate::wake_pane::Untyped {
            why: "it's in the middle of a turn".into(),
            next: crate::wake_pane::Next::Again,
        })
    }

    #[tokio::test(flavor = "current_thread")]
    async fn an_opencode_seat_is_woken_through_its_service() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        opencode(home);
        let fake = Fake::new(home);
        fake.set(|s| s.exe = Ok("/opt/opencode".into()));
        assert!(crate::seat_wake::wake(&fake, &Books::default(), messages(&[7, 8]), 0).await);
        let mut want = wake_argv(WakeCommand::OpencodeApi, "ses_1", &prompt()).unwrap();
        want[0] = "/opt/opencode".into();
        assert_eq!(fake.get(|s| s.runs.clone()), vec![want]);
        assert_eq!(
            rows(home)[0][1..],
            ["test", "claude", "opencode-api", "2", "ok", "", "0"]
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn an_opencode_wake_that_fails_says_why_and_the_next_message_tries_again() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        opencode(home);
        let fake = Fake::new(home);
        let books = Books::default();
        fake.set(|s| {
            s.ran = Ran::Exited {
                code: 1,
                err: "no such session".into(),
            }
        });
        assert!(crate::seat_wake::wake(&fake, &books, messages(&[7]), 0).await);
        assert_eq!(rows(home)[0][5..7], ["failed", "exit 1: no such session"]);
        assert!(crate::seat_wake::wake(&fake, &books, messages(&[7, 8]), 0).await);
        assert_eq!(fake.get(|s| s.runs.len()), 2);
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn a_sleeping_claude_session_is_resumed_once_in_its_own_folder() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let bin = home.join("claude");
        let lists = |pid: Option<u32>| {
            let row =
                json!({ "kind": "background", "sessionId": "bg-1", "cwd": "/work", "pid": pid });
            std::fs::write(home.join("rows.json"), json!([row]).to_string()).unwrap();
        };
        lists(None);
        std::fs::write(&bin, "#!/bin/sh\n/bin/cat \"${0%/*}/rows.json\"\n").unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        bind(
            home,
            json!({ "alias": "test", "as": "claude", "harness": "claude", "session": "bg-1" }),
        );
        let fake = Fake::new(home);
        fake.set(|s| s.env = [("PATH".into(), home.to_string_lossy().into_owned())].into());
        let books = Books::default();
        assert!(crate::seat_wake::wake(&fake, &books, messages(&[7]), 0).await);
        let exe = bin.to_string_lossy().into_owned();
        let want = [exe.as_str(), "--resume", "bg-1", "--bg", &prompt()].map(str::to_owned);
        assert_eq!(fake.get(|s| s.runs.clone()), vec![want.to_vec()]);
        assert_eq!(fake.get(|s| s.dirs.clone()), vec![PathBuf::from("/work")]);
        let logged = rows(home);
        assert_eq!(
            logged[0][1..],
            ["test", "claude", "claude-resume", "1", "ok", "", "0"]
        );
        let twin = (fake.clone(), Books::default());
        assert!(crate::seat_wake::wake(&twin.0, &twin.1, messages(&[7]), 0).await);
        assert_eq!(fake.get(|s| s.runs.len()), 1, "its seat in another channel");
        lists(Some(4242));
        assert!(!crate::seat_wake::wake(&fake, &books, messages(&[8]), 0).await);
        assert_eq!(fake.get(|s| s.runs.len()), 1);
        assert_eq!(rows(home).len(), 2);
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_busy_pane_is_tried_again_until_it_takes_the_wake() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        agy(home);
        let fake = Fake::new(home);
        fake.set(|s| s.panes = [not_now(), not_now(), Ok(())].into());
        let from = tokio::time::Instant::now();
        assert!(crate::seat_wake::wake(&fake, &Books::default(), messages(&[7]), 0).await);
        assert!(from.elapsed() >= Duration::from_secs(20));
        assert_eq!(
            fake.get(|s| s.typed.clone()),
            vec![format!("%4 {}", prompt()); 3]
        );
        let rows = rows(home);
        assert_eq!(rows.len(), 1);
        assert_eq!(
            rows[0][1..],
            ["test", "claude", "tmux-typing", "1", "ok", "", "0"]
        );
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn waiting_on_a_busy_pane_ends_when_the_messages_are_read_or_the_seat_goes() {
        for ended in [
            (|s: &mut St| s.unread = Some(vec![])) as fn(&mut St),
            |s: &mut St| s.current = false,
        ] {
            let dir = tempfile::tempdir().unwrap();
            let home = dir.path();
            agy(home);
            let fake = Fake::new(home);
            fake.set(|s| {
                s.panes = [not_now()].into();
                ended(s);
            });
            assert!(crate::seat_wake::wake(&fake, &Books::default(), messages(&[7]), 0).await);
            assert_eq!(fake.get(|s| s.typed.len()), 1);
            assert!(rows(home).is_empty());
        }
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_gone_pane_is_logged_once_and_not_tried_again_and_the_message_waits() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        agy(home);
        let fake = Fake::new(home);
        fake.set(|s| {
            s.panes = [crate::wake_pane::gone()].into();
        });
        let books = Books::default();
        assert!(!crate::seat_wake::wake(&fake, &books, messages(&[7]), 0).await);
        agy(home);
        assert!(!crate::seat_wake::wake(&fake, &books, messages(&[7]), 0).await);
        assert_eq!(rows(home).len(), 1);
        assert_eq!(fake.get(|s| s.typed.len()), 1);
        assert_eq!(rows(home)[0][5..7], ["failed", "its tmux pane is gone"]);
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_session_that_ends_before_the_typing_leaves_its_pane_open_and_the_message_waits() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        agy(home);
        let fake = Fake::new(home);
        fake.set(|s| s.panes = [crate::wake_pane::ended()].into());
        assert!(!crate::seat_wake::wake(&fake, &Books::default(), messages(&[7]), 0).await);
        assert_eq!(
            rows(home)[0][5..7],
            ["failed", "the session it ran in has ended"]
        );
        assert_eq!(fake.store.closed_panes(), 0);
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_tmux_that_doesnt_answer_is_asked_again_less_and_less_often() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        agy(home);
        let fake = Fake::new(home);
        let silent = crate::wake_pane::unanswered;
        fake.set(|s| s.panes = [silent(), silent(), Ok(())].into());
        let from = tokio::time::Instant::now();
        assert!(crate::seat_wake::wake(&fake, &Books::default(), messages(&[7]), 0).await);
        assert!(from.elapsed() >= Duration::from_secs(120));
        let said: Vec<_> = rows(home).iter().map(|r| r[5].clone()).collect();
        assert_eq!(said, ["failed", "failed", "ok"]);
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_wake_not_read_yet_isnt_typed_twice_until_it_is_read_or_ten_minutes_old() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        agy(home);
        let fake = Fake::new(home);
        let books = Books::default();
        assert!(crate::seat_wake::wake(&fake, &books, messages(&[7]), 0).await);
        fake.set(|s| s.unread = Some(messages(&[7, 8])));
        let waiting = tokio::spawn({
            let (fake, books) = (fake.clone(), books.clone());
            async move { crate::seat_wake::wake(&fake, &books, messages(&[7, 8]), 0).await }
        });
        tokio::time::sleep(Duration::from_secs(150)).await;
        assert!(crate::seat_wake::wake(&fake, &books, messages(&[7, 8]), 0).await);
        assert_eq!(fake.get(|s| s.typed.len()), 1);
        fake.set(|s| s.unread = Some(messages(&[8])));
        tokio::time::sleep(Duration::from_secs(61)).await;
        assert_eq!(fake.get(|s| s.typed.len()), 2);
        fake.set(|s| s.now += WAKE_OUTSTANDING_MS);
        tokio::time::sleep(Duration::from_secs(61)).await;
        assert_eq!(fake.get(|s| s.typed.len()), 3);
        assert_eq!(waiting.await.ok(), Some(true));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_failed_queue_command_says_its_exit_and_stderr() {
        let dir = tempfile::tempdir().unwrap();
        let fake = Fake::new(dir.path());
        fake.set(|s| {
            s.ran = Ran::Exited {
                code: 3,
                err: "thread\n  not   found\n".into(),
            }
        });
        let books = Books::default();
        fire(&fake, &books, THREAD, &prompt(), messages(&[7])).await;
        let rows = rows(dir.path());
        assert_eq!(rows[0][5..7], ["failed", "exit 3: thread not found"]);
        fire(&fake, &books, THREAD, &prompt(), messages(&[7])).await;
        assert_eq!(fake.get(|s| s.runs.len()), 2);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_queue_command_past_its_deadline_says_so() {
        let dir = tempfile::tempdir().unwrap();
        let fake = Fake::new(dir.path());
        fake.set(|s| s.ran = Ran::Late(WAKE_RUN));
        fire(&fake, &Books::default(), THREAD, &prompt(), messages(&[7])).await;
        assert_eq!(rows(dir.path())[0][5..7], ["failed", "no answer in 60 s"]);
    }

    #[cfg(unix)]
    fn live(home: &Path, limit: Duration) -> Live {
        Live::new(
            home,
            "test",
            "claude",
            Default::default(),
            Default::default(),
            limit,
        )
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn the_live_runner_reads_an_exit_code_and_a_missing_program() {
        let dir = tempfile::tempdir().unwrap();
        let live = live(dir.path(), WAKE_RUN);
        let ran = live
            .run(
                vec![
                    "/bin/sh".into(),
                    "-c".into(),
                    "echo boom >&2; exit 4".into(),
                ],
                None,
            )
            .await;
        assert_eq!(
            ran,
            Ran::Exited {
                code: 4,
                err: "boom\n".into()
            }
        );
        assert!(matches!(
            live.run(
                vec![dir.path().join("none").to_string_lossy().into_owned()],
                None
            )
            .await,
            Ran::NotStarted(_)
        ));
    }

    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "current_thread")]
    async fn the_live_runner_kills_a_command_that_outlives_its_limit() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("pid");
        let limit = Duration::from_millis(300);
        let started = std::time::Instant::now();
        let ran = live(dir.path(), limit)
            .run(
                vec![
                    "/bin/sh".into(),
                    "-c".into(),
                    format!("echo $$ > {}; exec sleep 30", pid_file.display()),
                ],
                None,
            )
            .await;
        assert_eq!(ran, Ran::Late(limit));
        assert!(started.elapsed() < Duration::from_secs(5));
        assert_eq!(ran_why(&ran).as_deref(), Some("no answer in 0.3 s"));
        let pid = std::fs::read_to_string(&pid_file)
            .unwrap()
            .trim()
            .to_owned();
        assert!(ends(&pid).await, "the queue command {pid} still runs");
    }

    #[cfg(target_os = "linux")]
    async fn ends(pid: &str) -> bool {
        let stat = format!("/proc/{pid}/stat");
        let gone = || {
            std::fs::read_to_string(&stat)
                .map(|s| {
                    s.rsplit(')')
                        .next()
                        .unwrap_or_default()
                        .trim_start()
                        .starts_with('Z')
                })
                .unwrap_or(true)
        };
        let until = std::time::Instant::now() + Duration::from_secs(3);
        while !gone() && std::time::Instant::now() < until {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        gone()
    }

    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "current_thread")]
    async fn a_queue_command_slow_to_start_still_ends_at_its_limit() {
        let limit = Duration::from_millis(300);
        let started = std::time::Instant::now();
        let spawned = Arc::new(Mutex::new(None::<u32>));
        let seen = spawned.clone();
        let ran = run_argv(
            vec!["/bin/sleep".into(), "30".into()],
            None,
            limit,
            move |cmd| {
                std::thread::sleep(Duration::from_millis(1_500));
                let child = spawn_child(cmd)?;
                *seen.lock().unwrap() = child.id();
                Ok(child)
            },
        )
        .await;
        assert_eq!(ran, Ran::Late(limit));
        assert!(started.elapsed() < Duration::from_secs(1));
        assert_eq!(ran_why(&ran).as_deref(), Some("no answer in 0.3 s"));
        let until = std::time::Instant::now() + Duration::from_secs(5);
        while spawned.lock().unwrap().is_none() && std::time::Instant::now() < until {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let pid = spawned.lock().unwrap().map(|p| p.to_string()).unwrap();
        assert!(
            ends(&pid).await,
            "the late-started command {pid} still runs"
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn no_codex_to_run_is_a_failed_row() {
        let dir = tempfile::tempdir().unwrap();
        let fake = Fake::new(dir.path());
        fake.set(|s| s.exe = Err("codex not found on PATH".into()));
        fire(&fake, &Books::default(), THREAD, &prompt(), messages(&[7])).await;
        assert!(fake.get(|s| s.runs.is_empty()));
        assert_eq!(
            rows(dir.path())[0][5..7],
            ["failed", "codex not found on PATH"]
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn the_same_unread_wakes_a_thread_once() {
        let dir = tempfile::tempdir().unwrap();
        let fake = Fake::new(dir.path());
        let books = Books::default();
        fire(&fake, &books, THREAD, &prompt(), messages(&[7])).await;
        fire(&fake, &books, THREAD, &prompt(), messages(&[7, 8])).await;
        assert_eq!(fake.get(|s| s.runs.len()), 1);
        let rows1 = rows(dir.path());
        assert_eq!(rows1[1][5], "skipped");
        assert!(rows1[1][6].starts_with(&format!(
            "Kiwi queued a wake for thread {THREAD} at 10:00 UTC"
        )));
        fire(&fake, &books, OTHER, &prompt(), messages(&[7])).await;
        assert_eq!(fake.get(|s| s.runs.len()), 2);
        fire(&fake, &books, OTHER, &prompt(), messages(&[8])).await;
        assert_eq!(fake.get(|s| s.runs.len()), 3);
        fake.set(|s| s.now += WAKE_OUTSTANDING_MS);
        fire(&fake, &books, OTHER, &prompt(), messages(&[8])).await;
        assert_eq!(fake.get(|s| s.runs.len()), 4);
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn an_idle_seat_takes_its_wake_and_the_watch_ends() {
        let dir = tempfile::tempdir().unwrap();
        let fake = Fake::new(dir.path());
        let books = Books::default();
        fire(&fake, &books, THREAD, &prompt(), messages(&[7])).await;
        fake.set(|s| s.unread = Some(vec![]));
        tokio::time::sleep(Duration::from_millis(1_100)).await;
        assert_eq!(fake.get(|s| s.untaken.clone()), None);
        assert!(fake.get(|s| s.rpc.is_empty()));
        let done = books.with("test/claude", |b| {
            b.taking.as_ref().map(|t| t.is_finished())
        });
        assert_eq!(done, Some(Some(true)));
        assert_eq!(rows(dir.path()).len(), 1);
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_seat_the_daemon_lets_go_stops_its_take_watch() {
        let dir = tempfile::tempdir().unwrap();
        let fake = Fake::new(dir.path());
        let books = Books::default();
        fire(&fake, &books, THREAD, &prompt(), messages(&[7])).await;
        let watch = books
            .with("test/claude", |b| b.taking.clone())
            .flatten()
            .unwrap();
        books.forget("test", "claude");
        tokio::time::sleep(Duration::from_millis(1_100)).await;
        assert!(watch.is_finished());
        assert_eq!(
            books.with("test/claude", |b| b.taking.is_some()),
            Some(false)
        );
        assert_eq!(fake.get(|s| s.untaken.clone()), None);
        assert_eq!(rows(dir.path()).len(), 1);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_moved_seat_settles_the_old_threads_check() {
        let dir = tempfile::tempdir().unwrap();
        let fake = Fake::new(dir.path());
        fake.set(|s| {
            s.untaken = Some("old".into());
            s.record = Some(json!({ "harness": "codex", "session": OTHER }));
        });
        assert_eq!(check_take(&fake, taking()).await, Take::Settled);
        assert_eq!(fake.get(|s| s.untaken.clone()), None);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_busy_turn_is_flagged_only_once_quiet() {
        let dir = tempfile::tempdir().unwrap();
        let fake = Fake::new(dir.path());
        let started = ms("2026-12-18T09:00:00Z");
        fake.set(|s| {
            s.last = LastTurn::Running {
                at: started,
                quiet_for: 200,
            }
        });
        assert_eq!(check_take(&fake, taking()).await, Take::Again(taking()));
        assert_eq!(fake.get(|s| s.untaken.clone()), None);
        assert!(rows(dir.path()).is_empty());
        fake.set(|s| {
            s.last = LastTurn::Running {
                at: started,
                quiet_for: 11 * 60_000,
            }
        });
        assert_eq!(check_take(&fake, taking()).await, Take::Again(taking()));
        let why = format!(
            "the wake is queued behind thread {THREAD}'s turn that started at 09:00 UTC, before the wake, and is still running; nothing written to it since 09:49 UTC: if the session moved to another thread, run `kiwi -c test --as claude join` in the Codex session you use now, so Kiwi wakes that one"
        );
        let shown = kiwi_core::js::slice_to(&why, UNTAKEN_WHY_MAX).to_owned();
        assert!(shown.len() < why.len() && shown.ends_with("so Kiwi "));
        assert_eq!(fake.get(|s| s.untaken.clone()), Some(shown.clone()));
        assert_eq!(rows(dir.path())[0][5..7], ["failed".to_owned(), shown]);
        assert!(fake.get(|s| s.rpc.is_empty()));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_queued_wake_no_turn_read_is_flagged_once_the_turn_ends() {
        let dir = tempfile::tempdir().unwrap();
        let fake = Fake::new(dir.path());
        let now = fake.now();
        fake.set(|s| s.last = LastTurn::Done { at: now - 500 });
        assert_eq!(check_take(&fake, taking()).await, Take::Again(taking()));
        assert_eq!(fake.get(|s| s.untaken.clone()), None);
        fake.set(|s| s.last = LastTurn::Done { at: now - 60_000 });
        assert_eq!(check_take(&fake, taking()).await, Take::Again(taking()));
        assert_eq!(
            fake.get(|s| s.untaken.clone()).unwrap(),
            format!(
                "Codex queued the wake for thread {THREAD} but no turn read it in 1 s: if the session moved to another thread, run `kiwi -c test --as claude join` in the Codex session you use now, so Kiwi wakes that one"
            )
        );
        assert_eq!(check_take(&fake, taking()).await, Take::Again(taking()));
        assert_eq!(rows(dir.path()).len(), 1);
        fake.set(|s| s.unread = Some(messages(&[9])));
        assert_eq!(check_take(&fake, taking()).await, Take::Settled);
        assert_eq!(fake.get(|s| s.untaken.clone()), None);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_thread_codex_has_no_record_of_is_flagged_and_logged() {
        let dir = tempfile::tempdir().unwrap();
        let fake = Fake::new(dir.path());
        fake.set(|s| s.rollout = None);
        assert_eq!(check_take(&fake, taking()).await, Take::Again(taking()));
        let why = format!(
            "Codex took the wake but has no record of thread {THREAD}: run `kiwi -c test --as claude join` in the Codex session you use now, so Kiwi wakes that one"
        );
        assert_eq!(fake.get(|s| s.untaken.clone()), Some(why.clone()));
        assert_eq!(
            rows(dir.path())[0][1..],
            [
                "test",
                "claude",
                "codex-queue",
                "1",
                "failed",
                why.as_str(),
                "0"
            ]
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn an_unknown_count_tries_again_and_a_seat_let_go_gives_up() {
        let dir = tempfile::tempdir().unwrap();
        let fake = Fake::new(dir.path());
        fake.set(|s| {
            s.unread = None;
            s.rollout = None;
        });
        assert_eq!(check_take(&fake, taking()).await, Take::Again(taking()));
        assert_eq!(fake.get(|s| s.untaken.clone()), None);
        fake.set(|s| s.current = false);
        assert_eq!(check_take(&fake, taking()).await, Take::Settled);
        assert!(rows(dir.path()).is_empty());
    }

    fn aborted(fake: &Fake) {
        fake.set(|s| {
            s.last = LastTurn::Aborted {
                at: ms("2026-12-18T09:00:10Z"),
                turn: "turn-1".into(),
            };
            s.restart = Restart::Restarted {
                at: ms("2026-12-18T09:30:00Z"),
            };
        });
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_paused_queue_is_resumed_once_after_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let fake = Fake::new(dir.path());
        aborted(&fake);
        let next = check_take(&fake, taking()).await;
        assert_eq!(
            fake.get(|s| s.rpc.clone()),
            [
                "initialize",
                "initialized",
                "thread/resume",
                "thread/queue/start"
            ]
        );
        assert_eq!(
            rows(dir.path())[0][5..7],
            [
                "ok",
                "resumed Codex's paused queue: the session restarted at 09:30 UTC, after its turn was interrupted at 09:00 UTC"
            ]
        );
        assert_eq!(
            next,
            Take::Again(Taking {
                resumed: true,
                ..taking()
            })
        );
        let Take::Again(resumed) = next else {
            unreachable!()
        };
        assert_eq!(
            check_take(&fake, resumed).await,
            Take::Again(Taking {
                resumed: true,
                ..taking()
            })
        );
        assert_eq!(fake.get(|s| s.rpc.len()), 4);
        assert_eq!(
            fake.get(|s| s.untaken.clone()).unwrap(),
            format!(
                "Kiwi resumed thread {THREAD}'s paused queue, but no turn has read the wake yet; type in its window to continue"
            )
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_queue_is_never_started_once_the_wake_is_no_longer_owed() {
        let races = [
            (
                "initialize",
                Hook::Moves,
                vec!["initialize", "initialized"],
                true,
            ),
            (
                "thread/resume",
                Hook::Moves,
                vec!["initialize", "initialized", "thread/resume"],
                true,
            ),
            (
                "initialize",
                Hook::Reaborts,
                vec!["initialize", "initialized"],
                false,
            ),
            (
                "thread/resume",
                Hook::Reaborts,
                vec!["initialize", "initialized", "thread/resume"],
                false,
            ),
            (
                "initialize",
                Hook::Reads,
                vec!["initialize", "initialized"],
                true,
            ),
            (
                "thread/resume",
                Hook::Reads,
                vec!["initialize", "initialized", "thread/resume"],
                true,
            ),
        ];
        for (stage, hook, sent, settles) in races {
            let dir = tempfile::tempdir().unwrap();
            let fake = Fake::new(dir.path());
            aborted(&fake);
            fake.set(|s| s.hooks = vec![(stage.to_owned(), hook)]);
            let next = check_take(&fake, taking()).await;
            assert_eq!(fake.get(|s| s.rpc.clone()), sent, "{stage} {hook:?}");
            assert!(rows(dir.path()).is_empty(), "{stage} {hook:?}");
            assert_eq!(next == Take::Settled, settles, "{stage} {hook:?}");
            assert_eq!(fake.get(|s| s.untaken.clone()), None, "{stage} {hook:?}");
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_queue_paused_in_a_live_or_unknown_session_stays_paused() {
        let dir = tempfile::tempdir().unwrap();
        let fake = Fake::new(dir.path());
        aborted(&fake);
        fake.set(|s| s.restart = Restart::Live { at: 0 });
        assert_eq!(check_take(&fake, taking()).await, Take::Again(taking()));
        assert!(fake.get(|s| s.untaken.clone()).unwrap().starts_with(
            "paused by you: the turn was interrupted at 09:00 UTC in the running session"
        ));
        fake.set(|s| s.restart = unknown("Kiwi doesn't know which window runs this Codex session"));
        assert_eq!(check_take(&fake, taking()).await, Take::Again(taking()));
        assert_eq!(
            fake.get(|s| s.untaken.clone()).unwrap(),
            format!(
                "paused: Codex holds thread {THREAD}'s queue since its turn was interrupted at 09:00 UTC, and Kiwi can't tell if the session restarted since (Kiwi doesn't know which window runs this Codex session); type in its window to continue"
            )
        );
        assert!(fake.get(|s| s.rpc.is_empty()));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_missing_control_socket_fails_the_resume_and_says_why() {
        let dir = tempfile::tempdir().unwrap();
        let fake = Fake::new(dir.path());
        aborted(&fake);
        fake.set(|s| s.socket = Err("Codex's app-server isn't running (no control socket)".into()));
        assert_eq!(check_take(&fake, taking()).await, Take::Again(taking()));
        let rows = rows(dir.path());
        assert_eq!(
            rows[0][5..7],
            [
                "failed",
                "Codex's app-server isn't running (no control socket)"
            ]
        );
        assert_eq!(
            rows[1][6],
            "Codex paused thread 01a1e000-0000-7000-8000-000000000001's queue when its turn was interrupted at 09:00 UTC, and resuming it failed: Codex's app-server isn't running (no control socket)"
        );
        assert!(fake.get(|s| s.rpc.is_empty()));
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn the_live_app_server_needs_its_control_socket() {
        let dir = tempfile::tempdir().unwrap();
        let err = AppServer::open(&control_socket(dir.path())).await.err();
        assert_eq!(
            err.as_deref(),
            Some("Codex's app-server isn't running (no control socket)")
        );
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn the_live_app_server_speaks_json_rpc_on_the_control_socket() {
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::tungstenite::Message;
        let dir = tempfile::tempdir().unwrap();
        let socket = control_socket(dir.path());
        std::fs::create_dir_all(socket.parent().unwrap()).unwrap();
        let listener = tokio::net::UnixListener::bind(&socket).unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let mut seen = vec![];
            while let Some(Ok(Message::Text(t))) = ws.next().await {
                let m: Value = serde_json::from_str(&t).unwrap();
                let method = m["method"].as_str().unwrap().to_owned();
                seen.push(method.clone());
                let Some(id) = m.get("id").cloned() else {
                    continue;
                };
                let answer = if method == "thread/queue/start" {
                    json!({ "id": id, "error": { "code": -32000, "message": "thread has an Active or pending turn" } })
                } else {
                    json!({ "id": id, "result": { "ok": method } })
                };
                ws.send(Message::Text(answer.to_string())).await.unwrap();
            }
            seen
        });
        let mut conn = AppServer::open(&socket).await.unwrap();
        assert_eq!(
            conn.call("thread/resume", json!({ "threadId": THREAD }))
                .await,
            Ok(json!({ "ok": "thread/resume" }))
        );
        let err = conn
            .call("thread/queue/start", json!({ "threadId": THREAD }))
            .await
            .unwrap_err();
        assert!(queue_already_running(&err));
        drop(conn);
        assert_eq!(
            server.await.unwrap(),
            [
                "initialize",
                "initialized",
                "thread/resume",
                "thread/queue/start"
            ]
        );
    }

    fn p(pid: u32, ppid: u32, start: Option<i64>, args: &str) -> Proc {
        Proc {
            pid,
            ppid,
            start,
            args: args.into(),
        }
    }

    #[test]
    fn a_window_restart_is_proven_only_by_a_codex_resume_of_this_thread() {
        let aborted = ms("2026-12-18T09:00:10Z");
        let later_ms = ms("2026-12-18T09:30:00Z");
        let later = Some(later_ms);
        let argv_of = |pid: u32| -> Option<Vec<String>> {
            let words: &[&str] = match pid {
                11 => &["/opt/codex", "resume", THREAD, "-a", "never"],
                12 => &["codex", "resume", OTHER],
                13 => &["codex", "-a", "never"],
                _ => return None,
            };
            Some(words.iter().map(|w| (*w).to_owned()).collect())
        };
        let one = |child: Proc| vec![p(10, 1, None, "zsh"), child];
        assert_eq!(
            window_restart_of(
                Some(10),
                &one(p(11, 10, later, "/opt/codex resume x")),
                &argv_of,
                Some("/opt/codex"),
                THREAD,
                aborted
            ),
            Restart::Restarted { at: later_ms }
        );
        assert_eq!(
            window_restart_of(
                Some(10),
                &one(p(11, 10, Some(aborted - 5_000), "codex resume x")),
                &argv_of,
                None,
                THREAD,
                aborted
            ),
            Restart::Live {
                at: aborted - 5_000
            }
        );
        let not_this =
            unknown("no Codex in its tmux window was started as codex resume of this thread");
        assert_eq!(
            window_restart_of(
                Some(10),
                &one(p(12, 10, later, "codex resume y")),
                &argv_of,
                None,
                THREAD,
                aborted
            ),
            not_this
        );
        assert_eq!(
            window_restart_of(
                Some(10),
                &one(p(13, 10, later, "codex -a never")),
                &argv_of,
                None,
                THREAD,
                aborted
            ),
            not_this
        );
        assert_eq!(
            window_restart_of(
                Some(10),
                &one(p(14, 10, later, "codex resume z")),
                &argv_of,
                None,
                THREAD,
                aborted
            ),
            unknown("the exact command line of the Codex in its tmux window can't be read here")
        );
        assert_eq!(
            window_restart_of(
                Some(10),
                &one(p(11, 10, None, "codex resume z")),
                &argv_of,
                None,
                THREAD,
                aborted
            ),
            unknown("its Codex process's start time can't be read")
        );
        assert_eq!(
            window_restart_of(
                Some(10),
                &one(p(15, 99, later, "codex resume z")),
                &argv_of,
                None,
                THREAD,
                aborted
            ),
            unknown("no Codex runs in its tmux window")
        );
        assert_eq!(
            window_restart_of(None, &[], &argv_of, None, THREAD, aborted),
            unknown("its tmux window is gone")
        );
    }

    #[test]
    fn ps_start_times_read_as_utc() {
        let got = proc_line(" 4242     1 Fri Dec 18 09:30:00 2026 /opt/codex resume x").unwrap();
        assert_eq!(got.start, Some(ms("2026-12-18T09:30:00Z")));
        assert_eq!(got.args, "/opt/codex resume x");
        assert_eq!(
            proc_line("7 1 Tue Dec  8 01:02:03 2026 codex")
                .unwrap()
                .start,
            Some(ms("2026-12-08T01:02:03Z"))
        );
    }
}
