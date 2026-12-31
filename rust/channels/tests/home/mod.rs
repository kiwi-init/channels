#![allow(dead_code)]

use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

pub struct Home {
    pub dir: tempfile::TempDir,
}

impl Home {
    pub fn new() -> Home {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("work")).unwrap();
        Home { dir }
    }

    pub fn kiwi(&self) -> PathBuf {
        self.dir.path().join(".channels")
    }

    pub fn work(&self) -> PathBuf {
        self.dir.path().join("work")
    }

    pub fn command(&self, line: &str) -> Command {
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

    pub fn run(&self, line: &str) -> Output {
        self.command(line).output().unwrap()
    }

    pub fn up(&self) -> bool {
        self.run("daemon --json").status.success()
    }

    pub fn up_after_hooks(&self, event: &str) -> bool {
        let until = Instant::now() + Duration::from_secs(30);
        while !self.up() {
            if Instant::now() > until {
                return false;
            }
            self.hook(event);
        }
        true
    }

    pub fn log(&self) -> String {
        std::fs::read_to_string(self.kiwi().join("daemon.log")).unwrap_or_default()
    }

    pub fn hook(&self, event: &str) -> Output {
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

pub fn said(o: &Output) -> String {
    format!(
        "exit {:?}\nstdout: {}\nstderr: {}",
        o.status.code(),
        String::from_utf8_lossy(&o.stdout),
        String::from_utf8_lossy(&o.stderr)
    )
}

pub fn seat(home: &Home) {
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

pub fn write(path: &Path, text: &str) {
    std::fs::write(path, text).unwrap();
}
