//! The agent loop (TS src/cli/commands/loop.ts, src/loop/run.ts) inside the daemon: one loop per
//! seat, all in this process. A loop takes the seat's hold, waits for work, runs a harness
//! session for it, and gives the hold back when it ends or is told to stop.
//!
//! This file hosts the loops: starting one, stopping one, and the hold. What a loop does
//! between taking and giving back the hold is `drive`.

use crate::cmds::run::resolve_seat_off_thread;
use crate::cmds::stream::Frames;
use crate::cmds::{Out, arg, done, fail};
use crate::hooks::config;
use crate::hooks::procs::{Procs, System};
use crate::hooks::seats::key_of;
use crate::{Failure, Shared};
use kiwi_core::seat_hold::{self, Change};
use kiwi_ipc::CmdParams;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::Notify;

/// The harnesses a loop starts (`LOOP_HARNESSES` in src/loop/recipes.ts).
pub const LOOP_HARNESSES: [&str; 7] =
    ["claude", "codex", "gemini", "grok", "mimo", "kimi", "zcode"];

pub fn is_loop_harness(h: &str) -> bool {
    LOOP_HARNESSES.contains(&h)
}

fn usage() -> String {
    format!(
        "usage: kiwi loop [--harness {}] [--model ID] [--effort LEVEL] (from the seat's folder) · kiwi loop --stop",
        LOOP_HARNESSES.join("|")
    )
}

/// Everything a loop needs to know about its seat.
#[derive(Clone, Debug)]
pub struct LoopSeat {
    pub alias: String,
    pub me: String,
    /// The seat's folder: sessions start here.
    pub dir: PathBuf,
    pub harness: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    /// The seat token whose hash holds the seat.
    pub token: String,
    /// The environment of the command that started the loop, for the sessions it launches.
    pub env: BTreeMap<String, String>,
    pub bin: String,
}

/// What the owner of a loop can tell it: stop, and whether a session is running (a session
/// ends the loop only by its own end, or by a stop that waits for it).
#[derive(Default)]
pub struct Stop {
    asked: AtomicBool,
    busy: AtomicBool,
    wake: Notify,
}

impl Stop {
    pub fn asked(&self) -> bool {
        self.asked.load(Ordering::SeqCst)
    }

    pub fn ask(&self) {
        self.asked.store(true, Ordering::SeqCst);
        self.wake.notify_waiters();
    }

    pub fn busy(&self) -> bool {
        self.busy.load(Ordering::SeqCst)
    }

    pub fn set_busy(&self, on: bool) {
        self.busy.store(on, Ordering::SeqCst);
    }

    /// Sleeps for `d`, or until a stop is asked.
    pub async fn pause(&self, d: std::time::Duration) {
        if self.asked() {
            return;
        }
        let woken = self.wake.notified();
        tokio::pin!(woken);
        woken.as_mut().enable();
        if self.asked() {
            return;
        }
        tokio::select! {
            _ = tokio::time::sleep(d) => {}
            _ = woken => {}
        }
    }
}

struct Running {
    stop: Arc<Stop>,
    harness: String,
    since: i64,
}

/// The loops of this daemon, by (channel alias, handle).
#[derive(Default)]
pub struct LoopHost {
    running: Mutex<BTreeMap<(String, String), Running>>,
}

impl LoopHost {
    pub fn is_running(&self, alias: &str, me: &str) -> bool {
        self.running
            .lock()
            .unwrap()
            .contains_key(&(alias.to_string(), me.to_string()))
    }

    /// Asks a loop to stop. False when none runs for the seat.
    pub fn stop(&self, alias: &str, me: &str) -> bool {
        match self
            .running
            .lock()
            .unwrap()
            .get(&(alias.to_string(), me.to_string()))
        {
            Some(r) => {
                r.stop.ask();
                true
            }
            None => false,
        }
    }

    /// Asks every loop to stop (the daemon is going down).
    pub fn stop_all(&self) {
        for r in self.running.lock().unwrap().values() {
            r.stop.ask();
        }
    }

    fn list(&self) -> Vec<Value> {
        self.running
            .lock()
            .unwrap()
            .iter()
            .map(|((alias, me), r)| {
                json!({ "alias": alias, "as": me, "harness": r.harness, "since": r.since, "busy": r.stop.busy() })
            })
            .collect()
    }
}

/// A fresh seat token: 32 random bytes, hex. Only its hash is stored.
fn new_token() -> Result<String, Failure> {
    let mut buf = [0u8; 32];
    getrandom::getrandom(&mut buf)
        .map_err(|e| fail(format!("no randomness for a seat token: {e}")))?;
    Ok(buf.iter().map(|b| format!("{b:02x}")).collect())
}

/// `holderGone`: a hold whose holder process is dead, or whose pid now belongs to another
/// process. A hold with no recorded holder is never gone.
fn holder_gone(b: &Map<String, Value>) -> bool {
    let Some(holder) = b
        .get("hold")
        .and_then(|h| h.get("holder"))
        .and_then(Value::as_object)
    else {
        return false;
    };
    let Some(pid) = holder.get("pid").and_then(Value::as_u64) else {
        return true;
    };
    let pid = pid as u32;
    if !System.alive(pid) {
        return true;
    }
    match System.start(pid) {
        Some(started) => Some(started.as_str()) != holder.get("started").and_then(Value::as_str),
        None => false,
    }
}

/// Takes the seat for this loop's token, with this daemon as the holder.
fn take_hold(home: &Path, seat: &LoopSeat) -> Result<(), Failure> {
    let key = key_of(&seat.token);
    let pid = std::process::id();
    let started = System.start(pid).unwrap_or_default();
    let now = config::now_ms();
    let change = config::update(home, |cfg| {
        seat_hold::hold_by(
            cfg,
            &seat.alias,
            &seat.me,
            &key,
            now,
            (pid as u64, &started),
            holder_gone,
        )
    })
    .map_err(fail)?;
    held_or_fail(change, seat)
}

/// Gives the seat back. `NotHeld` (someone released it first) is not an error here.
fn give_back(home: &Path, seat: &LoopSeat) -> bool {
    let key = key_of(&seat.token);
    matches!(
        config::update(home, |cfg| seat_hold::release(
            cfg,
            &seat.alias,
            &seat.me,
            &key,
            holder_gone
        )),
        Ok(Change::Changed(_))
    )
}

/// `heldOrDie`: a hold change that must have happened.
pub(crate) fn held_or_fail(change: Change, seat: &LoopSeat) -> Result<(), Failure> {
    let (me, alias) = (&seat.me, &seat.alias);
    match change {
        Change::Changed(_) => Ok(()),
        Change::NoSeat => Err(fail(format!(
            "{me} has no seat in {alias} on this computer: kiwi join from this folder first"
        ))),
        Change::NotHeld => Err(fail(format!("{me} in {alias} lost its hold"))),
        Change::OtherHolder => Err(fail(format!("{me} in {alias} is held by another loop"))),
    }
}

/// Re-takes the hold between sessions: the session may have moved the seat's record.
pub(crate) async fn hold_again(home: &Path, seat: &LoopSeat) -> Result<(), Failure> {
    let (home, seat) = (home.to_path_buf(), seat.clone());
    tokio::task::spawn_blocking(move || take_hold(&home, &seat))
        .await
        .unwrap_or_else(|e| Err(fail(format!("taking the hold again stopped: {e}"))))
}

/// Where a loop's lines go: `<home>/loops/<alias>--<handle>.log`, as `kiwi loop: <line>`.
/// A caller following the loop in the foreground (`kiwi loop`) gets each line too.
pub struct Said {
    path: PathBuf,
    tell: tokio::sync::broadcast::Sender<String>,
}

impl Said {
    pub(crate) fn new(home: &Path, seat: &LoopSeat) -> Said {
        Said {
            path: home
                .join("loops")
                .join(format!("{}--{}.log", seat.alias, seat.me)),
            tell: tokio::sync::broadcast::channel(256).0,
        }
    }

    /// The lines said from now on; closes when the loop ends.
    pub fn follow(&self) -> tokio::sync::broadcast::Receiver<String> {
        self.tell.subscribe()
    }

    pub fn say(&self, line: &str) {
        use std::io::Write;
        if let Some(dir) = self.path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let stamp = jiff::Timestamp::now().to_string();
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)
        {
            let _ = writeln!(f, "{stamp} kiwi loop: {line}");
        }
        let _ = self.tell.send(format!("kiwi loop: {line}"));
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

/// Starts the loop for a seat: takes the hold now (so a refusal is the caller's), then runs the
/// loop in the background. The hold is given back when the loop ends, however it ends.
pub async fn start(shared: &Arc<Shared>, seat: LoopSeat) -> Result<Begun, Failure> {
    if shared
        .agent(&seat.alias, &seat.me)
        .is_some_and(|h| h.spec.harness != "none" && h.spec.headless)
    {
        return Err(Failure {
            error: format!(
                "{} in {} is a headless agent: it starts by itself when something is new for it",
                seat.me, seat.alias
            ),
            fix: Some(format!(
                "kiwi agent end {} --channel {}",
                seat.me, seat.alias
            )),
            exit: None,
        });
    }
    let key = (seat.alias.clone(), seat.me.clone());
    let stop = Arc::new(Stop::default());
    {
        let mut running = shared.loops.running.lock().unwrap();
        if running.contains_key(&key) {
            return Err(fail(format!(
                "{} in {} is looping already (kiwi loop --stop ends it)",
                seat.me, seat.alias
            )));
        }
        running.insert(
            key.clone(),
            Running {
                stop: stop.clone(),
                harness: seat.harness.clone(),
                since: config::now_ms(),
            },
        );
    }
    let mut reserved = Reserved {
        host: &shared.loops,
        key: Some(key.clone()),
    };
    {
        let (home, seat) = (shared.home.clone(), seat.clone());
        crate::codex_queue::on_blocking_pool(move || take_hold(&home, &seat))
            .await
            .unwrap_or_else(|e| Err(fail(format!("taking the hold stopped ({e})"))))?;
    }
    let said = Said::new(&shared.home, &seat);
    let log = said.path().to_path_buf();
    let lines = said.follow();
    said.say(&format!(
        "holding {} in {}; waiting for work",
        seat.me, seat.alias
    ));
    let (sh, st) = (shared.clone(), stop.clone());
    reserved.key = None;
    tokio::spawn(async move {
        if let Err(e) = drive(&sh, &seat, &st, &said).await {
            said.say(&format!("the loop ended: {}", e.error));
        }
        st.set_busy(false);
        let back = {
            let (home, seat) = (sh.home.clone(), seat.clone());
            tokio::task::spawn_blocking(move || give_back(&home, &seat))
                .await
                .unwrap_or(false)
        };
        said.say(&if back {
            format!("released {} in {}", seat.me, seat.alias)
        } else {
            format!("{} in {} wasn't held by this loop", seat.me, seat.alias)
        });
        sh.loops.running.lock().unwrap().remove(&key);
    });
    Ok(Begun { stop, log, lines })
}

pub(crate) fn has_a_loop(alias: &str, me: &str) -> Failure {
    Failure {
        error: format!("{me} in {alias} is run by a loop, and two sessions can't share one seat"),
        fix: Some(format!("kiwi loop --stop -c {alias} --as {me}")),
        exit: None,
    }
}

struct Reserved<'a> {
    host: &'a LoopHost,
    key: Option<(String, String)>,
}

impl Drop for Reserved<'_> {
    fn drop(&mut self) {
        if let Some(key) = self.key.take() {
            self.host
                .running
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .remove(&key);
        }
    }
}

/// A loop just started: how to stop it, where its lines go, and the lines themselves.
pub struct Begun {
    pub stop: Arc<Stop>,
    pub log: PathBuf,
    pub lines: tokio::sync::broadcast::Receiver<String>,
}

/// What a loop does while it holds the seat: cycles of waiting for work and running a session.
async fn drive(
    shared: &Arc<Shared>,
    seat: &LoopSeat,
    stop: &Arc<Stop>,
    said: &Said,
) -> Result<(), Failure> {
    let launcher = driver::TmuxLauncher::new(shared);
    match recipe::recipe_for(&seat.harness, &seat.env, &seat.dir) {
        Some(recipe) => driver::cycles(shared, seat, stop, said, recipe.as_ref(), &launcher).await,
        None => Err(fail(format!("the loop doesn't start {} yet", seat.harness))),
    }
}

fn env_of(c: &CmdParams) -> BTreeMap<String, String> {
    c.env
        .iter()
        .filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_string())))
        .collect()
}

fn flag(c: &CmdParams, k: &str) -> bool {
    c.args.get(k).and_then(Value::as_bool) == Some(true)
}

/// `kiwi loop --stop`, and the checks and seat of a `kiwi loop` that starts one: `Err` is the
/// refusal, `Ok(Err(out))` the answer to `--stop`, `Ok(Ok(seat))` the loop to start.
async fn prepare(shared: &Arc<Shared>, c: &CmdParams) -> Result<Result<LoopSeat, Value>, Failure> {
    if c.args
        .get("_")
        .and_then(Value::as_array)
        .is_some_and(|a| !a.is_empty())
    {
        return Err(fail(usage()));
    }
    let harness = arg(c, "harness").unwrap_or("claude");
    if !is_loop_harness(harness) {
        return Err(fail(format!(
            "{}: the loop doesn't start {harness} yet",
            usage()
        )));
    }
    let (alias, me) = resolve_seat_off_thread(shared, c, None, "").await?;
    if flag(c, "stop") {
        return Ok(Err(if shared.loops.stop(&alias, &me) {
            json!({ "text": format!("asked {me} in {alias} to stop looping"), "data": { "handle": me, "alias": alias, "stopping": true } })
        } else {
            json!({ "text": format!("{me} in {alias} isn't looping"), "data": { "handle": me, "alias": alias, "stopping": false } })
        }));
    }
    let env = env_of(c);
    let recipe = recipe::recipe_for(harness, &env, &c.cwd)
        .ok_or_else(|| fail(format!("the loop doesn't start {harness} yet")))?;
    if recipe.screen("").is_some() {
        let version = tmux_version(&env);
        if !kiwi_core::loop_recipes::tmux_pastes_flag(&version) {
            let shown = if version.is_empty() {
                "unknown"
            } else {
                version.as_str()
            };
            return Err(fail(format!(
                "{}'s first prompt needs tmux 3.7 or newer, to know when it can paste; this tmux is {shown}",
                recipe.label()
            )));
        }
    }
    if arg(c, "effort").is_some() && !recipe.takes_effort() {
        return Err(fail(format!(
            "{} keeps its effort per model in its own settings: drop --effort",
            recipe.label()
        )));
    }
    if arg(c, "model").is_some() && !recipe.takes_model() {
        return Err(fail(format!(
            "{} takes its model from its own settings (/model in a session): drop --model",
            recipe.label()
        )));
    }
    let bin = driver::find_program(recipe.as_ref(), &env)
        .await
        .map_err(fail)?;
    let model = arg(c, "model")
        .filter(|m| *m != "default")
        .map(str::to_string);
    let effort = arg(c, "effort").map(str::to_string);
    Ok(Ok(LoopSeat {
        alias,
        me,
        dir: c.cwd.clone(),
        harness: harness.to_string(),
        model,
        effort,
        token: new_token()?,
        env,
        bin,
    }))
}

/// The tmux a typed first prompt goes through: `tmux -V`, else what a running server reports.
fn tmux_version(env: &BTreeMap<String, String>) -> String {
    let run = |args: &[&str]| -> String {
        let mut cmd = std::process::Command::new("tmux");
        if let Some(p) = env.get("PATH") {
            cmd.env("PATH", p);
        }
        cmd.args(args)
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .unwrap_or_default()
    };
    let v = run(&["-V"]);
    let v = v.strip_prefix("tmux ").unwrap_or(&v).trim().to_string();
    if !v.is_empty() {
        return v;
    }
    run(&["display-message", "-p", "#{version}"])
}

fn answer(v: Value) -> Out {
    done(
        v["text"].as_str().unwrap_or_default().to_string(),
        v["data"].clone(),
    )
}

/// `kiwi loop` with no caller to follow it (`--stop`, and the daemon's own tests): starts the
/// seat's loop in the daemon and answers at once.
pub async fn cmd(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let seat = match prepare(shared, c).await? {
        Err(v) => return answer(v),
        Ok(seat) => seat,
    };
    let (me, alias, harness) = (seat.me.clone(), seat.alias.clone(), seat.harness.clone());
    let begun = start(shared, seat).await?;
    done(
        format!(
            "{me} in {alias} loops on {harness}; its lines are in {}",
            begun.log.display()
        ),
        json!({ "handle": me, "alias": alias, "harness": harness, "log": begun.log }),
    )
}

/// Whether `c` is a `kiwi loop` that runs in the foreground: every one but `--stop`.
pub fn streams(c: &CmdParams) -> bool {
    c.path == ["agent", "loop"] && !flag(c, "stop")
}

/// `kiwi loop` (`run.ts` with its caller in the foreground): starts the seat's loop, prints its
/// lines on the caller's stderr, and stops it when the caller goes (Ctrl-C, SIGTERM, a closed
/// terminal). The seat is given back once the loop is over.
pub async fn stream_cmd(shared: &Arc<Shared>, f: &Frames, c: &CmdParams) -> Option<Out> {
    if !streams(c) {
        return None;
    }
    let seat = match prepare(shared, c).await {
        Err(e) => return Some(Err(e)),
        Ok(Err(v)) => return Some(answer(v)),
        Ok(Ok(seat)) => seat,
    };
    let mut begun = match start(shared, seat).await {
        Ok(b) => b,
        Err(e) => return Some(Err(e)),
    };
    use tokio::sync::broadcast::error::RecvError;
    loop {
        tokio::select! {
            line = begun.lines.recv() => match line {
                Ok(line) => {
                    f.err(&line);
                }
                Err(RecvError::Lagged(_)) => {}
                Err(RecvError::Closed) => break,
            },
            _ = f.closed() => {
                begun.stop.ask();
                break;
            }
        }
    }
    Some(done(String::new(), json!({})))
}

/// The loops running here, for `daemon` status.
pub fn running(shared: &Shared) -> Vec<Value> {
    shared.loops.list()
}

pub mod claude;
pub mod codex;
pub mod driver;
pub mod files;
pub mod gemini;
pub mod grok;
pub mod kimi;
pub mod mimo;
pub mod recipe;
pub mod zcode;

#[cfg(test)]
mod tests;
