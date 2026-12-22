use kiwi_proto::Identity;
use kiwi_proto::crypto::{new_channel_key, seal, seal_with};
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const ROOM: &str = "0123456789abcdef0123456789abcdef";

struct Seat {
    dir: tempfile::TempDir,
}

fn sealed(key: &str, who: &Identity, seq: usize, fields: Value) -> Value {
    let mut m = json!({ "v": 1, "id": format!("m{seq}"), "from": who.name, "ts": 1 });
    for (k, v) in fields.as_object().unwrap() {
        m[k] = v.clone();
    }
    let signed = who.sign(m.as_object().unwrap()).unwrap();
    let s = seal(key, ROOM, &Value::Object(signed), false).unwrap();
    json!({ "seq": seq, "ts": 1000 + seq, "iv": s.iv, "ct": s.ct })
}

fn member(key: &str, owner: &Identity, who: &Identity) -> Value {
    let mut rec = json!({ "room": ROOM, "member": who.pk, "mxpk": who.xpk, "name": who.name, "kind": "agent", "at": 1 });
    if who.pk == owner.pk {
        rec["owner"] = json!(true);
        rec["kind"] = json!("human");
    }
    let signed = Value::Object(owner.sign(rec.as_object().unwrap()).unwrap()).to_string();
    let ad = kiwi_core::member_record::record_ad(ROOM);
    let rec = seal_with(key, &signed, &ad).unwrap();
    json!({ "pk": who.pk, "xpk": who.xpk, "rec": rec, "e": 0, "active": 1 })
}

fn request(s: &mut TcpStream) -> Option<(String, String)> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        let n = s.read(&mut chunk).ok().filter(|n| *n > 0)?;
        buf.extend_from_slice(&chunk[..n]);
        let text = String::from_utf8_lossy(&buf).into_owned();
        let Some((head, body)) = text.split_once("\r\n\r\n") else {
            continue;
        };
        let len: usize = head
            .lines()
            .find_map(|l| {
                l.to_ascii_lowercase()
                    .strip_prefix("content-length:")?
                    .trim()
                    .parse()
                    .ok()
            })
            .unwrap_or(0);
        if body.len() >= len {
            return Some((head.to_owned(), body.to_owned()));
        }
    }
}

fn relay(first: Vec<Value>, members: Value) -> String {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    let log = Arc::new(Mutex::new(first));
    std::thread::spawn(move || {
        for s in l.incoming().flatten() {
            let (log, members) = (log.clone(), members.clone());
            std::thread::spawn(move || serve(s, &log, &members));
        }
    });
    url
}

fn serve(mut s: TcpStream, log: &Mutex<Vec<Value>>, members: &Value) {
    let Some((head, body)) = request(&mut s) else {
        return;
    };
    let mut log = log.lock().unwrap();
    let (status, answer) = if head.contains("Upgrade") || head.contains("upgrade") {
        ("404 Not Found", json!({ "error": "no sockets here" }))
    } else if head.starts_with(&format!("GET /v1/rooms/{ROOM}/info")) {
        ("200 OK", json!({ "blobs": true, "files": true }))
    } else if head.starts_with(&format!("POST /v1/rooms/{ROOM}/messages")) {
        let sent: Value = serde_json::from_str(&body).unwrap();
        let seq = log.len() + 1;
        log.push(json!({ "seq": seq, "ts": 2000 + seq, "e": sent["e"], "iv": sent["iv"], "ct": sent["ct"] }));
        ("200 OK", json!({ "seq": seq, "ts": 2000 + seq }))
    } else {
        let since: u64 = head
            .split_once("since=")
            .and_then(|(_, r)| r.split(['&', ' ']).next())
            .and_then(|n| n.parse().ok())
            .unwrap_or(0);
        let newer: Vec<&Value> = log
            .iter()
            .filter(|e| e["seq"].as_u64().unwrap() > since)
            .collect();
        (
            "200 OK",
            json!({ "messages": newer, "head": log.len(), "members": members }),
        )
    };
    let text = answer.to_string();
    let _ = write!(
        s,
        "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{text}",
        text.len()
    );
}

impl Seat {
    fn new(history: impl Fn(usize) -> Value, count: usize) -> Seat {
        let dir = tempfile::tempdir().unwrap();
        let key = new_channel_key();
        let owner = Identity::generate("ash").with_exchange_key();
        let wren = Identity::generate("wren").with_exchange_key();
        let log = (1..=count)
            .map(|seq| sealed(&key, &owner, seq, history(seq)))
            .collect();
        let members = json!([member(&key, &owner, &owner), member(&key, &owner, &wren)]);
        let url = relay(log, members);
        let seat = Seat { dir };
        std::fs::create_dir_all(seat.work()).unwrap();
        let ids = seat.home().join("identities").join(ROOM);
        std::fs::create_dir_all(&ids).unwrap();
        std::fs::write(ids.join("wren.json"), serde_json::to_string(&wren).unwrap()).unwrap();
        let mut bindings = serde_json::Map::new();
        for dir in [seat.work(), std::fs::canonicalize(seat.work()).unwrap()] {
            bindings.insert(
                dir.to_string_lossy().into_owned(),
                json!({ "alias": "main", "as": "wren", "at": 1 }),
            );
        }
        let config = json!({
            "channels": { "main": { "code": "c", "roomId": ROOM, "relay": url, "ownerPk": owner.pk, "epoch": 0, "keys": { "0": key }, "as": "wren" } },
            "bindings": bindings,
        });
        std::fs::write(seat.home().join("config.json"), config.to_string()).unwrap();
        seat
    }

    fn home(&self) -> PathBuf {
        self.dir.path().join(".channels")
    }

    fn work(&self) -> PathBuf {
        self.dir.path().join("work")
    }

    fn file(&self, name: &str, text: &str) {
        std::fs::write(self.work().join(name), text).unwrap();
    }

    fn output(&self, args: &[&str]) -> Output {
        let mut c = Command::new(env!("CARGO_BIN_EXE_channels"));
        for (k, _) in std::env::vars() {
            if ["CHANNELS_", "KIWI_", "CLAUDE", "CODEX_"]
                .iter()
                .any(|p| k.starts_with(p))
            {
                c.env_remove(k);
            }
        }
        c.args(args)
            .env("CHANNELS_HOME", self.home())
            .env("HOME", self.dir.path())
            .env("USERPROFILE", self.dir.path())
            .current_dir(self.work())
            .stdin(Stdio::null())
            .output()
            .unwrap()
    }

    fn ok(&self, args: &[&str]) -> String {
        let o = self.output(args);
        assert!(o.status.success(), "{args:?}: {}", said(&o));
        String::from_utf8(o.stdout).unwrap().trim_end().to_owned()
    }

    fn refused(&self, args: &[&str]) -> String {
        let o = self.output(args);
        assert!(!o.status.success(), "{args:?}: {}", said(&o));
        String::from_utf8(o.stderr).unwrap()
    }

    fn messages(&self, args: &[&str]) -> Vec<Value> {
        self.ok(&[args, &["--json"]].concat())
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }

    fn last(&self) -> Value {
        self.messages(&["msg", "-n", "1"]).pop().unwrap()
    }
}

impl Drop for Seat {
    fn drop(&mut self) {
        let _ = self.output(&["daemon", "stop"]);
        let until = Instant::now() + Duration::from_secs(5);
        while self.home().join("daemon.lock").exists() && Instant::now() < until {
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

fn plain(seq: usize) -> Value {
    json!({ "kind": "msg", "body": format!("message {seq}") })
}

fn seqs(messages: &[Value]) -> Vec<u64> {
    messages
        .iter()
        .map(|m| m["seq"].as_u64().unwrap())
        .collect()
}

#[test]
fn msg_prints_as_many_messages_as_asked() {
    let seat = Seat::new(plain, 40);
    assert_eq!(
        seqs(&seat.messages(&["msg", "-n", "5"])),
        [36, 37, 38, 39, 40]
    );
    assert_eq!(seat.messages(&["log", "-n", "35"]).len(), 35);
    assert_eq!(seat.messages(&["msg", "-n", "200"]).len(), 40);
    assert_eq!(seat.messages(&["msg"]).len(), 30);
    assert_eq!(seat.ok(&["msg", "-n", "2"]).lines().count(), 2);
}

#[test]
fn msg_leaves_quiet_events_out_unless_all() {
    let seat = Seat::new(
        |seq| match seq % 2 {
            0 => {
                json!({ "kind": "event", "body": "", "ev": { "op": "fact.set", "key": format!("k{seq}"), "value": "v" } })
            }
            _ => plain(seq),
        },
        10,
    );
    assert_eq!(seqs(&seat.messages(&["msg", "-n", "3"])), [5, 7, 9]);
    assert_eq!(
        seqs(&seat.messages(&["msg", "--all", "-n", "3"])),
        [8, 9, 10]
    );
}

#[test]
fn agent_log_prints_as_many_lines_as_asked() {
    let seat = Seat::new(plain, 1);
    let logs = seat.home().join("agents").join("logs");
    std::fs::create_dir_all(&logs).unwrap();
    let lines: Vec<String> = (1..=80).map(|n| format!("line {n}")).collect();
    std::fs::write(logs.join("fox.log"), lines.join("\n")).unwrap();
    assert_eq!(
        seat.ok(&["agent", "log", "fox", "-n", "20"]),
        lines[60..].join("\n")
    );
    assert_eq!(seat.ok(&["agent", "log", "fox"]), lines[30..].join("\n"));
}

#[test]
fn reply_ask_and_query_take_their_text_from_a_file() {
    let seat = Seat::new(plain, 3);
    seat.file("answer.md", "the long\nanswer\n");
    seat.file("q.sql", "select count(*) as n from messages\n");
    let ask = ["send", "--human", "--holds", "#1"];

    assert_eq!(seat.ok(&["msg", "query", "--file", "q.sql"]), r#"{"n":3}"#);
    seat.ok(&["reply", "2", "--file", "answer.md"]);
    let sent = seat.last();
    assert_eq!(
        (&sent["body"], &sent["re"]),
        (&json!("the long\nanswer"), &json!([2]))
    );
    seat.ok(&[&ask[..], &["--file", "answer.md"]].concat());
    let asked = seat.last();
    assert_eq!(
        (&asked["seq"], &asked["body"]),
        (&json!(5), &json!("the long\nanswer"))
    );

    let commands: [&[&str]; 3] = [&["reply", "2"], &ask, &["msg", "query"]];
    for c in commands {
        let missing = seat.refused(&[c, &["--file", "gone.md"]].concat());
        assert!(missing.contains("can't read gone.md"), "{c:?}: {missing}");
        let both = seat.refused(&[c, &["words", "--file", "answer.md"]].concat());
        assert!(both.contains("not both"), "{c:?}: {both}");
    }
    assert_eq!(seat.last()["seq"], 5);
}

#[test]
fn every_help_command_in_the_join_text_resolves() {
    let seat = Seat::new(plain, 1);
    let text = kiwi_core::agent_brief::brief_text(&kiwi_core::agent_brief::Brief {
        alias: "main".into(),
        agent: "wren".into(),
        mc: "kiwi".into(),
        ..Default::default()
    });
    let named: Vec<&str> = text
        .split('`')
        .filter(|c| *c == "kiwi help" || c.starts_with("kiwi help "))
        .collect();
    assert!(named.contains(&"kiwi help ask-human"), "{text}");
    for command in named {
        let args: Vec<&str> = command.split(' ').skip(1).collect();
        seat.ok(&args);
    }
    let shown = seat.ok(&["help", "ask-human"]);
    assert!(shown.contains("--needs-person"), "{shown}");
}
