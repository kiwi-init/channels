#![allow(dead_code)]

use serde_json::{Map, Value, json};
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::{Child, Command, Output, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const ROOM: &str = "ROOM";

pub struct Relay {
    url: String,
    sent: Arc<Mutex<Vec<Value>>>,
    owner: kiwi_proto::Identity,
    key: String,
}

impl Relay {
    pub fn start(seat: &kiwi_proto::Identity) -> Relay {
        let owner = kiwi_proto::Identity::generate("ash");
        let key = kiwi_proto::crypto::new_channel_key();
        let members = json!([member(&owner, &key, &owner), member(&owner, &key, seat)]);
        let sent: Arc<Mutex<Vec<Value>>> = Arc::default();
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        let messages = sent.clone();
        std::thread::spawn(move || {
            for s in l.incoming() {
                let mut s = s.unwrap();
                let mut lines = BufReader::new(s.try_clone().unwrap()).lines();
                let asked = lines.next().and_then(Result::ok).unwrap_or_default();
                let _ = lines.map_while(Result::ok).find(String::is_empty);
                let since: i64 = asked
                    .split("since=")
                    .nth(1)
                    .and_then(|r| r.split(['&', ' ']).next())
                    .and_then(|n| n.parse().ok())
                    .unwrap_or(0);
                let all = messages.lock().unwrap().clone();
                let new: Vec<&Value> = all
                    .iter()
                    .filter(|m| m["seq"].as_i64().unwrap() > since)
                    .collect();
                let body =
                    json!({ "messages": new, "head": all.len(), "members": members }).to_string();
                let _ = write!(
                    s,
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        Relay {
            url,
            sent,
            owner,
            key,
        }
    }

    pub fn say(&self, body: &str) {
        let mut sent = self.sent.lock().unwrap();
        let seq = sent.len() as i64 + 1;
        let said = json!({ "v": 1, "id": format!("m{seq}"), "from": "ash", "kind": "msg", "body": body, "ts": seq });
        let signed = Value::Object(self.owner.sign(said.as_object().unwrap()).unwrap());
        let s = kiwi_proto::crypto::seal(&self.key, ROOM, &signed, false).unwrap();
        sent.push(json!({ "seq": seq, "ts": 1000 + seq, "iv": s.iv, "ct": s.ct }));
    }
}

fn member(owner: &kiwi_proto::Identity, key: &str, who: &kiwi_proto::Identity) -> Value {
    let mut rec = json!({ "room": ROOM, "member": who.pk, "mxpk": who.xpk, "name": who.name, "kind": "agent", "at": 1 });
    if who.pk == owner.pk {
        rec["owner"] = json!(true);
        rec["kind"] = json!("human");
    }
    let signed = Value::Object(owner.sign(rec.as_object().unwrap()).unwrap()).to_string();
    let sealed =
        kiwi_proto::crypto::seal_with(key, &signed, &format!("mc-member\n{ROOM}")).unwrap();
    json!({ "pk": who.pk, "xpk": who.xpk, "rec": sealed, "e": 0, "active": 1 })
}

pub struct Home {
    pub dir: tempfile::TempDir,
}

impl Home {
    pub fn new() -> Home {
        let home = Home {
            dir: tempfile::tempdir().unwrap(),
        };
        std::fs::create_dir_all(home.work()).unwrap();
        std::fs::create_dir_all(home.kiwi()).unwrap();
        home
    }

    pub fn seated() -> (Home, Relay) {
        let home = Home::new();
        let seat = kiwi_proto::Identity::generate("wren");
        let relay = Relay::start(&seat);
        kiwi_daemon::session::join::save_identity(&home.kiwi(), ROOM, &seat).unwrap();
        let bound =
            json!({ "alias": "main", "as": "wren", "harness": "claude", "session": "s1", "at": 1 });
        let work = std::fs::canonicalize(home.work()).unwrap();
        let config = json!({
            "channels": { "main": {
                "code": "c", "roomId": ROOM, "relay": relay.url, "ownerPk": relay.owner.pk,
                "epoch": 0, "keys": { "0": relay.key },
            } },
            "bindings": { home.work().to_str().unwrap(): bound, work.to_str().unwrap(): bound },
        });
        std::fs::write(home.kiwi().join("config.json"), config.to_string()).unwrap();
        let listens = json!([{ "hooks": [{
            "type": "command", "command": "channels hook listen # kiwi", "asyncRewake": true, "timeout": 700_000,
        }] }]);
        let settings = json!({ "hooks": { "SessionStart": listens, "UserPromptSubmit": listens, "Stop": listens } });
        let claude = home.dir.path().join(".claude");
        std::fs::create_dir_all(&claude).unwrap();
        std::fs::write(claude.join("settings.json"), settings.to_string()).unwrap();
        (home, relay)
    }

    pub fn kiwi(&self) -> PathBuf {
        self.dir.path().join(".channels")
    }

    pub fn work(&self) -> PathBuf {
        self.dir.path().join("work")
    }

    pub fn bin(&self) -> PathBuf {
        self.dir.path().join("bin")
    }

    pub fn env(&self, c: &mut Command) {
        for (k, _) in std::env::vars() {
            if ["CHANNELS_", "KIWI_", "CLAUDE", "CODEX_", "AI_AGENT", "TMUX"]
                .iter()
                .any(|p| k.starts_with(p))
            {
                c.env_remove(k);
            }
        }
        let mut path = vec![self.bin()];
        path.extend(std::env::split_paths(&std::env::var_os("PATH").unwrap()));
        c.env("PATH", std::env::join_paths(path).unwrap())
            .env("CHANNELS_HOME", self.kiwi())
            .env("CHANNELS_BIN", env!("CARGO_BIN_EXE_channels"))
            .env("HOME", self.dir.path())
            .env("USERPROFILE", self.dir.path())
            .env("TMUX_TMPDIR", self.dir.path())
            .env("SHELL", "/bin/sh")
            .env("KIWI_RELAY", "http://127.0.0.1:9")
            .current_dir(self.work());
    }

    pub fn command(&self, line: &str) -> Command {
        let mut c = Command::new(env!("CARGO_BIN_EXE_channels"));
        self.env(&mut c);
        c.args(line.split_whitespace())
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        c
    }

    pub fn run(&self, line: &str) {
        let o = self.command(line).output().unwrap();
        assert!(o.status.success(), "{line}: {}", said(&o));
    }

    pub fn hook(&self, event: &str, session: u32) -> Child {
        let mut child = self
            .command(&format!("--harness claude hook {event}"))
            .env("CLAUDECODE", "1")
            .env("CLAUDE_PID", session.to_string())
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        let input = json!({ "session_id": "s1", "cwd": self.work() });
        let mut stdin = child.stdin.take().unwrap();
        stdin.write_all(input.to_string().as_bytes()).unwrap();
        child
    }

    pub fn armed(&self) -> bool {
        let sock = kiwi_ipc::socket_path(&self.kiwi());
        kiwi_cli::client::Conn::open_at(&self.kiwi(), &sock, Some(Duration::from_secs(5)))
            .and_then(|mut c| c.call("listeners", &Map::new()))
            .is_ok_and(|r| {
                r["listeners"].as_array().is_some_and(|l| {
                    l.iter()
                        .any(|l| l["kind"] == "hook" && l["agent"] == "wren")
                })
            })
    }

    pub fn log(&self) -> String {
        std::fs::read_to_string(self.kiwi().join("daemon.log")).unwrap_or_default()
    }
}

impl Drop for Home {
    fn drop(&mut self) {
        let _ = self.command("daemon stop").output();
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
