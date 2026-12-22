use serde_json::{Map, Value, json};
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::{Child, Command, Output, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const ROOM: &str = "ROOM";

struct Relay {
    url: String,
    sent: Arc<Mutex<Vec<Value>>>,
    owner: kiwi_proto::Identity,
    key: String,
}

impl Relay {
    fn start(seat: &kiwi_proto::Identity) -> Relay {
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

    fn say(&self, body: &str) {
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

struct Home {
    dir: tempfile::TempDir,
}

impl Home {
    fn new() -> Home {
        let home = Home {
            dir: tempfile::tempdir().unwrap(),
        };
        std::fs::create_dir_all(home.work()).unwrap();
        std::fs::create_dir_all(home.kiwi()).unwrap();
        home
    }

    fn seated() -> (Home, Relay) {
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

    fn kiwi(&self) -> PathBuf {
        self.dir.path().join(".channels")
    }

    fn work(&self) -> PathBuf {
        self.dir.path().join("work")
    }

    fn command(&self, line: &str) -> Command {
        let mut c = Command::new(env!("CARGO_BIN_EXE_channels"));
        for (k, _) in std::env::vars() {
            if ["CHANNELS_", "KIWI_", "CLAUDE", "CODEX_", "AI_AGENT"]
                .iter()
                .any(|p| k.starts_with(p))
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

    fn run(&self, line: &str) {
        let o = self.command(line).output().unwrap();
        assert!(o.status.success(), "{line}: {}", said(&o));
    }

    fn hook(&self, event: &str, session: &Session) -> Child {
        let mut child = self
            .command(&format!("--harness claude hook {event}"))
            .env("CLAUDECODE", "1")
            .env("CLAUDE_PID", session.0.id().to_string())
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        let input = json!({ "session_id": "s1", "cwd": self.work() });
        let mut stdin = child.stdin.take().unwrap();
        stdin.write_all(input.to_string().as_bytes()).unwrap();
        child
    }

    fn armed(&self) -> bool {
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

    fn log(&self) -> String {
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

struct Session(Child);

impl Session {
    fn start() -> Session {
        let (program, args): (_, &[&str]) = if cfg!(windows) {
            ("ping", &["-n", "120", "127.0.0.1"])
        } else {
            ("sleep", &["120"])
        };
        let mut waits = Command::new(program);
        Session(waits.args(args).stdout(Stdio::null()).spawn().unwrap())
    }

    fn end(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.end();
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

fn listening(home: &Home, session: &Session) -> Child {
    let hook = home.hook("listen", session);
    let last = Instant::now() + Duration::from_secs(20);
    while !home.armed() {
        assert!(
            Instant::now() < last,
            "the hook never listened\n{}",
            home.log()
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    hook
}

fn ended(mut child: Child, home: &Home) -> Output {
    let last = Instant::now() + Duration::from_secs(20);
    while child.try_wait().unwrap().is_none() {
        if Instant::now() > last {
            let _ = child.kill();
            let o = child.wait_with_output().unwrap();
            panic!("the hook never ended: {}\n{}", said(&o), home.log());
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    child.wait_with_output().unwrap()
}

#[test]
fn a_message_sent_while_the_daemon_is_replaced_wakes_the_waiting_session() {
    let (home, relay) = Home::seated();
    let session = Session::start();
    home.run("daemon start");
    let mut hook = listening(&home, &session);

    home.run("daemon stop");
    relay.say("@wren the build is green");
    std::thread::sleep(Duration::from_millis(500));
    assert!(hook.try_wait().unwrap().is_none(), "it waits for a daemon");
    home.run("daemon start");

    let o = ended(hook, &home);
    assert_eq!(o.status.code(), Some(2), "{}\n{}", said(&o), home.log());
    let told = String::from_utf8_lossy(&o.stderr);
    assert!(told.contains("the build is green"), "{}", said(&o));
}

#[test]
fn a_hook_waiting_for_a_daemon_ends_with_its_session() {
    let (home, _relay) = Home::seated();
    let mut session = Session::start();
    home.run("daemon start");
    let mut hook = listening(&home, &session);

    home.run("daemon stop");
    std::thread::sleep(Duration::from_millis(500));
    assert!(hook.try_wait().unwrap().is_none(), "it waits for a daemon");
    session.end();

    let o = ended(hook, &home);
    assert_eq!(o.status.code(), Some(0), "{}", said(&o));
    assert!(o.stdout.is_empty(), "{}", said(&o));
}

#[cfg(unix)]
#[test]
fn the_other_hooks_dont_wait_for_a_lost_daemon() {
    use std::os::unix::net::UnixListener;
    for event in ["session-start", "prompt", "stop", "permission"] {
        let home = Home::new();
        let session = Session::start();
        let l = UnixListener::bind(kiwi_ipc::socket_path(&home.kiwi())).unwrap();
        let hook = home.hook(event, &session);
        let (s, _) = l.accept().unwrap();
        let mut asked = String::new();
        BufReader::new(&s).read_line(&mut asked).unwrap();
        drop(s);
        let lost = Instant::now();
        let o = ended(hook, &home);
        assert!(
            lost.elapsed() < Duration::from_millis(900),
            "{event}: {}",
            said(&o)
        );
        assert_eq!(o.status.code(), Some(0), "{event}: {}", said(&o));
        l.set_nonblocking(true).unwrap();
        assert!(l.accept().is_err(), "{event} asked again");
        std::fs::remove_file(kiwi_ipc::socket_path(&home.kiwi())).unwrap();
    }
}
