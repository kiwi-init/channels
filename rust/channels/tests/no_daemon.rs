//! Every case begins with a fresh home and no daemon, as after a reboot or on an install without
//! the app, and runs the real binary.

use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

struct Home {
    dir: tempfile::TempDir,
}

impl Home {
    fn new() -> Home {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("work")).unwrap();
        Home { dir }
    }

    fn kiwi(&self) -> PathBuf {
        self.dir.path().join(".channels")
    }

    fn work(&self) -> PathBuf {
        self.dir.path().join("work")
    }

    fn command(&self, line: &str) -> Command {
        let mut c = Command::new(env!("CARGO_BIN_EXE_channels"));
        for (k, _) in std::env::vars() {
            if ["CHANNELS_", "KIWI_", "CLAUDE", "CODEX_"]
                .iter()
                .any(|p| k.starts_with(p))
                && !k.starts_with("KIWI_TEST_")
            {
                c.env_remove(k);
            }
        }
        c.args(line.split_whitespace())
            .env("CHANNELS_HOME", self.kiwi())
            .env("HOME", self.dir.path())
            .env("USERPROFILE", self.dir.path())
            .env("KIWI_RELAY", "http://127.0.0.1:9")
            .current_dir(self.work())
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        c
    }

    fn run(&self, line: &str) -> Output {
        self.command(line).output().unwrap()
    }

    fn up(&self) -> bool {
        self.run("daemon --json").status.success()
    }

    fn log(&self) -> String {
        std::fs::read_to_string(self.kiwi().join("daemon.log")).unwrap_or_default()
    }

    fn hook(&self, event: &str) -> Output {
        use std::io::Write;
        let mut child = self
            .command(&format!("--harness claude hook {event}"))
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        let input = serde_json::json!({ "session_id": "s1", "cwd": self.work() });
        let mut stdin = child.stdin.take().unwrap();
        stdin.write_all(input.to_string().as_bytes()).unwrap();
        drop(stdin);
        child.wait_with_output().unwrap()
    }
}

impl Drop for Home {
    fn drop(&mut self) {
        let _ = self.run("daemon stop");
        let until = Instant::now() + Duration::from_secs(5);
        while self.kiwi().join("daemon.lock").exists() && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

fn said(o: &Output) -> String {
    format!(
        "exit {:?}\nstdout: {}\nstderr: {}",
        o.status.code(),
        String::from_utf8_lossy(&o.stdout),
        String::from_utf8_lossy(&o.stderr)
    )
}

fn seat(home: &Home) {
    std::fs::create_dir_all(home.kiwi()).unwrap();
    let work = std::fs::canonicalize(home.work()).unwrap();
    let mut bindings = serde_json::Map::new();
    for dir in [home.work(), work] {
        bindings.insert(
            dir.to_string_lossy().into_owned(),
            serde_json::json!({ "alias": "main", "as": "wren", "harness": "claude", "session": "s1", "at": 1 }),
        );
    }
    let cfg = serde_json::json!({
        "channels": { "main": { "code": "c", "roomId": "r", "relay": "http://127.0.0.1:9" } },
        "bindings": bindings,
    });
    write(&home.kiwi().join("config.json"), &cfg.to_string());
}

fn write(path: &Path, text: &str) {
    std::fs::write(path, text).unwrap();
}

#[test]
fn a_command_starts_the_daemon_it_needs() {
    let home = Home::new();
    let first = home.run("lock");
    assert!(first.status.success(), "{}", said(&first));
    assert!(home.up());
    let second = home.run("lock");
    assert_eq!(first.stdout, second.stdout, "starting it isn't announced");
    assert_eq!(String::from_utf8_lossy(&first.stderr), "");
}

#[test]
fn it_starts_on_the_home_the_command_found() {
    let home = Home::new();
    let old = home.dir.path().join(".kiwi");
    std::fs::create_dir_all(&old).unwrap();
    let run = |line: &str| {
        home.command(line)
            .env_remove("CHANNELS_HOME")
            .output()
            .unwrap()
    };
    let o = run("lock");
    assert!(o.status.success(), "{}", said(&o));
    assert!(old.join("daemon.lock").exists());
    assert!(!home.kiwi().exists(), "the app still looks in ~/.kiwi");
    assert!(run("daemon stop").status.success());
    let until = Instant::now() + Duration::from_secs(5);
    while old.join("daemon.lock").exists() && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn commands_at_once_start_one_daemon() {
    let home = Home::new();
    let all: Vec<_> = (0..12)
        .map(|_| home.command("lock").spawn().unwrap())
        .collect();
    for child in all {
        let o = child.wait_with_output().unwrap();
        assert!(o.status.success(), "{}\n{}", said(&o), home.log());
    }
    let log = home.log();
    assert_eq!(log.matches("listening on").count(), 1, "{log}");
    assert!(!log.contains("another kiwi daemon"), "{log}");
}

#[test]
fn commands_at_once_try_a_daemon_that_cant_start_once() {
    let home = Home::new();
    std::fs::create_dir_all(home.kiwi().join("kiwi.db")).unwrap();
    let turn = kiwi_ipc::try_exclusive(&home.kiwi().join("daemon.spawning"))
        .unwrap()
        .expect("nobody else starts a daemon here");
    let began = Instant::now();
    let all: Vec<_> = (0..8)
        .map(|_| home.command("lock").spawn().unwrap())
        .collect();
    std::thread::sleep(Duration::from_secs(1));
    drop(turn);
    for child in all {
        let o = child.wait_with_output().unwrap();
        assert_eq!(o.status.code(), Some(5), "{}", said(&o));
        let err = String::from_utf8_lossy(&o.stderr).into_owned();
        assert!(err.contains("daemon.log"), "{err}");
    }
    assert!(began.elapsed() < Duration::from_secs(10), "it fails soon");
    let log = home.log();
    assert_eq!(log.matches("kiwi daemon: ").count(), 1, "{log}");
    assert!(home.run("hooks status").status.success());
}

#[test]
fn stopping_showing_and_repairing_start_none() {
    let home = Home::new();
    let stop = home.run("daemon stop");
    assert!(stop.status.success(), "{}", said(&stop));
    assert_eq!(
        String::from_utf8_lossy(&stop.stdout).trim(),
        "the channels daemon isn't running"
    );
    let shown = home.run("daemon --json");
    assert_eq!(shown.status.code(), Some(5), "{}", said(&shown));
    for line in [
        "hooks",
        "hooks uninstall claude",
        "cleanup --quiet",
        "setup",
    ] {
        let o = home.run(line);
        assert!(o.status.success(), "{line}: {}", said(&o));
    }
    let doctor = home.run("doctor");
    assert!(!doctor.stdout.is_empty(), "{}", said(&doctor));
    assert_ne!(doctor.status.code(), Some(5), "{}", said(&doctor));
    assert!(!home.kiwi().join("daemon.log").exists(), "{}", home.log());
}

#[test]
fn a_listener_that_loses_its_daemon_does_not_start_another() {
    let home = Home::new();
    seat(&home);
    let mut listener = home.command("listen -c main --as wren").spawn().unwrap();
    let until = Instant::now() + Duration::from_secs(15);
    while !home.up() && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(home.up(), "{}", home.log());
    assert!(home.run("daemon stop").status.success());
    std::thread::sleep(Duration::from_secs(3));
    assert!(!home.up(), "{}", home.log());
    let _ = listener.kill();
    let _ = listener.wait();
}

#[test]
fn a_hook_starts_the_daemon_only_where_its_session_has_a_seat() {
    let home = Home::new();
    for event in ["session-start", "prompt", "stop", "listen"] {
        let o = home.hook(event);
        assert!(o.status.success(), "{event}: {}", said(&o));
        assert!(o.stdout.is_empty(), "{event}: {}", said(&o));
    }
    assert!(!home.up());
    seat(&home);
    let o = home.hook("session-start");
    assert!(o.status.success(), "{}", said(&o));
    assert!(home.up(), "{}", said(&o));
}
