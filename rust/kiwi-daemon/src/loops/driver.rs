//! The loop's driver (src/loop/run.ts): wait for work, take what needs taking, run a harness
//! session for it, and watch the session until its work is over, it asks for a fresh one, or
//! it ends. The harness-specific parts are a `Recipe`; starting the process is a `Launcher`.
// Its tmux parts are unix-only; elsewhere the helpers they use sit idle.
#![cfg_attr(not(unix), allow(unused_imports, dead_code))]

use super::recipe::{Bound, Idle, Launch, Recipe, Screen, Started};
use super::{LoopSeat, Said, Stop, held_or_fail, hold_again};
use crate::Shared;
use crate::cmds::fail;
use crate::doc_wakes::DocWakes;
use crate::harness_path::{self, HarnessPath};
use crate::hooks::config;
use crate::hooks::seats::key_of;
use crate::session::holds::{Caller, called_by};
use crate::session::tasks::TaskChange;
use crate::store::now_ms;
use crate::{Failure, SeatSession};
use kiwi_core::ChannelState;
use kiwi_core::agent_state::Delivery;
use kiwi_core::loop_work::{
    Step, Wait, Work, first_prompt, next_work, step, wait_tells_to, waiting_behind, waiting_text,
    waits_due, work_name,
};
use kiwi_core::seat_hold;
use kiwi_core::send::SendOptions;
use kiwi_core::state::specs::{SpecStage, spec_lease, spec_planner, spec_stage};
use kiwi_harness::process::{Sig, kill_group};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

pub const POLL: Duration = Duration::from_secs(2);
pub const BIND: Duration = Duration::from_secs(60);
pub const IDLE_SETTLED_MS: i64 = 10_000;
pub const ANSWER_MIN_MS: i64 = 20_000;
pub const IDLE_WAIT: Duration = Duration::from_secs(15 * 60);
pub const TERM_GRACE: Duration = Duration::from_secs(15);
pub const QUICK_END_MS: i64 = 30_000;
pub const LOST_PAUSE_MAX: Duration = Duration::from_secs(60 * 60);
pub const PAUSE: Duration = Duration::from_secs(5);
pub const STARTING: Duration = Duration::from_secs(2 * 60);
pub const WAIT_TELL_MS: i64 = 30 * 60_000;
pub const CLAIM_RETRY_MS: i64 = 10 * 60_000;
pub const PLAN_TTL_S: f64 = 30.0 * 60.0;

/// A started harness process, as the driver sees it.
pub trait Child: Send + Sync {
    fn pid(&self) -> u32;
    fn alive(&self) -> bool;
    /// What the harness's window shows now.
    fn screen(&self) -> Option<String>;
    /// Whether it turned bracketed paste on (`None`: this tmux can't say).
    fn bracketed(&self) -> Option<bool>;
    fn type_text(&self, text: &str) -> bool;
    /// Sends `sig` to the process group, and ends it by force after `grace`.
    fn stop(&self, sig: Sig, grace: Duration);
}

/// Starts a harness process for a seat.
pub trait Launcher: Send + Sync {
    fn launch(
        &self,
        seat: &LoopSeat,
        argv: Vec<String>,
        env: Vec<(String, String)>,
    ) -> Result<Box<dyn Child>, String>;
}

/// The harness runs as the only window of its own detached tmux session, on a socket in the
/// daemon's home: `tmux -S <home>/loops/tmux.sock attach -t kiwi-loop-<channel>-<handle>`.
pub struct TmuxLauncher {
    home: PathBuf,
}

impl TmuxLauncher {
    pub fn new(shared: &Shared) -> TmuxLauncher {
        TmuxLauncher {
            home: shared.home.clone(),
        }
    }

    pub fn socket(home: &std::path::Path) -> PathBuf {
        home.join("loops").join("tmux.sock")
    }
}

#[cfg(unix)]
struct Pane(kiwi_harness::tmux::Pane);

#[cfg(unix)]
impl Child for Pane {
    fn pid(&self) -> u32 {
        self.0.pid()
    }
    fn alive(&self) -> bool {
        self.0.alive()
    }
    fn screen(&self) -> Option<String> {
        self.0.screen()
    }
    fn bracketed(&self) -> Option<bool> {
        self.0.bracketed()
    }
    fn type_text(&self, text: &str) -> bool {
        self.0.type_text(text)
    }
    fn stop(&self, sig: Sig, grace: Duration) {
        if matches!(sig, Sig::Term) {
            return self.0.stop(grace);
        }
        kill_group(self.0.pid(), sig);
        let pane = self.0.clone();
        tokio::spawn(async move {
            tokio::time::sleep(grace).await;
            pane.stop(Duration::ZERO);
        });
    }
}

impl Launcher for TmuxLauncher {
    fn launch(
        &self,
        seat: &LoopSeat,
        argv: Vec<String>,
        env: Vec<(String, String)>,
    ) -> Result<Box<dyn Child>, String> {
        #[cfg(not(unix))]
        {
            let _ = (seat, argv, env);
            Err("interactive loops run in a tmux pane, which this system doesn't have".into())
        }
        #[cfg(unix)]
        {
            use kiwi_harness::tmux::{TmuxHarness, TmuxSpec, start};
            let socket = Self::socket(&self.home);
            if let Some(dir) = socket.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            let bin = argv.first().cloned().unwrap_or_default();
            let mut spec = TmuxSpec::new(TmuxHarness::Other(argv), bin, &seat.dir, socket);
            spec.env = env;
            let (pane, _driver) = start(
                &spec,
                &format!("loop-{}-{}", seat.alias, seat.me),
                String::new(),
                None,
            )?;
            Ok(Box::new(Pane(pane)))
        }
    }
}

/// How a session ended (`Ended` in run.ts).
#[derive(Debug, Clone, PartialEq)]
pub enum Ended {
    Done(Work),
    Fresh(Work, kiwi_core::loop_work::FreshWhy),
    Own { lived_ms: i64 },
    Unbound { exited: bool },
    Stopped,
}

struct Seen {
    state: ChannelState,
    for_me: i64,
}

/// `look`: the channel as folded, and how much waits for this seat (messages for it, and
/// the doc wakes not told yet).
async fn look(
    shared: &Arc<Shared>,
    session: &SeatSession,
    seat: &LoopSeat,
) -> Result<Seen, Failure> {
    let d = Delivery {
        for_me: true,
        ..Default::default()
    };
    let u = {
        let mut s = session.lock().await;
        // Each look asks the relay again, as a listener's poll does: the loop holds no live
        // subscription of its own.
        s.look_again();
        s.unread(&shared.store, now_ms(), &d)
            .await
            .map_err(|e| fail(e.text()))?
    };
    let wakes = DocWakes::new(&shared.home, &seat.alias, &seat.me)
        .pending()
        .len() as i64;
    Ok(Seen {
        state: u.state,
        for_me: u.messages.len() as i64 + i64::from(u.gone.is_some()) + wakes,
    })
}

/// `setAside`: the work a claim failed on, until its retry time.
fn set_aside(claims: &mut HashMap<String, i64>) -> Vec<String> {
    let now = now_ms();
    claims.retain(|_, until| *until > now);
    let mut names: Vec<String> = claims.keys().cloned().collect();
    names.sort();
    names
}

fn first_line(text: &str) -> String {
    text.lines().next().unwrap_or("").to_string()
}

async fn claim_review(
    shared: &Arc<Shared>,
    s: &SeatSession,
    me: &str,
    task: i64,
    round: i64,
    said: &Said,
) -> bool {
    let work = Work::Reviewing { task, round };
    let change = TaskChange {
        review: Some(Some(me.to_string())),
        claim: true,
        note: Some(format!("taking round {round}'s review")),
        ..Default::default()
    };
    let taken = {
        let mut seat = s.lock().await;
        called_by(
            Caller::Loop,
            seat.task_update(&shared.store, task, change, None),
        )
        .await
    };
    match taken {
        Ok(_) => {
            said.say(&format!(
                "took {}'s review, open to anyone who hasn't worked on it",
                work_name(&work)
            ));
            true
        }
        Err(e) => {
            said.say(&format!(
                "couldn't take {}'s review ({}); other work goes first, and the loop tries again in {} minutes",
                work_name(&work),
                first_line(&e.text()),
                CLAIM_RETRY_MS / 60_000
            ));
            false
        }
    }
}

async fn claim_spec_task(shared: &Arc<Shared>, s: &SeatSession, task: i64, said: &Said) -> bool {
    let work = Work::Coding { task };
    let claimed = {
        let mut seat = s.lock().await;
        called_by(Caller::Loop, seat.task_claim(&shared.store, task)).await
    };
    match claimed {
        Ok(_) => {
            said.say(&format!(
                "took {}, open under an approved spec",
                work_name(&work)
            ));
            true
        }
        Err(e) => {
            said.say(&format!(
                "couldn't take {} ({}); the loop tries again in {} minutes",
                work_name(&work),
                first_line(&e.text()),
                CLAIM_RETRY_MS / 60_000
            ));
            false
        }
    }
}

/// `startSpec` and its log lines: the planner's lease on an approved spec.
async fn take_planning(
    shared: &Arc<Shared>,
    s: &SeatSession,
    me: &str,
    ask: i64,
    said: &Said,
) -> bool {
    let work = Work::Planning { ask };
    let mut g = s.lock().await;
    let attempt: Result<Option<String>, String> = async {
        let state = g
            .state(&shared.store, now_ms())
            .await
            .map_err(|e| e.text())?
            .state;
        let spec = state
            .specs
            .get(&ask)
            .ok_or_else(|| format!("#{ask} has no spec"))?;
        match spec_stage(&state.tasks, spec) {
            SpecStage::Draft => {
                return Err(format!(
                    "#{ask}'s spec isn't approved yet: comment on it, or wait for a person to approve it"
                ));
            }
            SpecStage::Queued => {}
            other => {
                return Err(format!(
                    "#{ask}'s spec is {}, so there's nothing to start: kiwi spec show {ask}",
                    format!("{other:?}").to_lowercase()
                ));
            }
        }
        let lease = g
            .lease(
                &shared.store,
                &spec_lease(ask),
                PLAN_TTL_S,
                Some(&format!("planning #{ask}")),
                None,
            )
            .await
            .map_err(|e| e.text())?;
        Ok(lease.holder)
    }
    .await;
    match attempt {
        Ok(Some(holder)) if holder == me => {
            said.say(&format!(
                "took {}: approved, and this seat is free",
                work_name(&work)
            ));
            true
        }
        Ok(holder) => {
            said.say(&format!(
                "{} is planning {}",
                holder.unwrap_or_else(|| "someone".into()),
                work_name(&work)
            ));
            false
        }
        Err(why) => {
            said.say(&format!(
                "couldn't take {} ({}); the loop tries again in {} minutes",
                work_name(&work),
                first_line(&why),
                CLAIM_RETRY_MS / 60_000
            ));
            false
        }
    }
}

pub fn lost_pause(lost: u32) -> Duration {
    let first = Duration::from_millis(QUICK_END_MS as u64);
    first
        .saturating_mul(2u32.saturating_pow(lost.saturating_sub(1)))
        .min(LOST_PAUSE_MAX)
}

pub fn lost_in_a_row(lost: u32, ended: &Ended) -> u32 {
    match ended {
        Ended::Unbound { .. } => lost.saturating_add(1),
        Ended::Done(_) | Ended::Fresh(..) | Ended::Own { .. } | Ended::Stopped => 0,
    }
}

fn in_words(d: Duration) -> String {
    match d.as_secs() {
        s if s < 120 => format!("{s}s"),
        s => format!("{} minutes", s / 60),
    }
}

/// The cycles of one loop, until it is asked to stop.
pub async fn cycles(
    shared: &Arc<Shared>,
    seat: &LoopSeat,
    stop: &Arc<Stop>,
    said: &Said,
    recipe: &dyn Recipe,
    launcher: &dyn Launcher,
) -> Result<(), Failure> {
    let mut claims: HashMap<String, i64> = HashMap::new();
    let mut lost = 0;
    let session = shared
        .session(&seat.alias, &seat.me)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    while !stop.asked() {
        let mut seen = look(shared, &session, seat).await?;
        let mut work = next_work(&seen.state, &seat.me, seen.for_me, &set_aside(&mut claims));
        while !stop.asked() && work.is_none() {
            stop.pause(POLL).await;
            if stop.asked() {
                break;
            }
            seen = look(shared, &session, seat).await?;
            work = next_work(&seen.state, &seat.me, seen.for_me, &set_aside(&mut claims));
        }
        let Some(work) = work else { break };
        if stop.asked() {
            break;
        }
        let retry = now_ms() + CLAIM_RETRY_MS;
        match &work {
            Work::Reviewing { task, round }
                if seen.state.tasks.get(task).and_then(|t| t.review.as_deref()) == Some("*") =>
            {
                if !claim_review(shared, &session, &seat.me, *task, *round, said).await {
                    claims.insert(work_name(&work), retry);
                }
                continue;
            }
            Work::Coding { task }
                if seen
                    .state
                    .tasks
                    .get(task)
                    .is_some_and(|t| t.owner.is_none()) =>
            {
                if !claim_spec_task(shared, &session, *task, said).await {
                    claims.insert(work_name(&work), retry);
                }
                continue;
            }
            Work::Planning { ask }
                if spec_planner(&seen.state, *ask).as_deref() != Some(seat.me.as_str()) =>
            {
                if !take_planning(shared, &session, &seat.me, *ask, said).await {
                    claims.insert(work_name(&work), retry);
                }
                continue;
            }
            _ => {}
        }
        let known = {
            let mut s = session.lock().await;
            let view = s
                .state(&shared.store, now_ms())
                .await
                .map_err(|e| fail(e.text()))?;
            s.start_messages(&view.messages, &seen.state).await
        };
        let prompt = first_prompt(
            &work,
            &seen.state,
            &seat.me,
            &seat.alias,
            now_ms(),
            "kiwi",
            Some(&known),
        );
        let ended = run_session(
            shared,
            seat,
            &session,
            &work,
            &prompt,
            stop,
            &mut claims,
            said,
            recipe,
            launcher,
        )
        .await?;
        hold_again(&shared.home, seat).await?;
        lost = lost_in_a_row(lost, &ended);
        match &ended {
            Ended::Done(w) => said.say(&format!("{} is over; its session ended", work_name(w))),
            Ended::Fresh(w, why) => said.say(&match why {
                kiwi_core::loop_work::FreshWhy::Took => format!(
                    "the session took on {}; a fresh session starts for it",
                    work_name(w)
                ),
                kiwi_core::loop_work::FreshWhy::Checkpoint => format!(
                    "{} asked for a fresh session; the next one starts from its checkpoint",
                    work_name(w)
                ),
            }),
            Ended::Unbound { exited } => {
                let pause = lost_pause(lost);
                let what = if *exited {
                    "the session ended before it reported its id"
                } else {
                    "the session never reported its id; ended it"
                };
                said.say(&format!(
                    "{what}, and the next one starts in {}",
                    in_words(pause)
                ));
                stop.pause(pause).await;
            }
            Ended::Own { lived_ms } => {
                let pause = if *lived_ms < QUICK_END_MS {
                    Duration::from_millis(QUICK_END_MS as u64)
                } else {
                    PAUSE
                };
                said.say(&format!(
                    "the session ended by itself; the next one starts in {}s",
                    pause.as_secs()
                ));
                stop.pause(pause).await;
            }
            Ended::Stopped => {}
        }
    }
    Ok(())
}

/// The environment a session starts with: the caller's, without this seat's token and
/// without other agents' session markers, and the seat's own.
pub fn session_env(seat: &LoopSeat, first: &Work) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = seat
        .env
        .iter()
        .filter(|(k, _)| {
            k.as_str() != "KIWI_SEAT_TOKEN"
                && k.as_str() != "CHANNELS_SEAT_TOKEN"
                && k.as_str() != "KIWI_CHANNEL"
                && !kiwi_harness::env::SESSION_MARKERS.contains(&k.as_str())
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    env.push(("KIWI_CHANNEL".into(), seat.alias.clone()));
    env.push(("KIWI_AS".into(), seat.me.clone()));
    env.push(("KIWI_LOOP".into(), "1".into()));
    if let Work::Coding { task } = first {
        env.push(("KIWI_LOOP_TASK".into(), task.to_string()));
    }
    env
}

fn nonce() -> String {
    let mut b = [0u8; 9];
    let _ = getrandom::getrandom(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// The shell a session starts under, so it has the user's login PATH: `loginArgv`.
fn login_argv(env: &[(String, String)], argv: Vec<String>) -> Vec<String> {
    let shell = env
        .iter()
        .find(|(k, _)| k == "SHELL")
        .map(|(_, v)| v.as_str())
        .filter(|s| s.starts_with('/'))
        .unwrap_or("/bin/sh");
    let name = shell.rsplit('/').next().unwrap_or(shell);
    let posix = ["sh", "bash", "zsh", "ksh", "mksh", "dash", "yash"];
    let mut out = if name == "fish" {
        vec![shell.to_string(), "-ilc".into(), "exec $argv".into()]
    } else if posix.contains(&name) {
        vec![
            shell.to_string(),
            "-ilc".into(),
            "exec \"$@\"".into(),
            "kiwi-launch".into(),
        ]
    } else {
        vec![
            "/bin/sh".into(),
            "-ilc".into(),
            "exec \"$@\"".into(),
            "kiwi-launch".into(),
        ]
    };
    out.extend(argv);
    out
}

pub(crate) fn never_bound(exited: bool, stop: &Stop) -> Ended {
    if stop.asked() {
        Ended::Stopped
    } else {
        Ended::Unbound { exited }
    }
}

/// `typeFirst`: a harness that takes its first prompt typed into its window gets it once
/// its screen is ready and the window can paste. False when it never got there.
pub(crate) async fn type_first(
    recipe: &dyn Recipe,
    child: &dyn Child,
    text: &str,
    stop: &Stop,
    said: &Said,
) -> bool {
    let mut told = false;
    let mut saw_ready = false;
    let mut deadline = tokio::time::Instant::now() + STARTING;
    while child.alive() && !stop.asked() {
        let screen = recipe
            .screen(&child.screen().unwrap_or_default())
            .unwrap_or(Screen::Starting);
        if screen == Screen::Ready {
            match child.bracketed() {
                Some(true) | None => return child.type_text(text),
                Some(false) => saw_ready = true,
            }
        }
        if screen == Screen::Trust {
            deadline = tokio::time::Instant::now() + STARTING;
            if !told {
                told = true;
                said.say(&format!(
                    "waiting for you to answer the trust prompt in this window (pid {})",
                    child.pid()
                ));
            }
        } else if tokio::time::Instant::now() > deadline {
            let minutes = STARTING.as_secs() / 60;
            said.say(&if saw_ready {
                format!(
                    "the session showed its ready screen, but tmux never reported bracketed paste on within {minutes} minutes"
                )
            } else {
                format!("the session never showed its ready screen within {minutes} minutes")
            });
            return false;
        }
        stop.pause(Duration::from_millis(500)).await;
    }
    false
}

/// `answered`: a messages session whose harness has been idle a while with nothing waiting.
fn answered(started: &Started, since: i64, for_me: i64) -> bool {
    let now = now_ms();
    let c: Idle = (started.idle)();
    for_me == 0
        && now - since >= ANSWER_MIN_MS
        && c.idle
        && c.since.is_some_and(|s| now - s >= IDLE_SETTLED_MS)
}

/// Where the fresh-session ask is kept (`fresh/<alias>~<handle>.json`, as src/loop/fresh.ts).
pub fn fresh_file(home: &std::path::Path, alias: &str, me: &str) -> PathBuf {
    let enc = |s: &str| {
        s.bytes()
            .map(|b| match b {
                b'A'..=b'Z'
                | b'a'..=b'z'
                | b'0'..=b'9'
                | b'-'
                | b'_'
                | b'.'
                | b'!'
                | b'~'
                | b'*'
                | b'\''
                | b'('
                | b')' => (b as char).to_string(),
                _ => format!("%{b:02X}"),
            })
            .collect::<String>()
    };
    home.join("fresh")
        .join(format!("{}~{}.json", enc(alias), enc(me)))
}

/// `freshAsked`: the task a session asked a fresh session for since `since`.
pub fn fresh_asked(home: &std::path::Path, alias: &str, me: &str, since: i64) -> Option<i64> {
    let v: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(fresh_file(home, alias, me)).ok()?).ok()?;
    let (task, at) = (v.get("task")?.as_i64()?, v.get("at")?.as_i64()?);
    (at >= since).then_some(task)
}

fn clear_fresh(home: &std::path::Path, alias: &str, me: &str) {
    let _ = std::fs::remove_file(fresh_file(home, alias, me));
}

/// Binds the held seat to the session that started, as a loop (`bindHeldSeat`).
async fn bind_held(shared: &Shared, seat: &LoopSeat, to: &Bound) -> Result<(), Failure> {
    let (home, seat) = (shared.home.clone(), seat.clone());
    let to = to.clone();
    crate::codex_queue::on_blocking_pool(move || bind_held_now(&home, &seat, &to))
        .await
        .map_err(|e| fail(format!("binding the held seat stopped ({e})")))?
}

fn bind_held_now(home: &std::path::Path, seat: &LoopSeat, to: &Bound) -> Result<(), Failure> {
    let key = key_of(&seat.token);
    let bound = seat_hold::Bound {
        harness: to.harness.clone(),
        session: to.session.clone(),
        pid: to.pid,
        served: to.served.clone(),
    };
    let now = config::now_ms();
    let change = config::update(home, |cfg| {
        seat_hold::bind_by_loop(cfg, &seat.alias, &seat.me, &key, &bound, now, |_| false)
    })
    .map_err(fail)?;
    held_or_fail(change, seat)
}

#[allow(clippy::too_many_arguments)]
async fn run_session(
    shared: &Arc<Shared>,
    seat: &LoopSeat,
    s: &SeatSession,
    first: &Work,
    prompt: &str,
    stop: &Arc<Stop>,
    claims: &mut HashMap<String, i64>,
    said: &Said,
    recipe: &dyn Recipe,
    launcher: &dyn Launcher,
) -> Result<Ended, Failure> {
    let nonce = nonce();
    let launched = [
        Some(prompt.to_string()),
        recipe.first_line(),
        Some(format!("(Kiwi loop launch {nonce})")),
    ]
    .into_iter()
    .flatten()
    .collect::<Vec<_>>()
    .join("\n\n");
    let argv = recipe.argv(&Launch {
        bin: &seat.bin,
        model: seat.model.as_deref(),
        effort: seat.effort.as_deref(),
        prompt: &launched,
    });
    let env = session_env(seat, first);
    let argv = login_argv(&env, argv);
    if let Some(note) = recipe.hooks(&shared.home) {
        said.say(&format!("{}'s Kiwi hooks: {note}", recipe.label()));
    }
    let started_at = now_ms();
    let child = launcher.launch(seat, argv, env).map_err(fail)?;
    stop.set_busy(true);
    said.say(&format!(
        "{}: started {} (pid {})",
        work_name(first),
        recipe.label(),
        child.pid()
    ));
    let result = watch(
        shared,
        seat,
        s,
        first,
        stop,
        claims,
        said,
        recipe,
        child.as_ref(),
        &launched,
        &nonce,
        started_at,
    )
    .await;
    // Whatever happened, no session outlives its cycle.
    if child.alive() {
        child.stop(recipe.stop_signal(), TERM_GRACE);
        let late = tokio::time::Instant::now() + TERM_GRACE + Duration::from_secs(2);
        while child.alive() && tokio::time::Instant::now() < late {
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }
    stop.set_busy(false);
    result
}

pub(crate) async fn find_program(
    recipe: &dyn Recipe,
    env: &std::collections::BTreeMap<String, String>,
) -> Result<String, String> {
    let (harness, program) = (recipe.harness(), recipe.program());
    let caller = env.get("PATH").cloned();
    harness_path::lookup(
        HarnessPath::here(),
        caller,
        harness_path::LOOKUP_WAIT,
        move |at, caller| which_in(harness, program, caller, at),
    )
    .await
    .found(program, "isn't on your login shell's PATH")
}

pub(crate) fn which_in(
    harness: &str,
    program: &str,
    caller: Option<&str>,
    at: &HarnessPath,
) -> Option<String> {
    let kind = <kiwi_harness::HarnessKind as std::str::FromStr>::from_str(harness).ok();
    match kind {
        Some(k) => at.find(k, caller).map(|p| p.to_string_lossy().into_owned()),
        None => at
            .dirs(caller)
            .into_iter()
            .map(|d| PathBuf::from(d).join(program))
            .find(|f| f.is_file())
            .map(|p| p.to_string_lossy().into_owned()),
    }
}

#[allow(clippy::too_many_arguments)]
async fn watch(
    shared: &Arc<Shared>,
    seat: &LoopSeat,
    s: &SeatSession,
    first: &Work,
    stop: &Arc<Stop>,
    claims: &mut HashMap<String, i64>,
    said: &Said,
    recipe: &dyn Recipe,
    child: &dyn Child,
    launched: &str,
    nonce: &str,
    started_at: i64,
) -> Result<Ended, Failure> {
    let mut found: Option<Started> = None;
    // `end`: the session leaves when it is idle (up to a while), then is stopped.
    macro_rules! end {
        ($why:expr) => {{
            let why: Ended = $why;
            if child.alive() {
                hold_again(&shared.home, seat).await?;
                let until = if matches!(why, Ended::Done(_) | Ended::Fresh(..)) {
                    tokio::time::Instant::now() + IDLE_WAIT
                } else {
                    tokio::time::Instant::now()
                };
                while child.alive()
                    && !stop.asked()
                    && tokio::time::Instant::now() < until
                    && !found.as_ref().is_some_and(|f| (f.idle)().idle)
                {
                    tokio::time::sleep(POLL).await;
                }
            }
            return Ok(why);
        }};
    }
    if recipe.screen("").is_some() && !type_first(recipe, child, launched, stop, said).await {
        end!(never_bound(!child.alive(), stop));
    }
    let binding = tokio::time::Instant::now();
    while found.is_none() && child.alive() && !stop.asked() && binding.elapsed() < BIND {
        found = recipe.started(child.pid(), started_at, nonce);
        if found.is_none() {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
    let Some(live) = found.take() else {
        end!(never_bound(!child.alive(), stop));
    };
    bind_held(shared, seat, &live.bound).await?;
    said.say(&format!(
        "{} is bound to {} session {}",
        seat.me,
        recipe.label(),
        live.id
    ));
    found = Some(live);
    let mut waits: HashMap<String, Wait> = HashMap::new();
    loop {
        if !child.alive() {
            end!(Ended::Own {
                lived_ms: now_ms() - started_at
            });
        }
        if stop.asked() {
            end!(Ended::Stopped);
        }
        let seen = look(shared, s, seat).await?;
        let aside = set_aside(claims);
        let fresh = fresh_asked(&shared.home, &seat.alias, &seat.me, started_at);
        match step(first, &seen.state, &seat.me, fresh, &aside) {
            Step::Fresh { work, why } => {
                clear_fresh(&shared.home, &seat.alias, &seat.me);
                end!(Ended::Fresh(work, why));
            }
            Step::Over => end!(Ended::Done(first.clone())),
            Step::Keep(_) => {}
        }
        if matches!(first, Work::Answering)
            && found
                .as_ref()
                .is_some_and(|f| answered(f, started_at, seen.for_me))
        {
            end!(Ended::Done(first.clone()));
        }
        let now = now_ms();
        let (fresh_waits, due) = waits_due(
            &mut waits,
            &waiting_behind(first, &seen.state, &seat.me, &aside),
            now,
            WAIT_TELL_MS,
        );
        for w in fresh_waits {
            said.say(&format!(
                "{} is waiting; the {} session is still running",
                work_name(&w),
                work_name(first)
            ));
        }
        for w in due {
            tell_wait(
                shared,
                s,
                &seen.state,
                &seat.me,
                &w,
                first,
                &mut waits,
                now,
                said,
            )
            .await;
        }
        stop.pause(POLL).await;
    }
}

#[allow(clippy::too_many_arguments)]
async fn tell_wait(
    shared: &Arc<Shared>,
    s: &SeatSession,
    state: &ChannelState,
    me: &str,
    w: &Work,
    session: &Work,
    waits: &mut HashMap<String, Wait>,
    now: i64,
    said: &Said,
) {
    let name = work_name(w);
    let Some(wait) = waits.get_mut(&name) else {
        return;
    };
    let minutes = (now - wait.since + 30_000) / 60_000;
    let to = wait_tells_to(state, me);
    let head = format!(
        "{name} has waited {minutes} minutes behind the {} session",
        work_name(session)
    );
    if to.is_empty() {
        wait.tell_at = None;
        return said.say(&format!("{head}, and there's nobody to tell"));
    }
    let landing = matches!(session, Work::Coding { task } if state.tasks.get(task).is_some_and(|t| t.state == kiwi_core::wire::TaskState::Landing));
    let text = waiting_text(w, session, minutes, "kiwi", landing);
    let opts = SendOptions {
        to: Some(to.clone()),
        ..Default::default()
    };
    let sent = s
        .lock()
        .await
        .post_msg(&shared.store, &text, opts)
        .await
        .is_ok();
    wait.tell_at = if sent { None } else { Some(now + WAIT_TELL_MS) };
    said.say(&if sent {
        format!("{head}; told {}", to.join(", "))
    } else {
        format!(
            "{head}; couldn't tell {}, trying again in {} minutes",
            to.join(", "),
            WAIT_TELL_MS / 60_000
        )
    });
}

#[cfg(test)]
pub(crate) async fn type_first_for_test(
    recipe: &dyn Recipe,
    child: &dyn Child,
    text: &str,
    stop: &Stop,
    said: &Said,
) -> bool {
    type_first(recipe, child, text, stop, said).await
}
