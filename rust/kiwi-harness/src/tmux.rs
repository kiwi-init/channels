//! Interactive harnesses in tmux panes: kiwi types each message into the harness's own TUI and
//! watches for the turn to end. Port of the pane plumbing in `src/loop/tmux.ts`, `src/tmux-pane.ts`
//! and the Claude Code session probe in `src/loop/claude.ts`.
//!
//! Each agent's harness runs as the only window of a detached session on kiwi's private tmux
//! socket. Its pane process leads its own process group, so stopping it takes everything it
//! started. Turn ends come from a [`Probe`]: Claude Code's `sessions/<pid>.json` status where it
//! writes one, otherwise the screen holding still for a while.

use crate::HarnessKind;
use crate::process::{Sig, alive, group_alive, kill_group};
use crate::protocol::{Harness, Out};
use crate::spec::{AgentEvent, Capabilities, Permission};
use serde_json::Value;
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

/// Which interactive harness runs in the pane.
#[derive(Clone, Debug, PartialEq)]
pub enum TmuxHarness {
    Claude,
    Codex,
    Gemini,
    /// Anything else: this exact command line, with no resume.
    Other(Vec<String>),
}

#[derive(Clone, Debug)]
pub struct TmuxSpec {
    pub harness: TmuxHarness,
    pub bin: PathBuf,
    pub dir: PathBuf,
    /// The whole environment, as for headless specs. Empty inherits the daemon's.
    pub env: Vec<(String, String)>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub permission: Permission,
    /// kiwi's private tmux server socket.
    pub socket: PathBuf,
    /// The tmux program. `KIWI_TMUX` in TypeScript.
    pub tmux: PathBuf,
    /// With no session file to read, a screen unchanged this long after typing is an ended turn.
    pub settle: Duration,
    /// Where Claude Code keeps `sessions/<pid>.json` (`CLAUDE_CONFIG_DIR`, or `~/.claude`).
    pub claude_dir: Option<PathBuf>,
}

impl TmuxSpec {
    pub fn new(
        harness: TmuxHarness,
        bin: impl Into<PathBuf>,
        dir: impl Into<PathBuf>,
        socket: impl Into<PathBuf>,
    ) -> Self {
        TmuxSpec {
            harness,
            bin: bin.into(),
            dir: dir.into(),
            env: Vec::new(),
            model: None,
            effort: None,
            permission: Permission::Default,
            socket: socket.into(),
            tmux: "tmux".into(),
            settle: Duration::from_secs(10),
            claude_dir: None,
        }
    }
}

/// The command line an interactive harness starts with. The brief is typed, not passed here.
pub fn argv(spec: &TmuxSpec, resume: Option<&str>) -> Vec<String> {
    let bin = spec.bin.to_string_lossy().into_owned();
    let mut a = vec![bin];
    let flag = |a: &mut Vec<String>, f: &str, v: &str| {
        a.push(f.to_owned());
        a.push(v.to_owned());
    };
    match &spec.harness {
        TmuxHarness::Claude => {
            if let Some(r) = resume {
                flag(&mut a, "--resume", r);
            }
            if let Some(m) = &spec.model {
                flag(&mut a, "--model", m);
            }
            if let Some(e) = &spec.effort {
                flag(&mut a, "--effort", e);
            }
            if let Some(mode) = spec.permission.claude_mode() {
                flag(&mut a, "--permission-mode", mode);
            }
        }
        TmuxHarness::Codex => {
            if let Some(r) = resume {
                a.push("resume".into());
                a.push(r.into());
            }
            if let Some(m) = &spec.model {
                flag(&mut a, "-m", m);
            }
            if let Some(e) = &spec.effort {
                flag(&mut a, "-c", &format!("model_reasoning_effort=\"{e}\""));
            }
            match spec.permission {
                Permission::Default => {}
                Permission::AcceptEdits => a.extend(
                    [
                        "--sandbox",
                        "workspace-write",
                        "--ask-for-approval",
                        "on-request",
                    ]
                    .map(str::to_owned),
                ),
                Permission::Plan => a.extend(
                    ["--sandbox", "read-only", "--ask-for-approval", "on-request"]
                        .map(str::to_owned),
                ),
                Permission::Bypass => a.push("--dangerously-bypass-approvals-and-sandbox".into()),
            }
        }
        TmuxHarness::Gemini => {
            if let Some(m) = &spec.model {
                flag(&mut a, "-m", m);
            }
            if let Some(r) = resume {
                flag(&mut a, "--resume", r);
            }
        }
        TmuxHarness::Other(argv) => return argv.clone(),
    }
    a
}

/// With a tmux that can't report bracketed paste, a screen this still means the prompt is up.
const READY_STILL: Duration = Duration::from_millis(500);

/// One tmux pane on kiwi's socket.
#[derive(Clone, Debug)]
pub struct Pane {
    tmux: PathBuf,
    socket: PathBuf,
    id: String,
    session: String,
    pid: u32,
}

fn run(tmux: &Path, socket: &Path, args: &[&str]) -> Option<String> {
    let out = Command::new(tmux)
        .arg("-u")
        .arg("-S")
        .arg(socket)
        .args(args)
        .stdin(std::process::Stdio::null())
        .output()
        .ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

impl Pane {
    fn tmux(&self, args: &[&str]) -> Option<String> {
        run(&self.tmux, &self.socket, args)
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn screen(&self) -> Option<String> {
        self.tmux(&["capture-pane", "-p", "-J", "-t", &self.id])
    }

    /// Whether the program in the pane has turned bracketed paste on: its prompt is ready. `None`
    /// when this tmux can't say (`bracket_paste_flag` is new in tmux 3.5).
    pub fn bracketed(&self) -> Option<bool> {
        match self
            .tmux(&[
                "display-message",
                "-p",
                "-t",
                &self.id,
                "#{bracket_paste_flag}",
            ])?
            .trim()
        {
            "1" => Some(true),
            "0" => Some(false),
            _ => None,
        }
    }

    /// Pastes `text` as one bracketed paste, then presses Enter.
    pub fn type_text(&self, text: &str) -> bool {
        let buffer = format!("kiwi-{}", self.session);
        let pasted = self
            .tmux(&["set-buffer", "-b", &buffer, "--", text])
            .is_some()
            && self
                .tmux(&["paste-buffer", "-p", "-d", "-b", &buffer, "-t", &self.id])
                .is_some();
        if !pasted {
            self.tmux(&["delete-buffer", "-b", &buffer]);
            return false;
        }
        self.keys(&["Enter"])
    }

    pub fn keys(&self, keys: &[&str]) -> bool {
        let mut args = vec!["send-keys", "-t", &self.id];
        args.extend_from_slice(keys);
        self.tmux(&args).is_some()
    }

    pub fn alive(&self) -> bool {
        alive(self.pid)
    }

    /// Ends the pane's process group gently, then by force after `grace`, and closes its session.
    pub fn stop(&self, grace: Duration) {
        kill_group(self.pid, Sig::Term);
        let pane = self.clone();
        tokio::spawn(async move {
            let until = tokio::time::Instant::now() + grace;
            while group_alive(pane.pid) && tokio::time::Instant::now() < until {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            kill_group(pane.pid, Sig::Kill);
            // By the pane's id, never the session's name: a new session under the same name
            // (the loop's next one) may have started in the meantime.
            pane.tmux(&["kill-pane", "-t", &pane.id]);
        });
    }
}

fn session_name(agent: &str) -> String {
    let clean: String = agent
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    format!("kiwi-{clean}")
}

/// Starts the harness in a new detached session and returns its pane and driver.
pub fn start(
    spec: &TmuxSpec,
    agent: &str,
    brief: String,
    resume: Option<String>,
) -> Result<(Pane, TmuxDriver), String> {
    let session = session_name(agent);
    // A session left from a kiwi that died goes first: the agent has one pane, never two.
    run(
        &spec.tmux,
        &spec.socket,
        &["kill-session", "-t", &format!("={session}")],
    );
    let dir = spec.dir.to_string_lossy().into_owned();
    let mut args: Vec<String> = [
        "new-session",
        "-d",
        "-P",
        "-F",
        "#{pane_id}\t#{pane_pid}",
        "-s",
        &session,
        "-x",
        "200",
        "-y",
        "50",
        "-c",
        &dir,
        "--",
    ]
    .map(str::to_owned)
    .to_vec();
    let mut command = argv(spec, resume.as_deref());
    if !spec.env.is_empty() {
        // A whole environment is too big for one tmux command (tmux caps a message near 16 KB), so
        // the pane runs a one-shot launcher script that sets it and removes itself.
        let mut env = vec!["env".to_owned(), "-i".to_owned()];
        env.extend(spec.env.iter().map(|(k, v)| format!("{k}={v}")));
        env.append(&mut command);
        let script = std::env::temp_dir().join(format!("{session}-{}.sh", now_ms()));
        let body = format!(
            "#!/bin/sh\nrm -f \"$0\"\nexec {}\n",
            env.iter().map(|w| quote(w)).collect::<Vec<_>>().join(" ")
        );
        write_private(&script, &body)
            .map_err(|e| format!("couldn't write the pane's launcher: {e}"))?;
        command = vec!["/bin/sh".to_owned(), script.to_string_lossy().into_owned()];
    }
    args.extend(command);
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let said = run(&spec.tmux, &spec.socket, &refs)
        .ok_or_else(|| format!("tmux couldn't start {} in a pane", spec.bin.display()))?;
    let (id, pid) = said
        .trim()
        .split_once('\t')
        .ok_or_else(|| format!("tmux said {said:?} for the new pane"))?;
    let pid: u32 = pid
        .parse()
        .map_err(|_| format!("tmux gave no pane pid ({said:?})"))?;
    let pane = Pane {
        tmux: spec.tmux.clone(),
        socket: spec.socket.clone(),
        id: id.to_owned(),
        session,
        pid,
    };
    let probe = match spec.harness {
        TmuxHarness::Claude => Probe::Claude(
            spec.claude_dir
                .clone()
                .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".claude")))
                .unwrap_or_default(),
        ),
        _ => Probe::Screen,
    };
    let kind = match spec.harness {
        TmuxHarness::Codex => HarnessKind::Codex,
        _ => HarnessKind::Claude,
    };
    Ok((
        pane.clone(),
        TmuxDriver::new(pane, kind, probe, spec.settle, brief, resume),
    ))
}

/// A word for `sh`, in single quotes.
fn quote(word: &str) -> String {
    format!("'{}'", word.replace('\'', "'\\''"))
}

fn write_private(path: &Path, body: &str) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o700)
        .open(path)?;
    f.write_all(body.as_bytes())
}

/// How a pane's turn end is seen.
#[derive(Clone, Debug)]
pub enum Probe {
    /// Claude Code writes `<dir>/sessions/<pid>.json` with its session id and status.
    Claude(PathBuf),
    /// The screen held still for the settle time.
    Screen,
}

/// What Claude Code's session file says.
#[derive(Debug, PartialEq)]
pub struct ClaudeSession {
    pub session_id: String,
    pub idle: bool,
    /// When the status last changed, in ms since the epoch.
    pub since: Option<u64>,
}

/// Reads `<dir>/sessions/<pid>.json`. A half-written file reads as not there yet.
pub fn claude_session(dir: &Path, pid: u32) -> Option<ClaudeSession> {
    let text = std::fs::read_to_string(dir.join("sessions").join(format!("{pid}.json"))).ok()?;
    let v: Value = serde_json::from_str(&text).ok()?;
    let session_id = v
        .get("sessionId")?
        .as_str()
        .filter(|s| !s.is_empty())?
        .to_owned();
    Some(ClaudeSession {
        session_id,
        idle: v.get("status").and_then(Value::as_str) == Some("idle"),
        since: v.get("statusUpdatedAt").and_then(Value::as_u64),
    })
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Drives one pane: types what's queued once the prompt is ready, one turn at a time, and reports
/// the turn's end from its probe.
pub struct TmuxDriver {
    pane: Pane,
    kind: HarnessKind,
    probe: Probe,
    settle: Duration,
    queue: VecDeque<String>,
    ready: bool,
    busy: bool,
    typed_at: Instant,
    typed_ms: u64,
    screen: String,
    screen_at: Instant,
    session: Option<String>,
    said_started: bool,
}

impl TmuxDriver {
    fn new(
        pane: Pane,
        kind: HarnessKind,
        probe: Probe,
        settle: Duration,
        brief: String,
        resume: Option<String>,
    ) -> Self {
        let now = Instant::now();
        TmuxDriver {
            pane,
            kind,
            probe,
            settle,
            queue: VecDeque::from([brief]),
            ready: false,
            busy: false,
            typed_at: now,
            typed_ms: 0,
            screen: String::new(),
            screen_at: now,
            session: resume,
            said_started: false,
        }
    }

    fn started(&mut self, out: &mut Out) {
        if !self.said_started {
            self.said_started = true;
            out.event(AgentEvent::started(
                self.session.clone().unwrap_or_default(),
                None,
            ));
        }
    }
}

impl Harness for TmuxDriver {
    fn kind(&self) -> HarnessKind {
        self.kind
    }
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            queue: true,
            interrupt: true,
            resume: !matches!(self.probe, Probe::Screen),
        }
    }
    fn start(&mut self, _out: &mut Out) {}
    fn send(&mut self, text: &str, _out: &mut Out) {
        self.queue.push_back(text.to_owned());
    }
    fn interrupt(&mut self, _out: &mut Out) -> bool {
        self.pane.keys(&["Escape"])
    }
    fn line(&mut self, _line: &str, _out: &mut Out) {}
    fn tick(&mut self, out: &mut Out) {
        let now = Instant::now();
        if let Some(screen) = self.pane.screen()
            && screen != self.screen
        {
            self.screen = screen;
            self.screen_at = now;
            // A screen that moves is the harness at work: the supervisor's stall clock restarts.
            out.activity = true;
        }
        if let Probe::Claude(dir) = &self.probe
            && let Some(found) = claude_session(dir, self.pane.pid)
        {
            self.session = Some(found.session_id.clone());
            self.started(out);
            if self.busy && found.idle && found.since.is_some_and(|t| t >= self.typed_ms) {
                self.busy = false;
                out.event(AgentEvent::turn_ok());
            }
        }
        if !self.ready {
            self.ready = match self.pane.bracketed() {
                Some(on) => on,
                // An older tmux: the prompt is ready once something is on screen and holds still.
                None => {
                    !self.screen.trim().is_empty()
                        && now.duration_since(self.screen_at) >= READY_STILL
                }
            };
            if !self.ready {
                return;
            }
            if matches!(self.probe, Probe::Screen) {
                self.started(out);
            }
        }
        if self.busy
            && matches!(self.probe, Probe::Screen)
            && now.duration_since(self.typed_at) >= self.settle
            && now.duration_since(self.screen_at) >= self.settle
        {
            self.busy = false;
            out.event(AgentEvent::turn_ok());
        }
        if !self.busy
            && let Some(text) = self.queue.pop_front()
        {
            if self.pane.type_text(&text) {
                self.busy = true;
                self.typed_at = now;
                self.typed_ms = now_ms();
            } else {
                out.event(AgentEvent::turn_failed("tmux couldn't type into the pane"));
            }
        }
    }
    fn session_id(&self) -> Option<&str> {
        self.session.as_deref()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interactive_command_lines_resume_and_carry_model_effort_and_permission() {
        let mut spec = TmuxSpec::new(TmuxHarness::Claude, "/bin/claude", "/w", "/s");
        spec.model = Some("opus".into());
        spec.permission = Permission::Bypass;
        assert_eq!(
            argv(&spec, Some("s-1")),
            [
                "/bin/claude",
                "--resume",
                "s-1",
                "--model",
                "opus",
                "--permission-mode",
                "bypassPermissions"
            ]
        );
        let mut codex = TmuxSpec::new(TmuxHarness::Codex, "/bin/codex", "/w", "/s");
        codex.effort = Some("high".into());
        codex.permission = Permission::Bypass;
        assert_eq!(
            argv(&codex, Some("th")),
            [
                "/bin/codex",
                "resume",
                "th",
                "-c",
                "model_reasoning_effort=\"high\"",
                "--dangerously-bypass-approvals-and-sandbox"
            ]
        );
        let gemini = TmuxSpec::new(TmuxHarness::Gemini, "/bin/gemini", "/w", "/s");
        assert_eq!(argv(&gemini, None), ["/bin/gemini"]);
        let other = TmuxSpec::new(
            TmuxHarness::Other(vec!["x".into(), "-y".into()]),
            "/bin/x",
            "/w",
            "/s",
        );
        assert_eq!(argv(&other, Some("ignored")), ["x", "-y"]);
    }

    #[test]
    fn claude_session_file_gives_the_id_and_whether_its_idle() {
        let dir = std::env::temp_dir().join(format!("kiwi-harness-claude-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("sessions")).unwrap();
        std::fs::write(
            dir.join("sessions/42.json"),
            r#"{"sessionId":"s-9","status":"idle","statusUpdatedAt":1700}"#,
        )
        .unwrap();
        assert_eq!(
            claude_session(&dir, 42),
            Some(ClaudeSession {
                session_id: "s-9".into(),
                idle: true,
                since: Some(1700)
            })
        );
        std::fs::write(dir.join("sessions/43.json"), r#"{"sessionId":"s-9","sta"#).unwrap();
        assert_eq!(claude_session(&dir, 43), None);
        assert_eq!(claude_session(&dir, 44), None);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn words_are_quoted_for_sh() {
        assert_eq!(quote("a b"), "'a b'");
        assert_eq!(quote("it's"), "'it'\\''s'");
    }

    #[test]
    fn session_names_are_safe_for_tmux() {
        assert_eq!(session_name("quick-wren"), "kiwi-quick-wren");
        assert_eq!(session_name("a.b:c"), "kiwi-a-b-c");
    }
}
