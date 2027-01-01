#![cfg(unix)]

mod room;

use room::{Home, said};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::{Child, Command, Output, Stdio};
use std::time::{Duration, Instant};

const WAIT: Duration = Duration::from_secs(40);

const CLAUDE: &str = r#"#!/bin/sh
case "$1" in --version) echo "2.9.9 (Claude Code)"; exit 0 ;; agents) echo "[]"; exit 0 ;; esac
mode=$(cat "$HOME/mode")
[ "$mode" = dies ] && exit 3
if [ "$mode" = idles ]; then
  mkdir -p "$HOME/.claude/sessions"
  printf '{"sessionId":"%s","status":"idle"}' "$2" > "$HOME/.claude/sessions/$$.json"
  while :; do sleep 0.2; done
fi
id=fresh-$$
case "$1/$mode" in --resume/forgets*) ;; --resume/mixes*) id=old ;; --resume/*) id=$2 ;; esac
for prompt; do :; done
echo "$$ $id $KIWI_AS" >> "$HOME/started"
mkdir -p "$HOME/.claude/sessions" "$HOME/.claude/projects/work"
state="$HOME/.claude/sessions/$$.json"
trap '[ -e "$HOME/slow" ] && touch "$HOME/ending" && sleep 2; rm -f "$state"; exit 0' TERM INT HUP
export CLAUDECODE=1 CLAUDE_PID=$$ CLAUDE_CODE_SESSION_ID=$id
printf '{"session_id":"%s","cwd":"%s","source":"startup"}' "$id" "$PWD" |
  "$CHANNELS_BIN" --harness claude hook session-start > "$HOME/hook.$$" 2>&1
printf '{"sessionId":"%s","status":"busy"}' "$id" > "$state"
log="$HOME/.claude/projects/work/$id.jsonl"
printf '{"type":"user","message":{"content":"%s"}}\n' "$prompt" >> "$log"
"$CHANNELS_BIN" listen --now > "$HOME/heard.$$" 2>&1
case $mode in
  *thinks) while :; do sleep 0.2; done ;;
  fails) printf '{"type":"assistant","isApiErrorMessage":true,"message":{"content":"no credit left"}}\n' >> "$log" ;;
  *) printf '{"type":"assistant","message":{"model":"m","content":"on it"}}\n' >> "$log" ;;
esac
printf '{"sessionId":"%s","status":"idle","statusUpdatedAt":1}' "$id" > "$state"
while :; do sleep 0.2; done
"#;

#[cfg(target_os = "linux")]
const TMUX_WITH_AN_EDITOR_AFTER_CTRL_C: &str = r#"#!/bin/sh
REAL "$@"
code=$?
case "$*" in *C-c)
  REAL "$1" "$2" "$3" send-keys -t "$6" 'cat > "$HOME/typed"' Enter
  while [ "$(REAL "$1" "$2" "$3" display-message -p -t "$6" '#{pane_current_command}')" != cat ]; do sleep 0.05; done
  touch "$HOME/edited" ;;
esac
exit $code
"#;

struct Work {
    home: Home,
    relay: room::Relay,
}

fn until<T>(what: &str, home: &Home, mut look: impl FnMut() -> Option<T>) -> T {
    let last = Instant::now() + WAIT;
    loop {
        if let Some(found) = look() {
            return found;
        }
        assert!(
            Instant::now() < last,
            "{what} never happened\n{}",
            home.log()
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn alive(pid: u32) -> bool {
    let pid = rustix::process::Pid::from_raw(pid as i32).unwrap();
    rustix::process::test_kill_process(pid).is_ok()
}

impl Work {
    fn with_an_agent_started_by_hand_that_is_gone() -> Work {
        Work::after(|work| Some(work.by_hand("s1")))
    }

    #[cfg(target_os = "linux")]
    fn with_an_agent_gone_from_its_tmux_pane() -> Work {
        Work::after(|work| {
            let mut c = Command::new("tmux");
            work.home.env(&mut c);
            c.env("SHELL", bash());
            c.args(["new-session", "-d", "-s", "old", "-n", "old"]);
            assert!(c.status().unwrap().success());
            work.type_in_the_pane("claude --resume s1 -- hello");
            None
        })
    }

    fn after(start: impl FnOnce(&Work) -> Option<Child>) -> Work {
        let (home, relay) = Home::seated();
        let bin = home.bin();
        std::fs::create_dir_all(&bin).unwrap();
        let claude = bin.join("claude");
        std::fs::write(&claude, CLAUDE).unwrap();
        std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).unwrap();
        let work = Work { home, relay };
        work.mode("answers");
        work.home.run("daemon start");
        let first = start(&work);
        let pid = until("the first agent", &work.home, || work.started().pop()).0;
        until("the first session", &work.home, || {
            (work.seat()["pid"] == json!(pid)).then_some(())
        });
        until("its first answer", &work.home, || {
            work.transcript("s1").contains("on it").then_some(())
        });
        let gone = rustix::process::Pid::from_raw(pid as i32).unwrap();
        rustix::process::kill_process(gone, rustix::process::Signal::Kill).unwrap();
        if let Some(mut first) = first {
            first.wait().unwrap();
        }
        until("its end", &work.home, || (!alive(pid)).then_some(()));
        let _ = std::fs::remove_file(work.path("started"));
        assert!(work.seat()["started"].is_string(), "{}", work.seat());
        work
    }

    fn by_hand(&self, session: &str) -> Child {
        let mut c = Command::new(self.home.bin().join("claude"));
        self.home.env(&mut c);
        c.args(["--resume", session, "--", "hello"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        c.spawn().unwrap()
    }

    fn path(&self, name: &str) -> PathBuf {
        self.home.dir.path().join(name)
    }

    fn mode(&self, mode: &str) {
        std::fs::write(self.path("mode"), mode).unwrap();
    }

    fn transcript(&self, id: &str) -> String {
        let file = format!(".claude/projects/work/{id}.jsonl");
        std::fs::read_to_string(self.path(&file)).unwrap_or_default()
    }

    fn seat(&self) -> Value {
        let text = std::fs::read_to_string(self.home.kiwi().join("config.json")).unwrap();
        let cfg: Value = serde_json::from_str(&text).unwrap();
        let work = std::fs::canonicalize(self.home.work()).unwrap();
        let at = &cfg["bindings"][work.to_str().unwrap()];
        match at {
            Value::Array(seats) => seats[0].clone(),
            one => one.clone(),
        }
    }

    fn started(&self) -> Vec<(u32, String)> {
        let text = std::fs::read_to_string(self.path("started")).unwrap_or_default();
        text.lines()
            .map(|l| {
                let words: Vec<&str> = l.split(' ').collect();
                (words[0].parse().unwrap(), words[1].to_string())
            })
            .collect()
    }

    fn opened(&self) -> Option<u32> {
        let text = std::fs::read_to_string(self.path("opened")).ok()?;
        text.trim().parse().ok()
    }

    fn up(&self, line: &str) -> Child {
        self.home.command(line).spawn().unwrap()
    }

    fn ended(&self, mut child: Child) -> Output {
        until("its end", &self.home, || child.try_wait().unwrap());
        let (tell, told) = std::sync::mpsc::channel();
        std::thread::spawn(move || tell.send(child.wait_with_output()));
        let out = told.recv_timeout(Duration::from_secs(5));
        out.expect("an agent it left running holds its output")
            .unwrap()
    }

    fn the_agent_is_back_and_heard(&self, words: &str) -> u32 {
        let (pid, session) = until("a started agent", &self.home, || self.started().pop());
        assert_eq!(session, "s1", "it resumes the session it had");
        until("the seat's new session", &self.home, || {
            (self.seat()["pid"] == json!(pid)).then_some(())
        });
        let heard = until("the message", &self.home, || {
            let text = ["hook", "heard"].map(|from| self.path(&format!("{from}.{pid}")));
            let text = text.map(|from| std::fs::read_to_string(from).unwrap_or_default());
            text.into_iter().find(|text| text.contains(words))
        });
        assert!(alive(pid), "{heard}");
        assert!(self.seat().get("hold").is_none(), "{}", self.seat());
        pid
    }

    fn free_again(&self) {
        let seat = self.seat();
        assert!(seat.get("hold").is_none(), "{seat}");
        assert!(seat.get("upKey").is_none(), "{seat}");
        assert!(seat.get("upBy").is_none(), "{seat}");
        assert_eq!(seat["session"], "s1", "{seat}");
    }

    fn end(&self, pid: u32) {
        let pid = rustix::process::Pid::from_raw(pid as i32).unwrap();
        rustix::process::kill_process(pid, rustix::process::Signal::Term).unwrap();
    }
}

impl Drop for Work {
    fn drop(&mut self) {
        for (pid, _) in self.started() {
            if alive(pid) {
                self.end(pid);
            }
        }
        let _ = self.tmux(&["kill-server"]);
    }
}

impl Work {
    fn tmux(&self, args: &[&str]) -> std::io::Result<Output> {
        let mut c = Command::new("tmux");
        self.home.env(&mut c);
        c.args(args).output()
    }

    fn in_tmux(&self, args: &[&str]) -> String {
        let out = self.tmux(args).unwrap();
        assert!(out.status.success(), "{args:?}: {}", said(&out));
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    }

    #[cfg(target_os = "linux")]
    fn type_in_the_pane(&self, line: &str) {
        self.in_tmux(&["send-keys", "-t", "=old:", line, "Enter"]);
    }

    #[cfg(target_os = "linux")]
    fn old_pane(&self, what: &str) -> String {
        self.in_tmux(&["display-message", "-p", "-t", "=old:", what])
    }

    fn windows(&self) -> Vec<String> {
        let names = self.in_tmux(&["list-windows", "-a", "-F", "#{window_name}"]);
        names.lines().map(String::from).collect()
    }
}

#[cfg(target_os = "linux")]
fn bash() -> PathBuf {
    let path = std::env::var_os("PATH").unwrap();
    let mut all = std::env::split_paths(&path).map(|dir| dir.join("bash"));
    all.find(|at| at.exists()).unwrap()
}

fn no_tmux() -> bool {
    let none = Command::new("tmux").arg("-V").output().is_err();
    if none {
        eprintln!("no tmux here: skipped");
    }
    none
}

#[cfg(target_os = "linux")]
fn parent_of(pid: u32) -> String {
    let status = std::fs::read_to_string(format!("/proc/{pid}/status")).unwrap();
    let parent = status.lines().find_map(|l| l.strip_prefix("PPid:"));
    parent.unwrap().trim().to_string()
}

#[cfg(target_os = "linux")]
#[test]
fn up_types_into_the_agents_old_pane_when_its_shell_is_idle() {
    if no_tmux() {
        return;
    }
    let work = Work::with_an_agent_gone_from_its_tmux_pane();
    work.relay.say("@wren the build is green");
    let out = work.ended(work.up("channel up --since 7d"));
    assert!(out.status.success(), "{}", said(&out));
    let pid = work.the_agent_is_back_and_heard("the build is green");
    assert_eq!(work.windows(), ["old"], "{}", said(&out));
    assert_eq!(parent_of(pid), work.old_pane("#{pane_pid}"));
    let shown = work.in_tmux(&["capture-pane", "-p", "-J", "-t", "=old:"]);
    assert!(shown.contains("KIWI_UP_TICKET="), "{shown}");
    assert!(shown.contains("channel up --redeem"), "{shown}");
}

#[cfg(target_os = "linux")]
#[test]
fn an_agent_that_ends_at_once_in_its_old_pane_is_not_waited_for() {
    if no_tmux() {
        return;
    }
    let work = Work::with_an_agent_gone_from_its_tmux_pane();
    work.mode("dies");
    let out = work.ended(work.up("channel up --since 7d"));
    assert!(
        said(&out).contains("Claude Code exited before it started a session"),
        "{}",
        said(&out)
    );
    let shown = work.in_tmux(&["capture-pane", "-p", "-J", "-t", "=old:"]);
    assert!(shown.contains("KIWI_UP_TICKET="), "{shown}");
    work.free_again();
}

#[cfg(target_os = "linux")]
#[test]
fn up_never_types_into_a_pane_with_an_editor_open() {
    if no_tmux() {
        return;
    }
    let work = Work::with_an_agent_gone_from_its_tmux_pane();
    work.type_in_the_pane("cat > \"$HOME/typed\"");
    until("the editor", &work.home, || {
        (work.old_pane("#{pane_current_command}") == "cat").then_some(())
    });
    let before = work.in_tmux(&["capture-pane", "-p", "-t", "=old:"]);

    let out = work.ended(work.up("channel up --since 7d"));
    assert!(out.status.success(), "{}", said(&out));
    let pid = until("a started agent", &work.home, || work.started().pop()).0;
    assert_ne!(parent_of(pid), work.old_pane("#{pane_pid}"));
    assert_eq!(work.old_pane("#{pane_current_command}"), "cat");
    assert_eq!(std::fs::read(work.path("typed")).unwrap(), b"");
    let after = work.in_tmux(&["capture-pane", "-p", "-t", "=old:"]);
    assert_eq!(after, before);
    let mut windows = work.windows();
    windows.sort();
    assert_eq!(windows, ["old", "wren"], "{}", said(&out));
}

#[cfg(target_os = "linux")]
#[test]
fn up_never_types_into_a_shell_that_waits_for_an_answer() {
    if no_tmux() {
        return;
    }
    let work = Work::with_an_agent_gone_from_its_tmux_pane();
    work.type_in_the_pane("echo > \"$HOME/asks\"; read answer; echo \"$answer\" > \"$HOME/typed\"");
    until("the question", &work.home, || {
        work.path("asks").exists().then_some(())
    });
    std::thread::sleep(Duration::from_millis(300));

    let out = work.ended(work.up("channel up --since 7d"));
    assert!(out.status.success(), "{}", said(&out));
    let pid = until("a started agent", &work.home, || work.started().pop()).0;
    assert_ne!(parent_of(pid), work.old_pane("#{pane_pid}"));
    work.type_in_the_pane("mine");
    let typed = until("the answer", &work.home, || {
        std::fs::read_to_string(work.path("typed"))
            .ok()
            .filter(|t| !t.is_empty())
    });
    assert_eq!(typed, "mine\n");
}

#[cfg(target_os = "linux")]
#[test]
fn an_editor_opened_while_up_types_gets_nothing() {
    if no_tmux() {
        return;
    }
    let work = Work::with_an_agent_gone_from_its_tmux_pane();
    let path = std::env::var_os("PATH").unwrap();
    let real = std::env::split_paths(&path)
        .map(|dir| dir.join("tmux"))
        .find(|at| at.exists())
        .unwrap();
    let wrapper = TMUX_WITH_AN_EDITOR_AFTER_CTRL_C.replace("REAL", real.to_str().unwrap());
    let tmux = work.home.bin().join("tmux");
    std::fs::write(&tmux, wrapper).unwrap();
    std::fs::set_permissions(&tmux, std::fs::Permissions::from_mode(0o755)).unwrap();

    let out = work.ended(work.up("channel up --since 7d"));
    std::fs::remove_file(&tmux).unwrap();
    assert!(work.path("edited").exists(), "{}", said(&out));
    assert!(
        said(&out).contains("so its command was not typed"),
        "{}",
        said(&out)
    );
    assert_eq!(work.old_pane("#{pane_current_command}"), "cat");
    work.in_tmux(&["send-keys", "-t", "=old:", "Enter"]);
    let typed = until("the editor's first line", &work.home, || {
        std::fs::read_to_string(work.path("typed"))
            .ok()
            .filter(|t| !t.is_empty())
    });
    assert_eq!(typed, "\n");
    assert!(work.started().is_empty());
    work.free_again();
}

#[test]
fn the_line_up_prints_without_tmux_starts_the_agent() {
    let work = Work::with_an_agent_started_by_hand_that_is_gone();
    work.relay.say("@wren the build is green");

    let said_up = work
        .home
        .command("channel up --since 7d")
        .env("KIWI_TMUX", "no-tmux-here")
        .output()
        .unwrap();
    let shown = String::from_utf8_lossy(&said_up.stdout).into_owned();
    let at = shown.find("channel up --seat").expect(&shown);
    let line = shown[at..].lines().next().unwrap().trim();

    let seat = work.up(line);
    let pid = work.the_agent_is_back_and_heard("the build is green");
    std::thread::sleep(Duration::from_secs(1));
    assert!(alive(pid), "the agent keeps running in this terminal");
    work.end(pid);
    let out = work.ended(seat);
    assert!(out.status.success(), "{}", said(&out));
    assert!(said(&out).contains("is back, resuming session s1"));
}

#[test]
fn up_opens_a_tmux_window_with_the_agent_in_it() {
    if no_tmux() {
        return;
    }
    let work = Work::with_an_agent_started_by_hand_that_is_gone();
    work.relay.say("@wren the build is green");
    let mut other = Command::new("tmux");
    work.home.env(&mut other);
    other.env("CHANNELS_HOME", work.path("elsewhere")).args([
        "new-session",
        "-d",
        "-s",
        "other",
        "-n",
        "other",
    ]);
    assert!(other.status().unwrap().success());

    let out = work.ended(work.up("channel up --since 7d"));
    assert!(out.status.success(), "{}", said(&out));
    assert!(
        said(&out).contains("it resumed its session and answered"),
        "{}",
        said(&out)
    );
    let pid = work.the_agent_is_back_and_heard("the build is green");
    let mut windows = work.windows();
    windows.sort();
    assert_eq!(windows, ["other", "wren"]);
    assert!(alive(pid));
}

#[test]
fn an_older_command_that_asks_for_a_report_or_a_seat_is_refused_and_starts_nothing() {
    let work = Work::with_an_agent_started_by_hand_that_is_gone();
    let kiwi = work.home.kiwi();
    let token = std::fs::read_to_string(kiwi.join("daemon.token")).unwrap();
    let path = std::env::var("PATH").unwrap();
    for asks in [
        json!({ "reports": "0123456789abcdef", "since": "7d" }),
        json!({ "seat": "wren" }),
    ] {
        let mut daemon = UnixStream::connect(kiwi.join("daemon.sock")).unwrap();
        daemon.set_read_timeout(Some(WAIT)).unwrap();
        let ask = json!({
            "id": 1,
            "verb": "cmd",
            "token": token,
            "path": ["channel", "up"],
            "args": asks,
            "cwd": work.home.work(),
            "env": { "PATH": format!("{}:{path}", work.home.bin().display()), "HOME": work.path("") },
            "json": true,
        });
        writeln!(daemon, "{ask}").unwrap();
        let mut line = String::new();
        BufReader::new(daemon).read_line(&mut line).unwrap();
        let answer: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(answer["ok"], false, "{answer}");
        assert_eq!(
            answer["error"], "this kiwi command is too old for that: update it",
            "{answer}"
        );
    }
    assert!(work.started().is_empty());
}

#[test]
fn an_agent_that_ends_at_once_leaves_its_seat_free() {
    let work = Work::with_an_agent_started_by_hand_that_is_gone();
    work.mode("dies");
    let out = work.ended(work.up("channel up --seat wren"));
    assert_eq!(out.status.code(), Some(1), "{}", said(&out));
    assert!(
        said(&out).contains("Claude Code exited before it started a session"),
        "{}",
        said(&out)
    );
    work.free_again();

    work.mode("answers");
    let seat = work.up("channel up --seat wren");
    let pid = until("the agent", &work.home, || work.started().pop()).0;
    until("its seat", &work.home, || {
        (work.seat()["pid"] == json!(pid)).then_some(())
    });
    work.end(pid);
    work.ended(seat);
}

#[test]
fn an_agent_whose_first_answer_is_an_error_is_stopped_and_says_why() {
    let work = Work::with_an_agent_started_by_hand_that_is_gone();
    work.mode("fails");
    let id = "0123456789abcdef";
    let out = work.ended(work.up(&format!("channel up --seat wren --report {id}")));
    assert_eq!(out.status.code(), Some(1), "{}", said(&out));
    assert!(
        said(&out).contains("it is not answering: no credit left"),
        "{}",
        said(&out)
    );
    let (pid, _) = work.started().pop().unwrap();
    assert!(!alive(pid));
    work.free_again();
    assert_eq!(work.report(id)["result"], "failed");
}

fn slow_to_open(work: &Work) -> Child {
    std::fs::write(work.path("wait-then"), "").unwrap();
    let slow = CLAUDE.replace(
        "mode=$(cat",
        "if [ \"$KIWI_UP\" = 1 ]; then echo $$ > \"$HOME/opened\"; while [ -e \"$HOME/wait-then\" ]; do sleep 0.05; done; fi\nmode=$(cat",
    );
    std::fs::write(work.home.bin().join("claude"), slow).unwrap();
    let up = work.up("channel up --seat wren");
    until("up's agent", &work.home, || work.opened());
    assert_eq!(work.seat()["hold"]["up"], true, "{}", work.seat());
    up
}

fn started_by_hand(work: &Work, session: &str) -> Child {
    let hand = work.by_hand(session);
    until("the agent started by hand", &work.home, || {
        let heard = work.path(&format!("heard.{}", hand.id()));
        heard.exists().then_some(())
    });
    assert_eq!(work.seat()["hold"]["up"], true, "{}", work.seat());
    hand
}

#[test]
fn the_same_session_opened_by_hand_while_up_waits_keeps_the_seat() {
    let work = Work::with_an_agent_started_by_hand_that_is_gone();
    let up = slow_to_open(&work);
    let mut hand = started_by_hand(&work, "s1");

    let second = work.ended(work.up("channel up --seat wren"));
    let why = said(&second);
    assert!(why.contains("another kiwi up is starting it"), "{why}");

    std::fs::remove_file(work.path("wait-then")).unwrap();
    let out = work.ended(up);
    assert!(out.status.success(), "{}", said(&out));
    let why = format!(
        "opened by hand meanwhile, in process {}, and that one has the seat now",
        hand.id()
    );
    assert!(said(&out).contains(&why), "{}", said(&out));
    assert!(!alive(work.opened().unwrap()));
    assert!(hand.try_wait().unwrap().is_none());
    work.free_again();
    assert_eq!(work.seat()["pid"], hand.id(), "{}", work.seat());
    assert!(work.seat()["started"].is_string(), "{}", work.seat());

    let again = work.ended(work.up("channel up --seat wren"));
    assert!(said(&again).contains("nothing started"), "{}", said(&again));
    assert_eq!(work.seat()["pid"], hand.id(), "{}", work.seat());
    let hook = work.home.hook("prompt", hand.id());
    assert!(work.ended(hook).status.success());
    assert_eq!(work.seat()["pid"], hand.id(), "{}", work.seat());
    hand.kill().unwrap();
    hand.wait().unwrap();
}

#[test]
fn a_session_a_person_left_open_gets_the_seat_and_nothing_starts() {
    let work = Work::with_an_agent_started_by_hand_that_is_gone();
    work.mode("idles");
    let mut hand = work.by_hand("s1");
    let state = work.path(&format!(".claude/sessions/{}.json", hand.id()));
    until("the open session", &work.home, || {
        std::fs::read_to_string(&state)
            .ok()
            .filter(|t| t.contains("idle"))
    });
    work.mode("answers");
    let long_ago = std::time::SystemTime::now() - Duration::from_secs(3600);
    if cfg!(target_os = "linux") {
        let file = std::fs::File::options().write(true).open(&state).unwrap();
        file.set_modified(long_ago).unwrap();
    }

    let out = work.ended(work.up("channel up --seat wren"));
    assert!(out.status.success(), "{}", said(&out));
    let why = format!("already open in process {}", hand.id());
    assert!(said(&out).contains(&why), "{}", said(&out));
    assert!(said(&out).contains("nothing started"), "{}", said(&out));
    assert!(work.started().is_empty(), "{:?}", work.started());
    assert!(hand.try_wait().unwrap().is_none());
    assert_eq!(work.seat()["pid"], hand.id(), "{}", work.seat());
    work.free_again();
    hand.kill().unwrap();
    hand.wait().unwrap();

    let mut other = Command::new("sleep").arg("60").spawn().unwrap();
    let stale = work.path(&format!(".claude/sessions/{}.json", other.id()));
    std::fs::write(&stale, r#"{"sessionId":"s1","status":"idle"}"#).unwrap();
    let file = std::fs::File::options().write(true).open(&stale).unwrap();
    file.set_modified(long_ago).unwrap();
    let up = work.up("channel up --seat wren");
    let pid = until("the agent", &work.home, || work.started().pop()).0;
    until("its seat", &work.home, || {
        (work.seat()["pid"] == json!(pid)).then_some(())
    });
    other.kill().unwrap();
    other.wait().unwrap();
    work.end(pid);
    work.ended(up);
}

fn signal(pid: u32, signal: rustix::process::Signal) {
    let pid = rustix::process::Pid::from_raw(pid as i32).unwrap();
    rustix::process::kill_process(pid, signal).unwrap();
}

fn interrupt(up: &Child) {
    signal(up.id(), rustix::process::Signal::Int);
}

fn thinking(work: &Work, line: &str) -> (Child, u32) {
    thinking_as("thinks", work, line)
}

fn thinking_as(mode: &str, work: &Work, line: &str) -> (Child, u32) {
    work.mode(mode);
    let up = work.up(line);
    let pid = until("the agent", &work.home, || work.started().pop()).0;
    until("its seat", &work.home, || {
        (work.seat()["pid"] == json!(pid) && work.path(&format!("heard.{pid}")).exists())
            .then_some(())
    });
    std::thread::sleep(Duration::from_secs(1));
    (up, pid)
}

impl Work {
    fn add_to_the_transcript(&self, line: Value) {
        self.add_to_the_transcript_of("s1", line);
    }

    fn has_an_older_session(&self) {
        let copy = self.path(".claude/projects/copy");
        std::fs::create_dir_all(&copy).unwrap();
        std::fs::write(copy.join("old.jsonl"), "{}\n".repeat(10_000)).unwrap();
        std::thread::sleep(Duration::from_millis(30));
        let prompt = json!({"type": "user", "message": {"content": RESUMED}});
        self.add_to_the_transcript_of("old", prompt);
        self.add_to_the_transcript_of("old", answer());
    }

    fn add_to_the_transcript_of(&self, id: &str, line: Value) {
        use std::io::Write;
        let at = self.path(&format!(".claude/projects/work/{id}.jsonl"));
        let mut file = std::fs::File::options()
            .append(true)
            .create(true)
            .open(at)
            .unwrap();
        writeln!(file, "{line}").unwrap();
    }

    fn idle_by_hand(&self) -> Child {
        self.mode("idles");
        let hand = self.by_hand("s1");
        let state = self.path(&format!(".claude/sessions/{}.json", hand.id()));
        until("the open session", &self.home, || {
            std::fs::read_to_string(&state)
                .ok()
                .filter(|t| t.contains("idle"))
        });
        hand
    }

    fn report(&self, id: &str) -> Value {
        let file = self.home.kiwi().join(format!("up/report-{id}.json"));
        std::fs::read_to_string(file)
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default()
    }
}

#[test]
fn the_same_session_opened_by_hand_after_the_binding_ends_the_wait_and_has_the_seat() {
    for takes_it_itself in [false, true] {
        let work = Work::with_an_agent_started_by_hand_that_is_gone();
        let (up, pid) = thinking(&work, "channel up --seat wren");
        let mut hand = work.idle_by_hand();
        if takes_it_itself {
            let hook = work.home.hook("prompt", hand.id());
            assert!(work.ended(hook).status.success());
        }
        let out = work.ended(up);
        assert!(out.status.success(), "{}", said(&out));
        let why = format!("opened by hand meanwhile, in process {}", hand.id());
        assert!(said(&out).contains(&why), "{}", said(&out));
        assert!(!alive(pid));
        assert!(hand.try_wait().unwrap().is_none());
        assert_eq!(work.seat()["pid"], hand.id(), "{}", work.seat());
        hand.kill().unwrap();
        hand.wait().unwrap();
    }
}

const RESUMED: &str = "kiwi up restarted this session after the computer restarted. Check `kiwi status` and the repository before you carry on: things may have moved since.";

fn interrupted() -> Value {
    json!({"type": "user", "message": {"content": "[Request interrupted by user]"}})
}

fn answer() -> Value {
    json!({"type": "assistant", "message": {"model": "m", "content": "on it"}})
}

#[test]
fn an_agent_that_answers_and_is_gone_is_not_reported_as_back() {
    use rustix::process::Signal;
    let work = Work::with_an_agent_started_by_hand_that_is_gone();
    let id = "0123456789abcdef";
    let (up, pid) = thinking(&work, &format!("channel up --seat wren --report {id}"));
    signal(up.id(), Signal::Stop);
    work.add_to_the_transcript(answer());
    signal(pid, Signal::Kill);
    signal(up.id(), Signal::Cont);
    let out = work.ended(up);
    assert_eq!(out.status.code(), Some(1), "{}", said(&out));
    assert!(
        said(&out).contains("answered and then exited"),
        "{}",
        said(&out)
    );
    assert_eq!(work.report(id)["result"], "failed");
    work.free_again();
}

#[test]
fn after_a_start_that_was_killed_the_session_that_has_something_to_say_comes_back() {
    use rustix::process::Signal;
    for (mode, adds, by_hand, keeps) in [
        ("forgets-thinks", None, false, false),
        ("forgets-thinks", Some(interrupted()), false, false),
        ("forgets-thinks", Some(interrupted()), true, true),
        ("forgets-thinks", Some(answer()), false, true),
        ("mixes-thinks", None, false, false),
        ("mixes-thinks", Some(answer()), false, true),
    ] {
        let work = Work::with_an_agent_started_by_hand_that_is_gone();
        work.has_an_older_session();
        let (mut up, pid) = thinking_as(mode, &work, "channel up --seat wren");
        let fresh = match mode {
            "mixes-thinks" => "old".to_string(),
            _ => format!("fresh-{pid}"),
        };
        assert_eq!(work.seat()["session"], fresh, "{}", work.seat());
        assert!(up.try_wait().unwrap().is_none());
        assert!(!work.seat()["upBy"].is_null(), "{}", work.seat());
        signal(up.id(), Signal::Stop);
        if let Some(adds) = adds {
            work.add_to_the_transcript_of(&fresh, adds);
        }
        signal(up.id(), Signal::Kill);
        up.wait().unwrap();
        signal(pid, Signal::Kill);
        until("the agent's end", &work.home, || {
            (!alive(pid)).then_some(())
        });

        work.mode("answers");
        if by_hand {
            let mut hand = work.by_hand(&fresh);
            until("the seat", &work.home, || {
                (work.seat()["pid"] == json!(hand.id())).then_some(())
            });
            until("its words", &work.home, || {
                work.transcript(&fresh).contains("on it").then_some(())
            });
            hand.kill().unwrap();
            hand.wait().unwrap();
            let seat = work.seat();
            assert!(
                seat["upBy"].is_object() && seat["upKey"].is_string(),
                "{seat}"
            );
            std::fs::remove_file(work.path("started")).unwrap();
        }
        let up = work.up("channel up --seat wren");
        let (again, session) = until("the next agent", &work.home, || {
            work.started().pop().filter(|(next, _)| *next != pid)
        });
        let wanted = if keeps { fresh.as_str() } else { "s1" };
        assert_eq!(session, wanted);
        until("its return", &work.home, || {
            (work.seat()["pid"] == json!(again) && work.seat().get("upBy").is_none()).then_some(())
        });
        work.end(again);
        let out = work.ended(up);
        assert!(said(&out).contains("is back, resuming"), "{}", said(&out));
    }
}

#[test]
fn a_launcher_that_stays_does_not_hide_that_its_agent_is_gone() {
    use rustix::process::Signal;
    for (answers, why) in [
        (true, "answered and then exited"),
        (false, "exited before it answered"),
    ] {
        let work = Work::with_an_agent_started_by_hand_that_is_gone();
        let keeper = work.home.bin().join("keeper");
        let claude = work.home.bin().join("claude");
        let script = format!(
            "#!/bin/sh\necho $$ > \"$HOME/keeper\"\n{} \"$@\"\ntouch \"$HOME/left\"\nwhile :; do sleep 0.2; done\n",
            claude.display()
        );
        std::fs::write(&keeper, script).unwrap();
        std::fs::set_permissions(&keeper, std::fs::Permissions::from_mode(0o755)).unwrap();
        let set = format!("channel up --set-launcher {} --seat wren", keeper.display());
        work.home.run(&set);

        let (up, pid) = thinking(&work, "channel up --seat wren");
        let keeper = std::fs::read_to_string(work.path("keeper")).unwrap();
        let keeper: u32 = keeper.trim().parse().unwrap();
        assert_ne!(keeper, pid);
        signal(up.id(), Signal::Stop);
        if answers {
            work.add_to_the_transcript(answer());
        }
        signal(pid, Signal::Kill);
        until("the launcher's wait", &work.home, || {
            work.path("left").exists().then_some(())
        });
        assert!(alive(keeper));
        signal(up.id(), Signal::Cont);
        let out = work.ended(up);
        assert_eq!(out.status.code(), Some(1), "{}", said(&out));
        assert!(said(&out).contains(why), "{}", said(&out));
        assert!(!alive(keeper));
        work.free_again();
    }
}

#[test]
fn a_session_opened_by_hand_and_closed_again_is_not_reported_as_running() {
    let work = Work::with_an_agent_started_by_hand_that_is_gone();
    std::fs::write(work.path("slow"), "").unwrap();
    let (up, pid) = thinking(&work, "channel up --seat wren");
    let mut hand = work.idle_by_hand();
    until("the agent's end", &work.home, || {
        work.path("ending").exists().then_some(())
    });
    hand.kill().unwrap();
    hand.wait().unwrap();
    let out = work.ended(up);
    assert_eq!(out.status.code(), Some(1), "{}", said(&out));
    assert!(
        said(&out).contains("opened by hand and closed again"),
        "{}",
        said(&out)
    );
    assert!(!alive(pid));
    work.free_again();
}

#[test]
fn an_agent_that_was_removed_while_up_waits_is_said_to_be_gone() {
    let work = Work::with_an_agent_started_by_hand_that_is_gone();
    let (up, pid) = thinking(&work, "channel up --seat wren");
    let path = work.home.kiwi().join("config.json");
    let mut cfg: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    cfg["bindings"] = json!({});
    std::fs::write(&path, cfg.to_string()).unwrap();
    work.add_to_the_transcript(answer());
    let out = work.ended(up);
    assert_eq!(out.status.code(), Some(1), "{}", said(&out));
    assert!(
        said(&out).contains("the agent left or was removed meanwhile"),
        "{}",
        said(&out)
    );
    assert!(!alive(pid));
}

#[test]
fn an_agent_whose_seat_was_taken_is_not_reported_as_back() {
    use rustix::process::Signal;
    let work = Work::with_an_agent_started_by_hand_that_is_gone();
    let (up, pid) = thinking(&work, "channel up --seat wren");
    signal(up.id(), Signal::Stop);
    let mut hand = work.idle_by_hand();
    let state = work.path(&format!(".claude/sessions/{}.json", hand.id()));
    std::fs::remove_file(state).unwrap();
    let hook = work.home.hook("prompt", hand.id());
    assert!(work.ended(hook).status.success());
    assert_eq!(work.seat()["pid"], hand.id(), "{}", work.seat());
    work.add_to_the_transcript(answer());
    signal(up.id(), Signal::Cont);
    let out = work.ended(up);
    assert_eq!(out.status.code(), Some(1), "{}", said(&out));
    assert!(
        said(&out).contains("another process took its seat"),
        "{}",
        said(&out)
    );
    assert!(!alive(pid));
    assert_eq!(work.seat()["pid"], hand.id(), "{}", work.seat());
    hand.kill().unwrap();
    hand.wait().unwrap();
}

#[test]
fn the_report_says_only_what_was_seen() {
    for (mode, adds, why) in [
        ("thinks", Some(interrupted()), "it resumed its session"),
        (
            "forgets",
            None,
            "a fresh session took the seat and answered",
        ),
        ("mixes", None, "a fresh session took the seat and answered"),
    ] {
        let work = Work::with_an_agent_started_by_hand_that_is_gone();
        work.has_an_older_session();
        let id = "0123456789abcdef";
        let line = format!("channel up --seat wren --report {id}");
        let (up, pid) = match adds {
            Some(adds) => {
                let (up, pid) = thinking(&work, &line);
                work.add_to_the_transcript(adds);
                (up, pid)
            }
            None => {
                work.mode(mode);
                let up = work.up(&line);
                let pid = until("the agent", &work.home, || work.started().pop()).0;
                (up, pid)
            }
        };
        let report = until("the report", &work.home, || {
            Some(work.report(id)).filter(|r| r["result"] == "restored")
        });
        assert_eq!(report["why"], why, "{report}");
        assert!(work.seat().get("upBy").is_none(), "{}", work.seat());
        work.end(pid);
        work.ended(up);
    }
}

#[test]
fn ctrl_c_before_the_first_answer_ends_up_and_its_agent() {
    let work = Work::with_an_agent_started_by_hand_that_is_gone();
    work.mode("thinks");
    let up = work.up("channel up --seat wren");
    let pid = until("the agent", &work.home, || work.started().pop()).0;
    until("its session", &work.home, || {
        let heard = work.path(&format!("heard.{pid}"));
        heard.exists().then_some(())
    });
    std::thread::sleep(Duration::from_secs(1));
    interrupt(&up);
    let out = work.ended(up);
    assert_eq!(out.status.code(), Some(1), "{}", said(&out));
    assert!(
        said(&out).contains("the agent was stopped with it"),
        "{}",
        said(&out)
    );
    assert!(!alive(pid));
    work.free_again();
}

#[test]
fn ctrl_c_after_the_first_answer_ends_up_and_its_agent() {
    let work = Work::with_an_agent_started_by_hand_that_is_gone();
    let mut up = work.up("channel up --seat wren");
    let mut line = String::new();
    let mut shown = BufReader::new(up.stderr.take().unwrap());
    while !line.contains("is back, resuming session s1") {
        assert_ne!(shown.read_line(&mut line).unwrap(), 0, "{line}");
    }
    let pid = work.started().pop().unwrap().0;
    interrupt(&up);
    let out = work.ended(up);
    shown.read_to_string(&mut line).unwrap();
    assert_eq!(out.status.code(), Some(130), "{line}");
    assert!(line.contains("stopped, and wren in main with it"), "{line}");
    assert!(!alive(pid));
    assert!(work.seat().get("hold").is_none(), "{}", work.seat());
}

#[test]
fn another_session_started_by_hand_while_up_waits_gets_no_seat() {
    let work = Work::with_an_agent_started_by_hand_that_is_gone();
    let up = slow_to_open(&work);
    let mut hand = started_by_hand(&work, "s2");

    std::fs::remove_file(work.path("wait-then")).unwrap();
    let pid = work.opened().unwrap();
    until("up's agent takes the seat", &work.home, || {
        (work.seat()["pid"] == pid).then_some(())
    });
    let mut later = work.by_hand("s3");
    until("one started later", &work.home, || {
        let heard = work.path(&format!("heard.{}", later.id()));
        heard.exists().then_some(())
    });
    assert_eq!(work.seat()["pid"], pid, "{}", work.seat());
    assert_eq!(work.seat()["session"], "s1", "{}", work.seat());

    for child in [&mut hand, &mut later] {
        child.kill().unwrap();
        child.wait().unwrap();
    }
    work.end(pid);
    work.ended(up);
}
