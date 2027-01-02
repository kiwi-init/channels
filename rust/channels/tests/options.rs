use kiwi_proto::Identity;
use kiwi_proto::crypto::{new_channel_key, seal, seal_with};
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const ROOM: &str = "0123456789abcdef0123456789abcdef";

struct Seat {
    dir: tempfile::TempDir,
    lose: Arc<AtomicUsize>,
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

fn relay(
    first: Vec<Value>,
    meanwhile: Vec<Value>,
    members: Value,
    lose: Arc<AtomicUsize>,
) -> String {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    let log = Arc::new(Mutex::new((first, meanwhile)));
    std::thread::spawn(move || {
        for s in l.incoming().flatten() {
            let (log, members, lose) = (log.clone(), members.clone(), lose.clone());
            std::thread::spawn(move || serve(s, &log, &members, &lose));
        }
    });
    url
}

fn serve(
    mut s: TcpStream,
    log: &Mutex<(Vec<Value>, Vec<Value>)>,
    members: &Value,
    lose: &AtomicUsize,
) {
    let Some((head, body)) = request(&mut s) else {
        return;
    };
    let mut both = log.lock().unwrap();
    let (log, meanwhile) = &mut *both;
    let last = |log: &[Value]| {
        log.last()
            .map_or(0, |m| m["seq"].as_u64().unwrap() as usize)
    };
    let after = head
        .split_once("/messages/after/")
        .and_then(|(_, r)| r.split([' ', '?']).next()?.parse::<usize>().ok());
    if after.is_some() {
        for mut said in meanwhile.drain(..) {
            said["seq"] = json!(last(log) + 1);
            said["ts"] = json!(2001 + last(log));
            log.push(said);
        }
    }
    let cid = serde_json::from_str::<Value>(&body).map_or(Value::Null, |b| b["cid"].clone());
    let prior = log.iter().find(|m| !cid.is_null() && m["cid"] == cid);
    let (status, answer) = if head.contains("Upgrade") || head.contains("upgrade") {
        ("404 Not Found", json!({ "error": "no sockets here" }))
    } else if head.starts_with(&format!("GET /v1/rooms/{ROOM}/info")) {
        ("200 OK", json!({ "blobs": true, "files": true }))
    } else if let Some(prior) = prior {
        ("200 OK", json!({ "seq": prior["seq"], "ts": prior["ts"] }))
    } else if after.is_some_and(|head| head != last(log)) {
        (
            "412 Precondition Failed",
            json!({ "error": "the channel moved on" }),
        )
    } else if head.starts_with(&format!("POST /v1/rooms/{ROOM}/messages")) {
        let sent: Value = serde_json::from_str(&body).unwrap();
        let seq = last(log) + 1;
        log.push(json!({ "seq": seq, "ts": 2000 + seq, "e": sent["e"], "iv": sent["iv"], "ct": sent["ct"], "cid": cid }));
        ("200 OK", json!({ "seq": seq, "ts": 2000 + seq }))
    } else {
        let asked = |name: &str| -> Option<usize> {
            let (_, rest) = head.split_once(name)?;
            rest.split(['&', ' ']).next()?.parse().ok()
        };
        let since = asked("since=").unwrap_or(0) as u64;
        let newer: Vec<&Value> = log
            .iter()
            .filter(|e| e["seq"].as_u64().unwrap() > since)
            .take(asked("limit=").unwrap_or(usize::MAX))
            .collect();
        (
            "200 OK",
            json!({ "messages": newer, "head": last(log), "members": members }),
        )
    };
    if after.is_some() && lose.load(Relaxed) > 0 {
        lose.fetch_sub(1, Relaxed);
        return;
    }
    let text = answer.to_string();
    let _ = write!(
        s,
        "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{text}",
        text.len()
    );
}

impl Seat {
    fn new(history: impl Fn(usize) -> Value, count: usize) -> Seat {
        Seat::where_others_write(history, count, &[])
    }

    fn where_others_write(
        history: impl Fn(usize) -> Value,
        count: usize,
        meanwhile: &[Value],
    ) -> Seat {
        Seat::numbered(1..=count, history, meanwhile)
    }

    fn numbered(
        seqs: impl Iterator<Item = usize>,
        history: impl Fn(usize) -> Value,
        meanwhile: &[Value],
    ) -> Seat {
        let dir = tempfile::tempdir().unwrap();
        let key = new_channel_key();
        let owner = Identity::generate("ash").with_exchange_key();
        let wren = Identity::generate("wren").with_exchange_key();
        let log = seqs
            .map(|seq| sealed(&key, &owner, seq, history(seq)))
            .collect();
        let members = json!([member(&key, &owner, &owner), member(&key, &owner, &wren)]);
        let meanwhile = meanwhile.iter().zip(900..);
        let meanwhile = meanwhile.map(|(said, id)| sealed(&key, &owner, id, said.clone()));
        let lose = Arc::new(AtomicUsize::new(0));
        let url = relay(log, meanwhile.collect(), members, lose.clone());
        let seat = Seat { dir, lose };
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

    fn command(&self, args: &[&str]) -> Command {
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
            .stdin(Stdio::null());
        c
    }

    fn output(&self, args: &[&str]) -> Output {
        self.command(args).output().unwrap()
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

const NEW: &str = "new words (edited)";

fn saved_state_far_ahead() -> Seat {
    let edit = |line: usize| json!({ "kind": "event", "body": "", "ev": { "op": "msg.edit", "seq": line, "body": "new words" } });
    let old = (1..=400).map(|n| 20 + n * 16);
    let spread = (1..=20).chain(old).chain(6_421..=6_920);
    let seat = Seat::numbered(
        spread,
        |seq| match seq {
            12 => edit(11),
            340 => edit(3),
            6_600 => edit(5),
            6_700 => {
                json!({ "kind": "event", "body": "", "ev": { "op": "msg.delete", "seq": 7 } })
            }
            _ => plain(seq),
        },
        &[],
    );
    seat.ok(&["msg", "-n", "1"]);
    seat.ok(&["daemon", "stop"]);
    seat
}

#[test]
fn an_old_edited_message_shows_its_new_words() {
    let seat = saved_state_far_ahead();
    for line in ["3", "11"] {
        let shown = seat.ok(&["msg", "show", line]);
        let first = shown.lines().next().unwrap();
        assert!(first.contains(NEW), "{shown}");
    }
    let listed = seat.ok(&["msg", "-n", "920"]);
    for (seq, words) in [(2, "message 2"), (3, NEW), (11, NEW), (13, "message 13")] {
        let line = listed
            .lines()
            .find(|l| l.starts_with(&format!("#{seq} ")))
            .unwrap();
        assert!(line.ends_with(words), "{line}");
    }
}

#[test]
fn only_a_line_shown_as_first_written_is_said_to_be() {
    let seat = saved_state_far_ahead();
    let db = rusqlite::Connection::open(seat.home().join("kiwi.db")).unwrap();
    let forget = "UPDATE log_base SET base = json_remove(base, '$.olderEdits') \
                  WHERE json_type(base, '$.olderEdits') = 'array'";
    assert_eq!(db.execute(forget, []).unwrap(), 1);
    drop(db);
    let both = |args: &[&str]| {
        let o = seat.output(args);
        assert!(o.status.success(), "{}", said(&o));
        [o.stdout, o.stderr].map(|out| String::from_utf8(out).unwrap())
    };
    let mut wrong = Vec::new();
    for (seq, words, note) in [
        ("3", "message 3", "channels: #3 is shown as first written"),
        ("5", NEW, ""),
        ("7", "[deleted]", ""),
    ] {
        let [shown, notes] = both(&["msg", "show", seq]);
        assert!(shown.contains(words), "{shown}");
        if !notes.starts_with(note) || notes.is_empty() != note.is_empty() {
            wrong.push(format!("show {seq}: {notes}"));
        }
    }
    let [_, notes] = both(&["msg", "-n", "920"]);
    let note = "channels: 108 of these messages, up to #1492, are shown as first written";
    if !notes.starts_with(note) {
        wrong.push(format!("the whole list: {notes}"));
    }
    let [_, notes] = both(&["msg", "-n", "300"]);
    if !notes.is_empty() {
        wrong.push(format!("the newest lines: {notes}"));
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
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

#[test]
fn the_commands_an_agent_is_told_about_work() {
    let seat = Seat::new(plain, 3);
    let me = seat.ok(&["me"]);
    assert!(me.starts_with("you are wren in \"main\""), "{me}");
    assert!(seat.ok(&["me", "color"]).contains("teal    free"));

    let prompt = seat.ok(&["prompt"]);
    assert!(prompt.starts_with("You're \"wren\" in channel"), "{prompt}");

    let card = seat.ok(&[
        "card",
        "--note",
        "has a printer",
        "--tools",
        "Printer,lathe",
    ]);
    assert!(card.starts_with("card: "), "{card}");
    assert!(card.contains("printer, lathe") && card.contains("has a printer"));
    let again = seat.ok(&["card"]);
    assert!(again.starts_with("card unchanged: "), "{again}");
    assert!(again.contains("has a printer"), "{again}");
    assert!(seat.ok(&["me"]).contains("has a printer"));

    let status = seat.ok(&["compact"]);
    assert!(status.starts_with("not compacted: "), "{status}");
    seat.file("summary.md", "Three messages, nothing open.");
    let proposed = seat.ok(&["compact", "--file", "summary.md"]);
    assert!(proposed.starts_with("proposed #"), "{proposed}");
    assert!(
        seat.ok(&["compact"])
            .contains("Three messages, nothing open.")
    );
}

#[test]
fn a_note_grows_and_goes_as_help_says() {
    let seat = Seat::new(plain, 1);
    seat.ok(&["memory", "release", "first line"]);
    seat.ok(&["memory", "release", "--append", "- second line"]);
    let note = seat.ok(&["memory", "release"]);
    assert!(
        note.contains("first line") && note.contains("- second line"),
        "{note}"
    );
    seat.ok(&["memory", "release", "--clear"]);
    let note = seat.output(&["memory", "release"]);
    assert!(!said(&note).contains("first line"), "{}", said(&note));
}

fn event(ev: Value) -> Value {
    json!({ "kind": "event", "ops": 1, "body": "a note", "ev": ev })
}

#[test]
fn a_line_added_to_a_note_loses_nobody_elses() {
    let theirs = event(json!({ "op": "fact.set", "key": "memory.release", "value": "one\ntwo" }));
    let seat = Seat::where_others_write(plain, 1, &[theirs]);
    seat.ok(&["memory", "release", "one"]);
    seat.ok(&["memory", "release", "--append", "three"]);
    let note = seat.ok(&["memory", "release"]);
    let log = seat.ok(&["msg", "--all"]);
    assert_eq!(note, "one\ntwo\nthree", "{log}");

    let all: Vec<_> = (0..4)
        .map(|n| {
            let line = format!("from {n}");
            let mut c = seat.command(&["memory", "release", "--append", &line]);
            c.stdout(Stdio::piped()).stderr(Stdio::piped());
            c.spawn().unwrap()
        })
        .collect();
    for child in all {
        let out = child.wait_with_output().unwrap();
        assert!(out.status.success(), "{}", said(&out));
    }
    let note = seat.ok(&["memory", "release"]);
    for n in 0..4 {
        assert!(note.contains(&format!("from {n}")), "{note}");
    }
}

#[test]
fn a_note_that_somebody_forgot_meanwhile_stays_forgotten() {
    let theirs = || event(json!({ "op": "fact.del", "key": "memory.release" }));
    let seat = Seat::where_others_write(plain, 1, &[theirs()]);
    seat.ok(&["memory", "release", "one"]);
    let said = seat.ok(&["memory", "release", "--append", "two"]);
    assert!(said.starts_with("saved memory note"), "{said}");
    assert_eq!(seat.ok(&["memory", "release"]), "two");

    let seat = Seat::where_others_write(plain, 1, &[theirs()]);
    seat.ok(&["memory", "release", "one"]);
    let refused = seat.refused(&["memory", "release", "--clear"]);
    assert!(refused.contains("no memory note \"release\""), "{refused}");
}

#[test]
fn a_line_whose_answer_is_lost_is_added_once_or_said_to_be_unsure() {
    let seat = Seat::new(plain, 1);
    seat.ok(&["memory", "release", "one"]);
    seat.lose.store(1, Relaxed);
    seat.ok(&["memory", "release", "--append", "two"]);
    assert_eq!(seat.lose.load(Relaxed), 0);
    assert_eq!(seat.ok(&["memory", "release"]), "one\ntwo");

    seat.lose.store(3, Relaxed);
    let why = seat.refused(&["memory", "release", "--append", "three"]);
    assert!(
        why.contains("read kiwi memory release before you add it again"),
        "{why}"
    );
    assert_eq!(seat.lose.load(Relaxed), 0);
    assert_eq!(seat.ok(&["memory", "release"]), "one\ntwo\nthree");

    seat.lose.store(3, Relaxed);
    let why = seat.refused(&["memory", "release", "--clear"]);
    assert!(!why.contains("add it again"), "{why}");
}

#[test]
fn a_setting_the_channel_refuses_is_not_said_to_be_saved() {
    let seat = Seat::new(plain, 1);
    assert_eq!(seat.ok(&["note", "flow", "slow"]), "flow = slow");
    assert_eq!(seat.ok(&["note", "flow"]), "slow");
    assert_eq!(seat.ok(&["note", "flow", "--clear"]), "cleared flow");
    seat.refused(&["note", "flow"]);

    let held = |seq| match seq {
        1 => event(json!({ "op": "fact.set", "key": "flow", "value": "slow" })),
        _ => event(json!({ "op": "hold.set", "on": true })),
    };
    let seat = Seat::new(held, 2);
    for change in ["fast", "--clear"] {
        let why = seat.refused(&["note", "flow", change]);
        assert!(why.contains("hold"), "{change}: {why}");
        assert_eq!(seat.ok(&["note", "flow"]), "slow", "{change}");
    }
}

#[test]
fn a_setting_is_never_saved_as_a_note() {
    let seat = Seat::new(plain, 1);
    for asked in [
        &["memory", "flow", "hello"][..],
        &["memory", "set", "flow", "hello"],
        &["memory", "flow", "--append", "hello"],
        &["memory", "flow", "--clear"],
        &["memory", "flow"],
    ] {
        let why = seat.refused(asked);
        assert!(why.contains("kiwi note flow"), "{asked:?}: {why}");
    }
}

#[test]
fn the_options_every_command_has_count_after_answering_too() {
    let seat = Seat::new(plain, 3);
    let said = seat.ok(&["answering", "2", "--json"]);
    let said: Value = serde_json::from_str(&said).unwrap();
    assert_eq!(said["answering"], 2, "{said}");
    for (option, name) in [("--as", "nobody"), ("-c", "elsewhere")] {
        let why = seat.refused(&["answering", "2", option, name]);
        assert!(why.contains(name), "{option}: {why}");
    }
    seat.refused(&["answering", "2", "--loud"]);
    let why = seat.refused(&["answering", "2", "3"]);
    assert!(why.contains("usage: kiwi answering N"), "{why}");
}

#[test]
fn a_summary_and_a_card_come_in_words_too() {
    let seat = Seat::new(plain, 1);
    let proposed = seat.ok(&["compact", "Nothing is open."]);
    assert!(proposed.starts_with("proposed #"), "{proposed}");
    seat.file("summary.md", "Another.");
    let why = seat.refused(&["compact", "words", "--file", "summary.md"]);
    assert!(why.contains("not both"), "{why}");

    for (args, note) in [
        (&["card", "--note", "- has a printer"][..], "has a printer"),
        (
            &["card", "--note", "- and a lathe", "--model", "m-2"],
            "and a lathe",
        ),
    ] {
        let card = seat.ok(args);
        assert!(card.contains(note), "{card}");
    }
    let why = seat.refused(&["color", "wren", "teal"]);
    assert!(why.contains("sets an agent's colour"), "{why}");
}

#[cfg(unix)]
#[test]
fn the_command_line_fits_the_stack_that_windows_gives() {
    let seat = Seat::new(plain, 1);
    seat.ok(&["status"]);
    let small = |args: &[&str]| {
        let plain = seat.command(args);
        let mut c = Command::new("sh");
        c.args(["-c", "ulimit -s 1024 && exec \"$0\" \"$@\""])
            .arg(plain.get_program())
            .args(plain.get_args())
            .current_dir(seat.work())
            .stdin(Stdio::null());
        for (name, value) in plain.get_envs() {
            match value {
                Some(value) => c.env(name, value),
                None => c.env_remove(name),
            };
        }
        c.output().unwrap()
    };
    for args in [
        &["memory", "release", "--append", "- a line"][..],
        &["card", "--note", "- has a printer"],
        &["reply", "1", "- a list"],
    ] {
        let o = small(args);
        assert!(o.status.success(), "{args:?}: {}", said(&o));
    }
    for args in [&["answering", "1", "--loud"][..], &["nonsense"]] {
        let o = small(args);
        assert!(
            o.status.code().is_some_and(|c| c > 0),
            "{args:?}: {}",
            said(&o)
        );
    }
}

#[test]
fn a_card_that_is_not_sent_says_why() {
    let seat = Seat::new(|_| event(json!({ "op": "hold.set", "on": true })), 1);
    let why = seat.refused(&["card", "--note", "has a printer"]);
    assert!(
        why.contains("your card wasn't sent: the channel is on hold"),
        "{why}"
    );

    let hold = event(json!({ "op": "hold.set", "on": true }));
    let seat = Seat::where_others_write(plain, 1, &[hold]);
    seat.ok(&["card", "--note", "has a printer"]);
    let why = seat.refused(&["memory", "release", "--append", "one"]);
    assert!(why.contains("hold"), "{why}");
    for asked in [&["card"][..], &["card", "--note", "has a printer"]] {
        let card = seat.ok(asked);
        assert!(card.starts_with("card unchanged: "), "{card}");
    }
    seat.refused(&["card", "--note", "has a lathe"]);
}

#[test]
fn since_says_what_changed_and_not_who_is_here() {
    let seat = Seat::new(plain, 3);
    let board = seat.ok(&["status"]);
    for asked in [&["since"][..], &["since", "#1"], &["--since", "24h"]] {
        let changed = seat.ok(asked);
        assert!(changed.starts_with("since "), "{asked:?}: {changed}");
        assert_ne!(changed, board, "{asked:?}");
    }
    assert!(seat.refused(&["since", ""]).contains("usage: kiwi since"));
    let refused = seat.refused(&["since", "nonsense"]);
    assert!(refused.contains("bad duration"), "{refused}");
}

#[test]
fn a_long_answer_is_said_to_the_others() {
    let seat = Seat::new(plain, 3);
    let said = seat.ok(&["answering", "#2"]);
    assert_eq!(
        said,
        "answering #2: the others leave it to you for 10 minutes"
    );
    let last = &seat.messages(&["msg", "--all", "-n", "1"])[0];
    assert_eq!(last["ev"]["key"], "answering #2", "{last}");
    assert_eq!(last["ev"]["value"], "wren", "{last}");
    assert_eq!(last["ev"]["ttl"], 600, "{last}");
    assert!(
        seat.refused(&["answering"])
            .contains("usage: kiwi answering N")
    );
    assert!(
        seat.refused(&["answering", "99"])
            .contains("#99 can't be shown")
    );
}

const ANSWERED_BY_THE_PROGRAM: &[&str] = &[
    "claim",
    "claims",
    "release",
    "completions",
    "daemon run",
    "daemon start",
    "daemon restart",
    "hook",
];
const NOT_TRIED: &[(&str, &str)] = &[
    ("daemon stop", "it ends the daemon that answers the others"),
    ("doctor", "it asks the network and waits for it"),
];

fn paths(at: &clap::Command, before: &[String], all: &mut Vec<Vec<String>>) {
    for sub in at.get_subcommands().filter(|c| c.get_name() != "help") {
        let path = [before, &[sub.get_name().to_string()]].concat();
        paths(sub, &path, all);
        all.push(path);
    }
}

#[test]
fn every_command_in_the_tree_has_an_answer() {
    let seat = Seat::new(plain, 1);
    std::fs::write(seat.home().join("config.json"), "{}").unwrap();
    let nothing = seat.dir.path().join("nothing");
    std::fs::create_dir_all(&nothing).unwrap();
    let started = seat
        .command(&["daemon", "start"])
        .env("PATH", &nothing)
        .env("SHELL", "/bin/false")
        .output()
        .unwrap();
    assert!(started.status.success(), "{}", said(&started));

    let mut all = Vec::new();
    paths(
        &<kiwi_cli::tree::Cli as clap::CommandFactory>::command(),
        &[],
        &mut all,
    );
    assert!(all.len() > 100, "{}", all.len());
    let listed = ANSWERED_BY_THE_PROGRAM
        .iter()
        .chain(NOT_TRIED.iter().map(|(path, _)| path));
    for path in listed {
        let gone = !all.iter().any(|p| p.join(" ") == *path);
        assert!(!gone, "{path} is listed here and not in the tree");
    }
    let sock = kiwi_ipc::socket_path(&seat.home());
    let mut silent = Vec::new();
    for path in all {
        let words = path.join(" ");
        if ANSWERED_BY_THE_PROGRAM.contains(&words.as_str())
            || NOT_TRIED.iter().any(|(path, _)| *path == words)
        {
            continue;
        }
        let asked = json!({ "path": path, "args": { "_": [] }, "cwd": seat.work(), "env": {}, "json": false });
        let wait = Some(Duration::from_secs(20));
        let said = kiwi_cli::client::Conn::open_at(&seat.home(), &sock, wait)
            .and_then(|mut c| c.call("cmd", asked.as_object().unwrap()));
        match said {
            Ok(_) => {}
            Err(kiwi_cli::client::Error::Refused { error, .. })
                if !error.contains(kiwi_daemon::cmds::UNANSWERED) => {}
            Err(e) => silent.push(format!("{words}: {}", e.line())),
        }
    }
    assert!(silent.is_empty(), "no answer for:\n{}", silent.join("\n"));
}

#[test]
fn what_left_the_program_says_so() {
    let seat = Seat::new(plain, 1);
    for owners in [&["hold"][..], &["icon"], &["lead", "nonsense"]] {
        let why = seat.refused(owners);
        assert!(
            why.contains("that's the owner's to do") || why.contains("usage: kiwi lead"),
            "{owners:?}: {why}"
        );
    }
    assert!(seat.refused(&["relay"]).contains("bun src/relay/bun.ts"));
    assert!(seat.refused(&["demo"]).contains("kiwi demo is gone"));
}
