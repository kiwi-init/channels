#![cfg(unix)]

mod room;

use room::{Home, said};
use serde_json::{Value, json};
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::{Child, Command, Output, Stdio};
use std::time::{Duration, Instant};

const WAIT: Duration = Duration::from_secs(40);

const CLAUDE: &str = r#"#!/bin/sh
mode=$(cat "$HOME/mode")
[ "$mode" = dies ] && exit 3
id=fresh-$$
[ "$1" = --resume ] && id=$2
for prompt; do :; done
echo "$$ $id $KIWI_AS" >> "$HOME/started"
mkdir -p "$HOME/.claude/sessions" "$HOME/.claude/projects/work"
state="$HOME/.claude/sessions/$$.json"
trap 'rm -f "$state"; exit 0' TERM INT HUP
export CLAUDECODE=1 CLAUDE_PID=$$ CLAUDE_CODE_SESSION_ID=$id
printf '{"session_id":"%s","cwd":"%s","source":"startup"}' "$id" "$PWD" |
  "$CHANNELS_BIN" --harness claude hook session-start > "$HOME/hook.$$" 2>&1
printf '{"sessionId":"%s","status":"busy"}' "$id" > "$state"
log="$HOME/.claude/projects/work/$id.jsonl"
printf '{"type":"user","message":{"content":"%s"}}\n' "$prompt" >> "$log"
"$CHANNELS_BIN" listen --now > "$HOME/heard.$$" 2>&1
case $mode in
  fails) printf '{"type":"assistant","isApiErrorMessage":true,"message":{"content":"no credit left"}}\n' >> "$log" ;;
  *) printf '{"type":"assistant","message":{"model":"m","content":"on it"}}\n' >> "$log" ;;
esac
printf '{"sessionId":"%s","status":"idle","statusUpdatedAt":1}' "$id" > "$state"
while :; do sleep 0.2; done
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
        let (home, relay) = Home::seated();
        let bin = home.bin();
        std::fs::create_dir_all(&bin).unwrap();
        let claude = bin.join("claude");
        std::fs::write(&claude, CLAUDE).unwrap();
        std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).unwrap();
        let work = Work { home, relay };
        work.mode("answers");
        work.home.run("daemon start");
        let mut first = work.by_hand("s1");
        let pid = first.id();
        until("the first session", &work.home, || {
            (work.seat()["pid"] == json!(pid)).then_some(())
        });
        until("its first answer", &work.home, || {
            work.transcript("s1").contains("on it").then_some(())
        });
        first.kill().unwrap();
        first.wait().unwrap();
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

    fn up(&self, line: &str) -> Child {
        self.home.command(line).spawn().unwrap()
    }

    fn ended(&self, mut child: Child) -> Output {
        until("its end", &self.home, || child.try_wait().unwrap());
        child.wait_with_output().unwrap()
    }

    fn the_agent_is_back_and_heard(&self, words: &str) -> u32 {
        let (pid, session) = until("a started agent", &self.home, || self.started().pop());
        assert_eq!(session, "s1", "it resumes the session it had");
        until("the seat's new session", &self.home, || {
            (self.seat()["pid"] == json!(pid)).then_some(())
        });
        let heard = until("the message", &self.home, || {
            let text = std::fs::read_to_string(self.path(&format!("heard.{pid}"))).ok()?;
            text.contains(words).then_some(text)
        });
        assert!(alive(pid), "{heard}");
        assert!(self.seat().get("hold").is_none(), "{}", self.seat());
        pid
    }

    fn free_again(&self) {
        let seat = self.seat();
        assert!(seat.get("hold").is_none(), "{seat}");
        assert!(seat.get("upKey").is_none(), "{seat}");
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
    if Command::new("tmux").arg("-V").output().is_err() {
        eprintln!("no tmux here: skipped");
        return;
    }
    let work = Work::with_an_agent_started_by_hand_that_is_gone();
    work.relay.say("@wren the build is green");

    let out = work.ended(work.up("channel up --since 7d"));
    assert!(out.status.success(), "{}", said(&out));
    assert!(
        said(&out).contains("it resumed its session and answered"),
        "{}",
        said(&out)
    );
    let pid = work.the_agent_is_back_and_heard("the build is green");
    let shown = work
        .tmux(&["list-windows", "-a", "-F", "#{window_name}"])
        .unwrap();
    assert_eq!(String::from_utf8_lossy(&shown.stdout).trim(), "wren");
    assert!(alive(pid));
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
    let rows = work
        .home
        .command(&format!("channel up --reports {id} --json"))
        .output()
        .unwrap();
    let rows: Value = serde_json::from_slice(&rows.stdout).unwrap();
    assert_eq!(rows["reports"][0]["result"], "failed", "{rows}");
}

#[test]
fn who_starts_the_agent_by_hand_while_up_waits_never_makes_two() {
    let work = Work::with_an_agent_started_by_hand_that_is_gone();
    work.mode("dies");
    std::fs::write(work.path("wait-then"), "").unwrap();
    let slow = CLAUDE.replace(
        "[ \"$mode\" = dies ] && exit 3\n",
        "if [ \"$KIWI_UP\" = 1 ]; then touch \"$HOME/opened\"; while [ -e \"$HOME/wait-then\" ]; do sleep 0.05; done; fi\n",
    );
    std::fs::write(work.home.bin().join("claude"), slow).unwrap();
    work.mode("answers");

    let seat = work.up("channel up --seat wren");
    until("up's agent", &work.home, || {
        work.path("opened").exists().then_some(())
    });
    assert!(work.seat()["hold"]["up"] == json!(true), "{}", work.seat());

    let mut hand = work.by_hand("s1");
    let by_hand = hand.id();
    until("the agent started by hand", &work.home, || {
        work.path(&format!("heard.{by_hand}"))
            .exists()
            .then_some(())
    });
    until("its first answer", &work.home, || {
        let started = work.started();
        started.iter().any(|(pid, _)| *pid == by_hand).then_some(())
    });
    std::thread::sleep(Duration::from_secs(1));
    assert_ne!(work.seat()["pid"], json!(by_hand), "{}", work.seat());
    assert!(work.seat()["hold"]["up"] == json!(true), "{}", work.seat());

    let second = work.ended(work.up("channel up --seat wren"));
    assert!(
        said(&second).contains("another kiwi up is starting it"),
        "{}",
        said(&second)
    );

    std::fs::remove_file(work.path("wait-then")).unwrap();
    let pid = until("up's agent takes the seat", &work.home, || {
        let pid = work.seat()["pid"].as_u64()? as u32;
        work.started().iter().any(|(p, _)| *p == pid).then_some(pid)
    });
    assert_ne!(pid, by_hand);
    let mut later = work.by_hand("s1");
    let later_pid = later.id();
    until("a later one started by hand", &work.home, || {
        work.path(&format!("heard.{later_pid}"))
            .exists()
            .then_some(())
    });
    std::thread::sleep(Duration::from_secs(1));
    assert_eq!(work.seat()["pid"], json!(pid), "{}", work.seat());

    for child in [&mut hand, &mut later] {
        child.kill().unwrap();
        child.wait().unwrap();
    }
    work.end(pid);
    work.ended(seat);
}
