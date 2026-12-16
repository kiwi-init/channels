//! The agent loop (TS src/cli/commands/loop.ts, src/loop/run.ts) inside the daemon: one loop per
//! seat, all in this process. A loop takes the seat's hold, waits for work, runs a harness
//! session for it, and gives the hold back when it ends or is told to stop.
//!
//! This file hosts the loops: starting one, stopping one, and the hold. What a loop does
//! between taking and giving back the hold is `drive`.

use crate::cmds::run::resolve_seat;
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
pub(crate) fn hold_again(home: &Path, seat: &LoopSeat) -> Result<(), Failure> {
    take_hold(home, seat)
}

/// Where a loop's lines go: `<home>/loops/<alias>--<handle>.log`, as `kiwi loop: <line>`.
pub struct Said {
    path: PathBuf,
}

impl Said {
    pub(crate) fn new(home: &Path, seat: &LoopSeat) -> Said {
        Said {
            path: home
                .join("loops")
                .join(format!("{}--{}.log", seat.alias, seat.me)),
        }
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
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

/// Starts the loop for a seat: takes the hold now (so a refusal is the caller's), then runs the
/// loop in the background. The hold is given back when the loop ends, however it ends.
pub fn start(shared: &Arc<Shared>, seat: LoopSeat) -> Result<(Arc<Stop>, PathBuf), Failure> {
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
        take_hold(&shared.home, &seat)?;
        running.insert(
            key.clone(),
            Running {
                stop: stop.clone(),
                harness: seat.harness.clone(),
                since: config::now_ms(),
            },
        );
    }
    let said = Said::new(&shared.home, &seat);
    let log = said.path().to_path_buf();
    said.say(&format!(
        "holding {} in {}; waiting for work",
        seat.me, seat.alias
    ));
    let (sh, st) = (shared.clone(), stop.clone());
    tokio::spawn(async move {
        if let Err(e) = drive(&sh, &seat, &st, &said).await {
            said.say(&format!("the loop ended: {}", e.error));
        }
        st.set_busy(false);
        said.say(&if give_back(&sh.home, &seat) {
            format!("released {} in {}", seat.me, seat.alias)
        } else {
            format!("{} in {} wasn't held by this loop", seat.me, seat.alias)
        });
        sh.loops.running.lock().unwrap().remove(&key);
    });
    Ok((stop, log))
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

/// `kiwi loop`: start this seat's loop here, in the daemon; `--stop` ends it.
pub async fn cmd(shared: &Arc<Shared>, c: &CmdParams) -> Out {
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
    let (alias, me) = resolve_seat(shared, c, None, "")?;
    if flag(c, "stop") {
        return if shared.loops.stop(&alias, &me) {
            done(
                format!("asked {me} in {alias} to stop looping"),
                json!({ "handle": me, "alias": alias, "stopping": true }),
            )
        } else {
            done(
                format!("{me} in {alias} isn't looping"),
                json!({ "handle": me, "alias": alias, "stopping": false }),
            )
        };
    }
    let model = arg(c, "model")
        .filter(|m| *m != "default")
        .map(str::to_string);
    let effort = arg(c, "effort").map(str::to_string);
    let token = new_token()?;
    let seat = LoopSeat {
        alias: alias.clone(),
        me: me.clone(),
        dir: c.cwd.clone(),
        harness: harness.to_string(),
        model,
        effort,
        token,
        env: env_of(c),
    };
    let (_, log) = start(shared, seat)?;
    done(
        format!(
            "{me} in {alias} loops on {harness}; its lines are in {}",
            log.display()
        ),
        json!({ "handle": me, "alias": alias, "harness": harness, "log": log }),
    )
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
