use super::host::{self, CommandKind, Env, Group, Life, Process};
use super::pane::{self, Typed};
use super::{
    ANSWER_MS, BIND_MS, READY_MS, Settled, abandon_reserved, baselines, bind_reserved, channel_of,
    given, hand_over, hex, hold_seat, plain_io, seat_channel, seconds, settle_reserved,
    unbind_reserved, write_report_file,
};
use crate::hooks::config;
use crate::hooks::procs::{Procs, System, Tree, descends_from};
use crate::hooks::seats::{Ctx, key_of, true_place};
use crate::loops::claude::{Claude, claude_dir};
use crate::loops::recipe::Recipe;
use crate::mcode;
use crate::store::now_ms;
use kiwi_core::loop_recipes::{ClaudeStart, claude_argv};
use kiwi_core::up::all::Reservation;
use kiwi_core::up::launch::word;
use kiwi_core::up::launch_record::{LaunchView, launch_view, missing_names};
use kiwi_core::up::outcome::{is_report_id, not_answering_why, placed_why};
use kiwi_core::up::plan::{Choice, PlanKind, SeatPlan, StartKind, plan_up};
use kiwi_core::up::ready::{NO_ANSWER_YET, Report, ReportResult};
use kiwi_core::up::{Record, has_channel, n, records_of, s};
use kiwi_core::wake::{WakeHarness, WakePath, WakeRecord, wake_path};
use kiwi_harness::claude_session::{Status, claude_session};
use kiwi_harness::claude_transcript::{
    Answer, Sizes, answer, sizes_of, transcript_at, transcript_sizes,
};
use kiwi_ipc::CmdParams;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, UNIX_EPOCH};

const POLL: Duration = Duration::from_millis(100);
const LATE_POLL: Duration = Duration::from_secs(1);
const SCAN: Duration = Duration::from_millis(500);
pub(super) const STOP_GRACE: Duration = Duration::from_secs(5);
pub(super) const KILL_GRACE: Duration = Duration::from_secs(2);

const CLOCK_SLACK_MS: i64 = 5_000;
const STOPPED: &str = "kiwi up was stopped before it answered, and the agent was stopped with it: run kiwi up again to bring it back";
const STOPPED_UNSURE: &str = "kiwi up was stopped before it answered";
const UNSURE: &str =
    "Kiwi couldn't confirm that the agent stopped: look for it before you run kiwi up again";
const LEFT_MEANWHILE: &str = "the agent left or was removed meanwhile";
const CLOSED_AGAIN: &str =
    "its session was opened by hand and closed again meanwhile: run kiwi up again";
const INTERRUPTED: i32 = 130;
const LOOKS_FOR_ANOTHER: Duration = Duration::from_secs(3);

pub const SEAT_TOKEN: &str = "KIWI_SEAT_TOKEN";
pub const UP_LAUNCH: &str = "KIWI_UP";

const RESUMED_PROMPT: &str = "kiwi up restarted this session after the computer restarted. Check `kiwi status` and the repository before you carry on: things may have moved since.";
const FRESH_PROMPT: &str = "kiwi up started this fresh session for your seat after the computer restarted. Carry on from the checkpoints above; check the repository before you act on them.";

pub(super) const LEFT_BEHIND: &[&str] = &[
    SEAT_TOKEN,
    "CHANNELS_SEAT_TOKEN",
    UP_LAUNCH,
    "CHANNELS_UP",
    "KIWI_UP_TICKET",
    "KIWI_CHANNEL",
    "CHANNELS_CHANNEL",
    "CHANNELS_AS",
];

pub enum Member {
    Member,
    Left,
    Closed,
    Unverified(String),
}

pub(super) trait Session {
    fn place(&self) -> Option<String>;
    fn claude(&mut self) -> Option<u32>;
    fn ended(&mut self) -> Option<i32>;
    fn left(&mut self) -> Option<i32>;
    fn life(&mut self) -> Life;
    fn stop(&mut self) -> bool;
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Heard {
    Answer,
    Nothing,
}

fn back_why(resumed: bool, heard: Heard) -> &'static str {
    match (resumed, heard) {
        (true, Heard::Answer) => "it resumed its session and answered",
        (true, Heard::Nothing) => "it resumed its session",
        (false, Heard::Answer) => "a fresh session took the seat and answered",
        (false, Heard::Nothing) => "a fresh session took the seat",
    }
}

enum Restored {
    Back {
        session: String,
        resumed: bool,
        heard: Heard,
        missing: Vec<String>,
        run: Box<dyn Session>,
    },
    Running(String),
    Failed {
        why: String,
        place: Option<String>,
    },
}

enum NotSeated {
    Failed(String),
    ByHand(OpenSession),
}

impl From<String> for NotSeated {
    fn from(why: String) -> Self {
        NotSeated::Failed(why)
    }
}

impl From<&str> for NotSeated {
    fn from(why: &str) -> Self {
        NotSeated::Failed(why.into())
    }
}

fn failed(why: impl Into<String>) -> Restored {
    Restored::Failed {
        why: why.into(),
        place: None,
    }
}

struct Run<'a> {
    home: &'a Path,
    env: Env,
    vars: BTreeMap<String, String>,
    alias: String,
    handle: String,
    bind_ms: u64,
    answer_ms: u64,
    report: Option<String>,
    typed: bool,
    stop: &'a AtomicBool,
}

pub fn run(
    home: &Path,
    c: &CmdParams,
    member: &dyn Fn(&str, &str) -> Member,
    stop: &AtomicBool,
) -> Result<i32, String> {
    let handle = given(c, "seat").unwrap_or("").to_string();
    let report = given(c, "report").map(str::to_string);
    if report.as_deref().is_some_and(|id| !is_report_id(id)) {
        return Err(super::USAGE.into());
    }
    let bind_ms = seconds(c, "bind-timeout", BIND_MS).map_err(|f| f.error)?;
    let answer_ms = seconds(c, "answer-wait", ANSWER_MS).map_err(|f| f.error)?;
    let refused = |why: String| {
        if let Some(id) = &report {
            write_report_file(home, id, &said(ReportResult::Failed, &why, None));
        }
        Err(why)
    };
    let cfg = config::load(home)?;
    let Some(alias) = seat_channel(&cfg, &handle, channel_of(c).as_deref()) else {
        return refused(format!(
            "{handle} has a seat in several channels, or none, on this computer: pass -c CHANNEL"
        ));
    };
    match member(&alias, &handle) {
        Member::Member => {}
        Member::Left => {
            return refused(format!(
                "{handle} left {alias} or was removed: kiwi up starts only current members"
            ));
        }
        Member::Closed => {
            return refused(format!(
                "the owner closed {alias}: kiwi up starts only current members"
            ));
        }
        Member::Unverified(why) => {
            return refused(format!(
                "{handle}'s membership in {alias} couldn't be checked, so nothing started: {why}"
            ));
        }
    }
    let vars: BTreeMap<String, String> = std::env::vars_os()
        .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
        .collect();
    let run = Run {
        home,
        env: vars.iter().map(|(k, v)| (k.clone(), json!(v))).collect(),
        vars,
        alias,
        handle,
        bind_ms,
        answer_ms,
        report,
        typed: super::flag(c, "pane"),
        stop,
    };
    let restored = run.restore();
    run.tell(restored)
}

fn said(result: ReportResult, why: &str, place: Option<String>) -> Report {
    Report {
        result,
        why: why.to_string(),
        vars: vec![],
        place,
    }
}

impl Run<'_> {
    fn write(&self, report: Report) {
        if let Some(id) = &self.report {
            write_report_file(self.home, id, &report);
        }
    }

    fn who(&self) -> String {
        format!("{} in {}", self.handle, self.alias)
    }

    fn stopped(&self) -> bool {
        self.stop.load(Ordering::Relaxed)
    }

    fn unless_it_left(&self, why: &'static str) -> &'static str {
        match config::load(self.home) {
            Ok(cfg) if records_of(&cfg, &self.alias, &self.handle).is_empty() => LEFT_MEANWHILE,
            _ => why,
        }
    }

    fn tell(&self, restored: Restored) -> Result<i32, String> {
        match restored {
            Restored::Running(why) => {
                self.write(said(ReportResult::Running, &why, None));
                println!("{}: {why}; nothing started", self.who());
                Ok(0)
            }
            Restored::Failed { why, place } => {
                self.write(said(ReportResult::Failed, &why, place.clone()));
                Err(format!(
                    "{} didn't come back: {}",
                    self.who(),
                    placed_why(&why, place.as_deref())
                ))
            }
            Restored::Back {
                session,
                resumed,
                heard,
                missing,
                mut run,
            } => {
                let mut why = back_why(resumed, heard).to_string();
                if !missing.is_empty() {
                    why = format!("{why}; not restored: {}", missing.join(", "));
                }
                let place = run.place();
                self.write(Report {
                    result: ReportResult::Restored,
                    why,
                    vars: missing,
                    place: place.clone(),
                });
                let back = match resumed {
                    true => "is back, resuming",
                    false => "is back in a fresh",
                };
                let back = placed_why(&format!("{back} session {session}"), place.as_deref());
                eprintln!("kiwi up: {} {back}", self.who());
                if self.typed {
                    return Ok(0);
                }
                loop {
                    if let Some(code) = run.left() {
                        return Ok(code);
                    }
                    if self.stopped() {
                        let who = self.who();
                        let line = match run.stop() {
                            true => format!(
                                "stopped, and {who} with it: run kiwi up again to bring it back in session {session}"
                            ),
                            false => format!("{who}: stopped, but {UNSURE}"),
                        };
                        let _ = writeln!(std::io::stderr(), "kiwi up: {line}");
                        return Ok(INTERRUPTED);
                    }
                    std::thread::sleep(POLL);
                }
            }
        }
    }

    fn plan(&self) -> Result<Option<SeatPlan>, String> {
        let cfg = config::load(self.home)?;
        let base = baselines(&cfg, &self.env, &|b| {
            s(b, "alias") == Some(&self.alias) && s(b, "as") == Some(&self.handle)
        });
        let view = |b: &Record, dir: &str| launch_view(b, base.get(dir).and_then(Option::as_ref));
        Ok(plan_up(&cfg, &plain_io(&view), &|_, _| Choice::Start)
            .into_iter()
            .find(|p| p.at.alias == self.alias && p.at.as_ == self.handle))
    }

    fn no_seat(&self) -> Restored {
        failed(format!(
            "{} has no seat in {} on this computer",
            self.handle, self.alias
        ))
    }

    fn restore(&self) -> Restored {
        let plan = match self.plan() {
            Ok(Some(plan)) => plan,
            Ok(None) => return self.no_seat(),
            Err(why) => return failed(why),
        };
        let start = match plan.kind {
            PlanKind::Running { why } => return Restored::Running(why),
            PlanKind::Start(start)
            | PlanKind::Idle { start, .. }
            | PlanKind::Stopped { start, .. } => start,
            PlanKind::Launch { why, .. }
            | PlanKind::Unsupported { why }
            | PlanKind::Tool { why, .. }
            | PlanKind::Unknown { why }
            | PlanKind::Skipped { why, .. } => return failed(why),
        };
        match start {
            StartKind::Loop { .. } => failed(format!(
                "{} runs under kiwi loop: run kiwi up without --seat, and it starts the loop again",
                self.who()
            )),
            StartKind::RestoreMcode { session } => self.restore_mcode(&plan.at.dir, &session),
            StartKind::RestoreClaude { launch } => self.restore_claude(launch),
        }
    }

    fn reserve(&self, token: &str) -> Result<Vec<(String, Record)>, Restored> {
        let config_dir = claude_dir(&self.vars);
        let has_answered = |id: &str, read_to: &Value| {
            let before: Sizes = serde_json::from_value(read_to.clone()).unwrap_or_default();
            [RESUMED_PROMPT, FRESH_PROMPT].iter().any(|prompt| {
                let said = answer(&config_dir, id, &before, prompt);
                matches!(said, Answer::Answered)
            })
        };
        let seat = (self.alias.as_str(), self.handle.as_str());
        let (held, prior) = hold_seat(self.home, seat, token, &has_answered);
        match held {
            Reservation::Held => Ok(prior),
            Reservation::NoSeat => Err(self.no_seat()),
            Reservation::Running => Err(Restored::Running("its session is still running".into())),
            Reservation::Starting => {
                let up = prior.iter().any(|(_, r)| {
                    r.get("hold")
                        .and_then(|h| h.get("up"))
                        .and_then(Value::as_bool)
                        == Some(true)
                        || r.contains_key(super::UP_BY)
                });
                Err(Restored::Running(
                    match up {
                        true => "another kiwi up is starting it",
                        false => "its kiwi loop holds it",
                    }
                    .into(),
                ))
            }
            Reservation::Unknown(why) => Err(failed(why)),
        }
    }

    fn abandon(&self, token: &str) {
        abandon_reserved(self.home, &self.alias, &self.handle, token);
    }

    fn restore_claude(&self, launch: LaunchView) -> Restored {
        let claude = Claude::new(&self.vars);
        let bin = match program("claude", &self.vars) {
            Ok(bin) => bin,
            Err(why) => return failed(why),
        };
        let (launcher, args) = match &launch {
            LaunchView::Ready { launcher, args, .. } => (launcher.clone(), args.clone()),
            LaunchView::Unrecorded { launcher } => (launcher.clone(), vec![]),
            LaunchView::NeedsLauncher { .. } | LaunchView::NotReplayable { .. } => (None, vec![]),
        };
        let shell = host::launch_shell(&host::login_shell(&self.env));
        if let Some(first) = launcher.as_ref().and_then(|w| w.first()) {
            let kind = host::command_kind(&shell, first, &self.env);
            if let Some(why) = launcher_refusal(first, kind, self.typed, &shell) {
                return failed(why);
            }
        }
        if let Some(note) = claude.hooks(self.home) {
            eprintln!("kiwi up: Claude Code's Kiwi hooks {note}");
        }
        let token = hex(32);
        let prior = match self.reserve(&token) {
            Ok(prior) => prior,
            Err(ended) => return ended,
        };
        let Some((dir, last)) = prior.iter().max_by_key(|(_, r)| n(r, "at").unwrap_or(0)) else {
            self.abandon(&token);
            return self.no_seat();
        };
        let config_dir = claude_dir(&self.vars);
        let resume = s(last, "session")
            .filter(|id| transcript_at(&config_dir, id).is_some())
            .map(str::to_string);
        let words = launcher.unwrap_or_else(|| vec![bin]);
        let model =
            s(last, "model").filter(|m| !m.is_empty() && !args.iter().any(|a| a == "--model"));
        let prompt = match resume {
            Some(_) => RESUMED_PROMPT,
            None => FRESH_PROMPT,
        };
        let tail = claude_argv(&ClaudeStart {
            resume: resume.as_deref(),
            model,
            prompt,
            ..Default::default()
        });
        let by_hand: Vec<String> = words.iter().chain(&args).cloned().collect();
        let argv: Vec<String> = by_hand.iter().chain(&tail[1..]).cloned().collect();
        let begun = Begun {
            run: self,
            sizes: transcript_sizes(&config_dir),
            config_dir,
            token: token.clone(),
            prior: prior.clone(),
            dir: dir.clone(),
            resume,
            prompt,
            by_hand,
            launch,
        };
        if let Some(open) = s(last, "session").and_then(|id| begun.opened_elsewhere(None, id)) {
            let opened = format!(
                "its session is already open in process {}, started by hand",
                open.pid
            );
            return begun.yields_to(&open, &opened);
        }
        let session: Result<Box<dyn Session>, String> = match self.typed {
            true => pane::start(
                self.home,
                &self.env,
                (&self.alias, &self.handle),
                &Typed {
                    argv: &argv,
                    dir,
                    config_dir: &begun.config_dir,
                },
                &token,
            )
            .map(|p| Box::new(p) as Box<dyn Session>),
            false => self
                .spawn(&shell, &argv, dir, &token, &begun.config_dir)
                .map(|t| Box::new(t) as Box<dyn Session>),
        };
        let restored = match session {
            Ok(session) => begun.settle(session),
            Err(why) => {
                self.abandon(&token);
                failed(why)
            }
        };
        let _ = std::fs::remove_file(seen_path(self.home, &token));
        restored
    }

    fn child_env(&self, token: &str) -> BTreeMap<String, String> {
        let mut env = self.vars.clone();
        env.retain(|k, _| {
            !LEFT_BEHIND.contains(&k.as_str())
                && !kiwi_harness::env::SESSION_MARKERS.contains(&k.as_str())
        });
        env.insert(SEAT_TOKEN.into(), token.into());
        env.insert(UP_LAUNCH.into(), "1".into());
        env.insert("KIWI_CHANNEL".into(), self.alias.clone());
        env.insert("KIWI_AS".into(), self.handle.clone());
        env
    }

    fn spawn(
        &self,
        shell: &str,
        argv: &[String],
        dir: &str,
        token: &str,
        config_dir: &Path,
    ) -> Result<Terminal, String> {
        let words = login_words(shell, argv);
        let child = Command::new(&words[0])
            .args(&words[1..])
            .current_dir(dir)
            .env_clear()
            .envs(self.child_env(token))
            .spawn()
            .map_err(|e| format!("{} couldn't start: {e}", words[0]))?;
        Ok(Terminal {
            child,
            place: host::own_place(&self.env),
            config_dir: config_dir.to_path_buf(),
            found: None,
            scanned: None,
            checked: None,
        })
    }

    fn restore_mcode(&self, dir: &str, session: &Value) -> Restored {
        let env = self.vars.clone().into_iter().collect();
        let tree = Tree {
            procs: &System,
            pid: Some(std::process::id()),
        };
        let cwd = PathBuf::from(dir);
        let tmux = true_place(&Ctx {
            home: self.home,
            env: &env,
            tree: &tree,
            cwd: &cwd,
            listeners: vec![],
            now: now_ms(),
        });
        let Some(tmux) = tmux else {
            return failed("MiniMax Code needs its own tmux pane for Kiwi to wake it");
        };
        let saved = mcode::remembered(&json!({ "mcode": session }))
            .and_then(|known| Some((mcode::saved(&known)?, known)));
        let Some((saved, known)) = saved else {
            return failed("MiniMax Code's saved session couldn't be read");
        };
        let bin = match program("mcode", &self.vars) {
            Ok(bin) => bin,
            Err(why) => return failed(why),
        };
        let token = hex(32);
        let prior = match self.reserve(&token) {
            Ok(prior) => prior,
            Err(ended) => return ended,
        };
        let place = host::own_place(&self.env);
        let same = prior
            .iter()
            .any(|(d, r)| d == dir && r.get("mcode") == Some(session));
        let ended = match same {
            true => self.resume_mcode(&bin, dir, session, &tmux, &token, (&known, &saved)),
            false => Err("its saved session changed while it was starting".to_string()),
        };
        self.abandon(&token);
        match ended {
            Ok(run) => Restored::Back {
                session: known.id,
                resumed: true,
                heard: Heard::Nothing,
                missing: vec![],
                run: Box::new(run),
            },
            Err(why) => Restored::Failed { why, place },
        }
    }

    fn resume_mcode(
        &self,
        bin: &str,
        dir: &str,
        session: &Value,
        tmux: &Value,
        token: &str,
        (known, saved): (&mcode::Session, &mcode::Saved),
    ) -> Result<Terminal, String> {
        let title = || host::pane_title(tmux, &self.env);
        let before = title();
        let wanted = mcode::pane_title(known, saved);
        let child = Command::new(bin)
            .args(["--session", &known.id])
            .current_dir(dir)
            .env("MINIMAX_DATA_DIR", &known.data_dir)
            .spawn()
            .map_err(|e| format!("{bin} couldn't start: {e}"))?;
        let mut run = Terminal {
            child,
            place: host::own_place(&self.env),
            config_dir: PathBuf::new(),
            found: None,
            scanned: None,
            checked: None,
        };
        let pid = run.child.id();
        let deadline = Instant::now() + Duration::from_millis(self.bind_ms);
        while run.ended().is_none() && !self.stopped() && Instant::now() < deadline {
            let shown = title();
            let exact = match mcode::session_of(pid) {
                Some(open) => open == *known,
                None => shown != before && shown.as_deref() == Some(wanted.as_str()),
            };
            if exact && System.start(pid).is_some() {
                let bound = json!({ "harness": "mcode", "session": format!("mcode-pid-{pid}"), "pid": pid, "mcode": session, "tmux": tmux });
                if bind_reserved(
                    self.home,
                    (&self.alias, &self.handle),
                    (token, &Value::Null),
                    bound,
                ) {
                    return Ok(run);
                }
                let why = "its reservation was gone before MiniMax Code could take the seat";
                return Err(stopped_why(self.unless_it_left(why), run.stop()));
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        let why = match run.ended() {
            _ if self.stopped() => STOPPED,
            Some(_) => "MiniMax Code exited before resuming its session",
            None => "MiniMax Code didn't show the saved session in its pane",
        };
        Err(stopped_why(why, run.stop()))
    }
}

fn stopped_why(why: &str, sure: bool) -> String {
    match (sure, why) {
        (true, why) => why.to_string(),
        (false, STOPPED) => format!("{STOPPED_UNSURE}; {UNSURE}"),
        (false, why) => format!("{why}; {UNSURE}"),
    }
}

fn program(name: &'static str, vars: &BTreeMap<String, String>) -> Result<String, String> {
    use crate::harness_path::{HarnessPath, LOOKUP_WAIT, lookup};
    let look = lookup(
        HarnessPath::here(),
        vars.get("PATH").cloned(),
        LOOKUP_WAIT,
        move |at, caller| crate::loops::driver::which_in(name, name, caller, at),
    );
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?
        .block_on(look)
        .found(name, "isn't on your login shell's PATH")
}

fn login_words(shell: &str, argv: &[String]) -> Vec<String> {
    if cfg!(windows) {
        return argv.to_vec();
    }
    let mut words: Vec<String> = vec![shell.into(), "-ilc".into()];
    match shell.ends_with("/fish") {
        true => words.push("exec $argv".into()),
        false => words.extend(["exec \"$@\"".into(), "kiwi-launch".into()]),
    }
    words.extend(argv.iter().cloned());
    words
}

fn launcher_refusal(
    command: &str,
    kind: Option<CommandKind>,
    typed: bool,
    shell: &str,
) -> Option<String> {
    let name = shell.rsplit('/').next().unwrap_or(shell);
    let only_typed = |what: String| {
        format!(
            "its launcher {command} is {what}, which runs only when kiwi up types it into the agent's own pane, and that pane can't take it now: make it a script on your PATH"
        )
    };
    match kind {
        None | Some(CommandKind::Executable) => None,
        Some(CommandKind::Function) => {
            (!typed && name != "zsh").then(|| only_typed(format!("a {name} function")))
        }
        Some(CommandKind::Alias) => (!typed).then(|| only_typed("an alias".into())),
        Some(CommandKind::Builtin) => Some(format!(
            "its launcher {command} is a shell builtin, not a command that starts Claude Code"
        )),
        Some(CommandKind::Missing) => Some(format!(
            "its launcher {command} isn't a command your login shell knows"
        )),
    }
}

fn seen_path(home: &Path, token: &str) -> PathBuf {
    home.join("up").join(format!("{}.seen", key_of(token)))
}

fn launch_seen(home: &Path, token: &str, alias: &str, handle: &str) -> Option<String> {
    let text = std::fs::read_to_string(seen_path(home, token)).ok()?;
    let seen: Value = serde_json::from_str(&text).ok()?;
    let took = seen.get("seats")?.as_array()?.iter().any(|b| {
        b.get("alias").and_then(Value::as_str) == Some(alias)
            && b.get("as").and_then(Value::as_str) == Some(handle)
    });
    took.then(|| seen.get("session")?.as_str().map(str::to_string))?
}

struct Begun<'a> {
    run: &'a Run<'a>,
    token: String,
    prior: Vec<(String, Record)>,
    dir: String,
    config_dir: PathBuf,
    resume: Option<String>,
    sizes: Sizes,
    prompt: &'static str,
    by_hand: Vec<String>,
    launch: LaunchView,
}

impl Begun<'_> {
    fn settle(&self, mut session: Box<dyn Session>) -> Restored {
        let place = session.place();
        match self.seated(session.as_mut()) {
            Ok((id, heard, missing)) => Restored::Back {
                resumed: self.resume.as_ref() == Some(&id),
                heard,
                session: id,
                missing,
                run: session,
            },
            Err(why) => {
                let sure = session.stop();
                let by_hand = |open: &OpenSession| {
                    format!(
                        "its session was opened by hand meanwhile, in process {}",
                        open.pid
                    )
                };
                match why {
                    NotSeated::ByHand(open) if sure => self.yields_to(&open, &by_hand(&open)),
                    NotSeated::ByHand(open) => {
                        self.run.abandon(&self.token);
                        let why = stopped_why(&by_hand(&open), sure);
                        Restored::Failed { why, place }
                    }
                    NotSeated::Failed(why) => {
                        match sure {
                            true => self.give_back(),
                            false => self.run.abandon(&self.token),
                        }
                        let why = stopped_why(&why, sure);
                        Restored::Failed { why, place }
                    }
                }
            }
        }
    }

    fn give_back(&self) {
        let (alias, handle) = (&self.run.alias, &self.run.handle);
        unbind_reserved(self.run.home, alias, handle, &self.token, &self.prior);
        self.run.abandon(&self.token);
    }

    fn yields_to(&self, open: &OpenSession, opened: &str) -> Restored {
        let seat = (self.run.alias.as_str(), self.run.handle.as_str());
        let another = claude_session(&self.config_dir, open.pid)
            .is_some_and(|now| now.session_id != open.session);
        let given = open.process.as_ref().filter(|_| !another).is_some_and(|p| {
            let to = (p, open.session.as_str());
            hand_over(self.run.home, seat, &self.token, &self.prior, to)
        });
        if given {
            return Restored::Running(format!(
                "{opened}, and that one has the seat now and listens from its next prompt on"
            ));
        }
        self.give_back();
        let life = match &open.process {
            Some(process) => process.life(),
            None => host::life_of(open.pid),
        };
        match another || life == Life::Gone {
            true => failed(CLOSED_AGAIN),
            false => Restored::Running(format!(
                "{opened}, and that one gets the seat with its next message"
            )),
        }
    }

    fn opened_elsewhere(&self, own: Option<u32>, id: &str) -> Option<OpenSession> {
        open_sessions(&self.config_dir)
            .into_iter()
            .find(|open| Some(open.pid) != own && open.session == id)
    }

    fn the_only_one(&self, pid: u32, id: &str) -> Result<(), NotSeated> {
        match self.opened_elsewhere(Some(pid), id) {
            Some(open) => Err(NotSeated::ByHand(open)),
            None => Ok(()),
        }
    }

    fn seated(&self, session: &mut dyn Session) -> Result<(String, Heard, Vec<String>), NotSeated> {
        let run = self.run;
        let deadline = Instant::now() + Duration::from_millis(run.bind_ms);
        let (pid, id) = loop {
            let found = session
                .claude()
                .and_then(|pid| Some((pid, claude_session(&self.config_dir, pid)?.session_id)));
            if let Some(found) = found {
                break found;
            }
            if session.ended().is_some() {
                return Err("Claude Code exited before it started a session".into());
            }
            if run.stopped() {
                return Err(STOPPED.into());
            }
            if Instant::now() >= deadline {
                return Err(format!(
                    "Claude Code didn't start a session within {}s",
                    run.bind_ms / 1000
                )
                .into());
            }
            std::thread::sleep(POLL);
        };
        self.the_only_one(pid, &id)?;
        let bound = json!({ "harness": "claude", "session": id, "pid": pid });
        if !bind_reserved(
            run.home,
            (&run.alias, &run.handle),
            (&self.token, &json!(sizes_of(&self.sizes, &id))),
            bound,
        ) {
            let why = "its reservation was gone before the session could take the seat";
            return Err(run.unless_it_left(why).into());
        }
        let ready = deadline.max(Instant::now() + Duration::from_millis(READY_MS));
        while launch_seen(run.home, &self.token, &run.alias, &run.handle).as_ref() != Some(&id) {
            if session.ended().is_some() {
                return Err("Claude Code exited before its hooks took the seat".into());
            }
            if run.stopped() {
                return Err(STOPPED.into());
            }
            if Instant::now() >= ready {
                let why =
                    "the new session's hooks never reported taking the seat (kiwi hooks status)";
                return Err(run.unless_it_left(why).into());
            }
            std::thread::sleep(POLL);
        }
        if let Some(why) = self.cant_wake(&id) {
            return Err(format!("the new session can't be woken: {why}").into());
        }
        let answered = self.answered(session, pid, &id);
        self.the_only_one(pid, &id)?;
        let heard = match answered {
            Ok(heard) => heard,
            Err(_) if run.stopped() => return Err(STOPPED.into()),
            Err(NotSeated::ByHand(open)) => return Err(NotSeated::ByHand(open)),
            Err(NotSeated::Failed(silent)) => {
                let unchecked = match &self.launch {
                    LaunchView::Ready { checked: false, .. } => {
                        "; its launcher wasn't checked (the login shell's variables couldn't be read): if it was started through one, set it with kiwi up --set-launcher"
                    }
                    _ => "",
                };
                return Err(
                    not_answering_why(&format!("{silent}{unchecked}"), &self.by_hand(&id)).into(),
                );
            }
        };
        let seat = (run.alias.as_str(), run.handle.as_str());
        let why = match settle_reserved(run.home, seat, &self.token, (pid, &id), &mut || {
            session.life()
        })? {
            Settled::Back => None,
            Settled::Left => Some(LEFT_MEANWHILE),
            Settled::Taken => Some("another process took its seat while it was starting"),
            Settled::Unsure => Some("Kiwi couldn't confirm that Claude Code still runs"),
            Settled::Gone if heard == Heard::Answer => Some("Claude Code answered and then exited"),
            Settled::Gone => Some("Claude Code exited after its first turn was interrupted"),
        };
        if let Some(why) = why {
            return Err(why.into());
        }
        let missing = match (&self.launch, System.env_names(pid)) {
            (LaunchView::Ready { vars, .. }, Some(names)) => missing_names(vars, &names),
            _ => vec![],
        };
        Ok((id, heard, missing))
    }

    fn cant_wake(&self, id: &str) -> Option<String> {
        let cfg = config::load(self.run.home).unwrap_or_default();
        let hooks = std::fs::read_to_string(self.config_dir.join("settings.json"))
            .is_ok_and(|t| t.contains("hook listen"));
        let key = kiwi_core::wake::wake_key(&self.run.alias, &self.run.handle);
        let webhook = cfg
            .get("wakeHooks")
            .and_then(|h| h.get(key))
            .is_some_and(Value::is_object);
        let record = WakeRecord {
            harness: Some(WakeHarness::Claude),
            session: Some(id.to_string()),
            ..Default::default()
        };
        match wake_path(Some(&record), hooks, webhook, Default::default()) {
            WakePath::None { why } => Some(why),
            _ => None,
        }
    }

    fn by_hand(&self, id: &str) -> String {
        let resume = match self.resume {
            Some(_) => vec!["--resume".to_string(), id.to_string()],
            None => vec![],
        };
        let words: Vec<String> = self
            .by_hand
            .iter()
            .chain(&resume)
            .map(|w| word(w))
            .collect();
        format!("cd {} && {}", word(&self.dir), words.join(" "))
    }

    fn answered(&self, session: &mut dyn Session, pid: u32, id: &str) -> Result<Heard, NotSeated> {
        let look = || answer(&self.config_dir, id, &self.sizes, self.prompt);
        let wait_by = Instant::now() + Duration::from_millis(self.run.answer_ms);
        let mut begun: Option<i64> = None;
        let mut busy = false;
        let mut told = false;
        let mut looked = Instant::now();
        loop {
            if looked.elapsed() >= LOOKS_FOR_ANOTHER {
                self.the_only_one(pid, id)?;
                looked = Instant::now();
            }
            match look() {
                Answer::Answered => return Ok(Heard::Answer),
                Answer::Interrupted => return Ok(Heard::Nothing),
                Answer::Error(line) => return Err(line.into()),
                Answer::Begun => begun = begun.or_else(|| Some(now_ms())),
                Answer::None => {}
            }
            let state = claude_session(&self.config_dir, pid);
            let status = state.as_ref().and_then(|s| s.status);
            if matches!(status, Some(Status::Busy | Status::Waiting)) {
                busy = true;
                begun = begun.or_else(|| Some(now_ms()));
            }
            let idle = matches!(status, Some(Status::Idle | Status::Shell));
            let since = state.and_then(|s| s.since).map(|at| at as i64);
            if let Some(at) = begun
                && idle
                && (busy || since.is_some_and(|since| since > at))
            {
                return match look() {
                    Answer::Answered => Ok(Heard::Answer),
                    Answer::Interrupted => Ok(Heard::Nothing),
                    Answer::Error(line) => Err(line.into()),
                    _ => Err("its first turn ended without an answer".into()),
                };
            }
            if session.ended().is_some() {
                return Err("Claude Code exited before it answered".into());
            }
            if self.run.stopped() {
                return Err(STOPPED.into());
            }
            if !told && Instant::now() >= wait_by {
                told = true;
                self.run
                    .write(said(ReportResult::Waiting, NO_ANSWER_YET, None));
                eprintln!(
                    "kiwi up: {}: {NO_ANSWER_YET}; still watching for its first answer",
                    self.run.who()
                );
            }
            std::thread::sleep(if told { LATE_POLL } else { POLL });
        }
    }
}

struct Terminal {
    child: Child,
    place: Option<String>,
    config_dir: PathBuf,
    found: Option<Process>,
    scanned: Option<Instant>,
    checked: Option<Instant>,
}

impl Terminal {
    fn reaped(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(Some(_)))
    }
}

impl Session for Terminal {
    fn place(&self) -> Option<String> {
        self.place.clone()
    }

    fn claude(&mut self) -> Option<u32> {
        if self.found.is_none() && !self.reaped() {
            let root = self.child.id();
            if claude_session(&self.config_dir, root).is_some() {
                self.found = Process::of(root);
            } else if self.scanned.is_none_or(|at| at.elapsed() >= SCAN) {
                self.scanned = Some(Instant::now());
                let below = sessions_below(&self.config_dir, root).into_iter().next();
                self.found = below.and_then(Process::of);
            }
        }
        self.found.as_ref().map(|p| p.pid)
    }

    fn ended(&mut self) -> Option<i32> {
        if let Some(code) = self.left() {
            return Some(code);
        }
        let root = self.child.id();
        let agent = self.found.as_ref().filter(|p| p.pid != root)?;
        let cheap = cfg!(target_os = "linux");
        if !cheap && self.checked.is_some_and(|at| at.elapsed() < SCAN) {
            return None;
        }
        self.checked = Some(Instant::now());
        (agent.life() == Life::Gone).then_some(0)
    }

    fn left(&mut self) -> Option<i32> {
        match self.child.try_wait() {
            Ok(Some(status)) => Some(status.code().unwrap_or(1)),
            Ok(None) => None,
            Err(_) => Some(1),
        }
    }

    fn life(&mut self) -> Life {
        let root = self.child.id();
        match (self.left(), &self.found) {
            (Some(_), _) => Life::Gone,
            (None, Some(agent)) if agent.pid != root => agent.life(),
            (None, Some(_)) => Life::Runs,
            (None, None) => Life::Unknown,
        }
    }

    fn stop(&mut self) -> bool {
        let root = self.child.id();
        let mut reaped = self.reaped();
        let mut all = Group::of(if reaped { vec![] } else { below(root) });
        if let Some(agent) = self.found.as_ref().filter(|p| p.pid != root) {
            all.add(agent);
        }
        for (kill, grace) in [(false, STOP_GRACE), (true, KILL_GRACE)] {
            if !reaped && kill {
                let _ = self.child.kill();
            } else if !reaped {
                host::send(root, false);
            }
            all.signal(kill);
            let late = Instant::now() + grace;
            loop {
                reaped = reaped || self.reaped();
                if reaped && all.gone() {
                    return true;
                }
                if Instant::now() >= late {
                    break;
                }
                std::thread::sleep(POLL);
            }
        }
        false
    }
}

pub(super) fn below(root: u32) -> Vec<u32> {
    let all = crate::loops::files::processes();
    crate::loops::files::descendants_of(root, &all)
        .into_iter()
        .map(|p| p.pid)
        .collect()
}

struct OpenSession {
    pid: u32,
    session: String,
    process: Option<Process>,
}

fn open_sessions(config_dir: &Path) -> Vec<OpenSession> {
    let Ok(files) = std::fs::read_dir(config_dir.join("sessions")) else {
        return vec![];
    };
    files
        .flatten()
        .filter_map(|f| {
            let name = f.file_name().into_string().ok()?;
            let pid = name.strip_suffix(".json")?.parse::<u32>().ok()?;
            if !System.alive(pid) {
                return None;
            }
            let session = claude_session(config_dir, pid)?.session_id;
            let written = f.metadata().ok()?.modified().ok()?;
            let written = written.duration_since(UNIX_EPOCH).ok()?.as_millis() as i64;
            let began = host::began(pid);
            let claude = System.info(pid).is_some_and(|p| p.name == "claude");
            if !claude && began.is_some_and(|at| at > written + CLOCK_SLACK_MS) {
                return None;
            }
            Some(OpenSession {
                pid,
                session,
                process: began.and_then(|_| Process::of(pid)),
            })
        })
        .collect()
}

pub(super) fn sessions_below(config_dir: &Path, root: u32) -> Vec<u32> {
    open_sessions(config_dir)
        .into_iter()
        .map(|open| open.pid)
        .filter(|pid| {
            let tree = Tree {
                procs: &System,
                pid: Some(*pid),
            };
            descends_from(root, &tree)
        })
        .collect()
}

pub(super) fn readers(cfg: &Map<String, Value>, alias: &str) -> Vec<String> {
    if !has_channel(cfg, alias) {
        return vec![];
    }
    kiwi_core::up::placed(cfg)
        .into_iter()
        .filter(|(_, b)| s(b, "alias") == Some(alias))
        .filter_map(|(_, b)| s(&b, "as").map(str::to_string))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::super::tests::{GONE, a_seat_that_is_free, forget_the_seat, hold, seat_in};
    use super::*;

    struct Left {
        sure: bool,
    }

    impl Session for Left {
        fn place(&self) -> Option<String> {
            None
        }
        fn claude(&mut self) -> Option<u32> {
            Some(GONE)
        }
        fn ended(&mut self) -> Option<i32> {
            Some(0)
        }
        fn left(&mut self) -> Option<i32> {
            Some(0)
        }
        fn life(&mut self) -> Life {
            Life::Gone
        }
        fn stop(&mut self) -> bool {
            self.sure
        }
    }

    fn run_in<'a>(home: &'a Path, stop: &'a AtomicBool) -> Run<'a> {
        Run {
            home,
            env: Default::default(),
            vars: BTreeMap::new(),
            alias: "main".into(),
            handle: "wren".into(),
            bind_ms: 1_000,
            answer_ms: 1_000,
            report: None,
            typed: false,
            stop,
        }
    }

    fn why_it_failed(home: &Path, sure: bool, meanwhile: impl FnOnce()) -> String {
        let config_dir = home.join("claude");
        std::fs::create_dir_all(config_dir.join("sessions")).unwrap();
        let state = config_dir.join(format!("sessions/{GONE}.json"));
        std::fs::write(state, r#"{"sessionId":"s2"}"#).unwrap();
        let stop = AtomicBool::new(false);
        let run = run_in(home, &stop);
        let (_, prior) = hold(home, "first");
        meanwhile();
        let begun = Begun {
            run: &run,
            token: "first".into(),
            prior,
            dir: "/w".into(),
            config_dir,
            resume: None,
            sizes: Sizes::new(),
            prompt: FRESH_PROMPT,
            by_hand: vec![],
            launch: LaunchView::Unrecorded { launcher: None },
        };
        match begun.settle(Box::new(Left { sure })) {
            Restored::Failed { why, .. } => why,
            _ => panic!("it came back"),
        }
    }

    #[test]
    fn an_agent_that_may_still_run_keeps_its_seat_and_the_report_says_so() {
        for sure in [true, false] {
            let home = a_seat_that_is_free();
            let home = home.path();
            let why = why_it_failed(home, sure, || {});
            assert_eq!(why.contains(UNSURE), !sure, "{why}");
            let seat = seat_in(home);
            assert_eq!(seat["session"], if sure { "s1" } else { "s2" }, "{seat}");
            assert!(seat.get("hold").is_none() && seat.get("upBy").is_none());
        }
    }

    #[test]
    fn a_seat_that_is_gone_before_the_session_has_it_is_said_to_be_gone() {
        let home = a_seat_that_is_free();
        let home = home.path();
        assert_eq!(
            why_it_failed(home, true, || forget_the_seat(home)),
            LEFT_MEANWHILE
        );
        let home = a_seat_that_is_free();
        let home = home.path();
        let why = why_it_failed(home, true, || {
            super::super::abandon_reserved(home, "main", "wren", "first");
        });
        assert!(why.starts_with("its reservation was gone"), "{why}");
    }

    #[cfg(unix)]
    #[test]
    fn a_stop_while_minimax_code_starts_is_said_to_be_a_stop() {
        let home = a_seat_that_is_free();
        let session = mcode::Session {
            id: "mvs_1".into(),
            data_dir: home.path().join("mcode"),
        };
        let saved = mcode::Saved {
            transcript: PathBuf::new(),
            workspace: "/w".into(),
            title: None,
            status: "idle".into(),
            updated_at: 1,
        };
        let why = |line: &str, stopped: bool| {
            let bin = home.path().join("mcode.sh");
            let written = Command::new("sh")
                .args([
                    "-c",
                    r#"printf '#!/bin/sh\n%s\n' "$1" > "$0" && chmod 755 "$0""#,
                ])
                .args([bin.to_str().unwrap(), line])
                .status();
            assert!(written.unwrap().success());
            let stop = AtomicBool::new(stopped);
            let run = run_in(home.path(), &stop);
            let dir = home.path().to_str().unwrap();
            let (bin, none) = (bin.to_str().unwrap(), &Value::Null);
            run.resume_mcode(bin, dir, none, none, "first", (&session, &saved))
                .err()
        };
        assert_eq!(why("exec sleep 60", true).as_deref(), Some(STOPPED));
        let silent = why("exec sleep 60", false).unwrap();
        assert!(silent.contains("didn't show the saved session"), "{silent}");
        let gone = why("exit 3", false).unwrap();
        assert!(gone.contains("exited before resuming"), "{gone}");
    }

    #[cfg(unix)]
    fn terminal(line: &str) -> Terminal {
        Terminal {
            child: Command::new("sh").args(["-c", line]).spawn().unwrap(),
            place: None,
            config_dir: PathBuf::new(),
            found: None,
            scanned: None,
            checked: None,
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_stop_is_confirmed_only_when_everything_is_gone() {
        let mut own = terminal("exec sleep 60");
        host::UNREADABLE.set(own.child.id());
        assert!(own.ended().is_none());
        assert!(own.stop());
        assert!(own.reaped() && own.stop());

        let mut launcher = terminal("sleep 60 & wait");
        let root = launcher.child.id();
        let agent = loop {
            if let Some(pid) = below(root).pop() {
                break pid;
            }
            std::thread::sleep(POLL);
        };
        launcher.found = Process::of(agent);
        host::UNREADABLE.set(agent);
        assert!(launcher.ended().is_none());
        assert!(!launcher.stop());
        assert_eq!(host::life_of(agent), Life::Runs);
        host::UNREADABLE.set(0);
        assert!(launcher.stop());
        assert_eq!(host::life_of(agent), Life::Gone);
    }

    #[cfg(unix)]
    #[test]
    fn the_last_look_at_an_agent_below_its_launcher_is_always_a_fresh_one() {
        let mut launcher = terminal("sleep 60 & wait; exec sleep 60");
        assert_eq!(launcher.life(), Life::Unknown);
        let root = launcher.child.id();
        let agent = loop {
            if let Some(pid) = below(root).pop() {
                break pid;
            }
            std::thread::sleep(POLL);
        };
        launcher.found = Process::of(agent);
        assert!(launcher.ended().is_none());
        assert_eq!(launcher.life(), Life::Runs);
        host::send(agent, true);
        while host::life_of(agent) != Life::Gone {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(launcher.life(), Life::Gone);
        assert!(launcher.left().is_none() && launcher.stop());
    }

    #[test]
    fn a_report_says_answered_only_when_an_answer_was_seen() {
        for resumed in [true, false] {
            assert!(back_why(resumed, Heard::Answer).ends_with(" and answered"));
            assert!(!back_why(resumed, Heard::Nothing).contains("answered"));
        }
    }
}
