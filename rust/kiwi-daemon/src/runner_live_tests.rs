use super::*;
use crate::agent::{Harness, UNREAD_MESSAGES, WakeAsk};
use crate::session::history::Access;
use crate::session::state::Session;
use crate::session::state::tests::{record, relay_with};
use crate::store::Store;
use crate::supervised::Supervised;
use kiwi_core::wire::Message;
use kiwi_proto::Identity;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const SAID: &str = "Stopped by the content policy, see https://help.example.com/policy";
const SHOWN: &str = "Stopped by the content policy, see [hidden]";

#[test]
fn a_blocked_agent_is_tried_less_and_less_often_up_to_an_hour() {
    let minutes: Vec<u64> = (0..5)
        .map(|n| blocked_delay(n, RENUDGE_MS) / 60_000)
        .collect();
    assert_eq!(minutes, [10, 20, 40, 60, 60]);
}

#[test]
fn a_reason_is_one_short_line_without_addresses_keys_or_marks() {
    assert_eq!(
        reason("You've hit\n your **limit**.  Try `again` at 5pm."),
        "You've hit your limit. Try again at 5pm."
    );
    assert_eq!(reason(SAID), SHOWN);
    for private in [
        "sk-ant-abc",
        "ada@example.com",
        "/home/ada/.codex/auth.json",
        "~/.codex",
        "10.0.0.12:8080",
        "(chatgpt.com/settings)",
        "req_0123456789abcdef",
        "token=abc",
        "4f1c2f9e-8a53-4b52-9a51-0d0f0f0f0f0f",
    ] {
        assert_eq!(reason(&format!("no {private} here")), "no [hidden] here");
    }
    assert_eq!(reason("\u{201d} \u{7}"), "the turn failed");
    let long = reason(&"word ".repeat(200));
    assert!(long.chars().count() <= REASON_MAX && long.ends_with('…'));
}

#[test]
fn three_failed_turns_in_a_row_block_and_one_good_turn_unblocks() {
    let mut l = Live {
        provider: "codex".into(),
        ..Live::default()
    };
    assert_eq!(l.judge(false, Some("no")), None);
    assert_eq!(l.judge(false, Some("no")), None);
    assert_eq!(l.judge(true, None), None);
    assert_eq!(l.judge(false, Some("no")), None);
    assert_eq!(l.judge(false, Some("interrupted")), None);
    assert_eq!(l.judge(false, Some("no")), None);
    let blocked = News::Blocked {
        provider: "codex".into(),
        why: "not signed in".into(),
        fails: Some(3),
    };
    assert_eq!(l.judge(false, Some("not signed in")), Some(blocked));
    assert_eq!(l.judge(false, Some("still not signed in")), None);
    assert_eq!(l.blocked.as_deref(), Some("still not signed in"));
    assert_eq!(l.judge(false, Some("aborted")), None);
    assert!(l.blocked.is_some());
    assert_eq!(l.judge(true, None), Some(News::Works { fails: 4 }));
    assert_eq!((l.blocked, l.fails), (None, 0));
}

#[test]
fn a_quota_blocks_at_once_even_when_the_turn_ended_well() {
    let mut l = Live {
        provider: "agy".into(),
        said: Some("Individual quota reached.".into()),
        ..Live::default()
    };
    let blocked = News::Blocked {
        provider: "agy".into(),
        why: "Individual quota reached.".into(),
        fails: None,
    };
    assert_eq!(l.judge(true, None), Some(blocked));
    assert_eq!(l.judge(true, None), None);
}

struct Channel {
    key: String,
    url: String,
    owner: Identity,
    sent: usize,
}

impl Channel {
    fn seal(&mut self, from: &Identity, mut payload: Value) -> Value {
        self.sent += 1;
        payload["v"] = json!(1);
        payload["id"] = json!(format!("test-{}", self.sent));
        payload["from"] = json!(from.name);
        payload["ts"] = json!(1);
        let signed = Value::Object(from.sign(payload.as_object().unwrap()).unwrap());
        let s = kiwi_proto::crypto::seal(&self.key, "ROOM", &signed, false).unwrap();
        json!({ "iv": s.iv, "ct": s.ct })
    }

    async fn send(&mut self, from: &Identity, payload: Value) {
        let body = self.seal(from, payload).to_string();
        let host = self.url.strip_prefix("http://").unwrap();
        let mut s = tokio::net::TcpStream::connect(host).await.unwrap();
        let req = format!(
            "POST /v1/rooms/ROOM/messages HTTP/1.1\r\nhost: x\r\ncontent-length: {}\r\n\r\n{body}",
            body.len()
        );
        s.write_all(req.as_bytes()).await.unwrap();
        let mut answer = Vec::new();
        s.read_to_end(&mut answer).await.unwrap();
        assert!(answer.starts_with(b"HTTP/1.1 200"));
    }

    async fn tell_wren(&mut self, from: &Identity, body: &str) {
        self.send(from, json!({ "kind": "msg", "body": body, "to": ["wren"] }))
            .await;
    }

    async fn event(&mut self, from: &Identity, ev: Value) {
        self.send(from, json!({ "kind": "event", "body": "", "ev": ev }))
            .await;
    }

    fn session(&self, home: &Path, id: &Identity) -> Session {
        let access = Access {
            relay: self.url.clone(),
            room: "ROOM".into(),
            owner_pk: self.owner.pk.clone(),
            epoch: 0,
            keys: json!({ "0": self.key }).as_object().cloned().unwrap(),
            id: id.clone(),
        };
        Session::new("ch", home.to_path_buf(), access)
    }
}

struct Watcher {
    session: Session,
    store: Store,
}

impl Watcher {
    async fn by_wren(&mut self, words: &str) -> Vec<Message> {
        self.session.look_again();
        let log = self.session.sync(&self.store, 5_000).await.unwrap();
        log.into_iter()
            .filter(|m| m.from == "wren" && m.body.contains(words))
            .collect()
    }

    async fn until(&mut self, words: &str) -> Message {
        for _ in 0..120 {
            if let Some(m) = self.by_wren(words).await.pop() {
                return m;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let all = self.by_wren("").await;
        panic!(
            "wren never said {words:?}: {:?}",
            all.iter().map(|m| &m.body).collect::<Vec<_>>()
        );
    }
}

fn fake_agent(dir: &Path) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let bin = dir.join("claude");
    let script = r#"#!/bin/sh
while read -r line; do
  echo x >> DIR/turns
  echo '{"type":"system","subtype":"init","session_id":"s1"}'
  if [ -e DIR/bad ]; then
    echo '{"type":"result","subtype":"error","is_error":true,"errors":["SAID"]}'
  else
    echo '{"type":"result","subtype":"success","is_error":false,"result":"done"}'
  fi
done
"#;
    let script = script
        .replace("DIR", &dir.to_string_lossy())
        .replace("SAID", SAID);
    std::fs::write(&bin, script).unwrap();
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    bin
}

#[tokio::test]
async fn an_agent_whose_turns_all_fail_is_blocked_told_once_and_back_after_a_good_turn() {
    let [ash, wren, bee] = ["ash", "wren", "bee"].map(Identity::generate);
    let key = kiwi_proto::crypto::new_channel_key();
    let members = json!([
        record(&ash, &key, &ash),
        record(&ash, &key, &wren),
        record(&ash, &key, &bee)
    ]);
    let (url, server) = relay_with(vec![], members).await;
    let mut ch = Channel {
        key,
        url,
        owner: ash.clone(),
        sent: 0,
    };
    ch.event(
        &ash,
        json!({ "op": "role.set", "member": "bee", "role": "lead" }),
    )
    .await;
    ch.event(
        &ash,
        json!({ "op": "task.add", "title": "Fix the tray", "owner": "wren" }),
    )
    .await;
    ch.event(
        &ash,
        json!({ "op": "task.update", "task": 2, "state": "doing" }),
    )
    .await;
    ch.tell_wren(&bee, "please look").await;

    let home = tempfile::tempdir().unwrap();
    let work = tempfile::tempdir().unwrap();
    let bin = fake_agent(work.path());
    std::fs::write(work.path().join("bad"), "").unwrap();
    let d = crate::Daemon::start(home.path(), crate::Plugins::default())
        .await
        .unwrap();
    d.shared
        .store
        .cursor_write(home.path(), "ch", "wren", 0)
        .unwrap();
    d.shared.sessions.lock().unwrap().insert(
        ("ch".into(), "wren".into()),
        Arc::new(tokio::sync::Mutex::new(ch.session(home.path(), &wren))),
    );
    let hosted = d.shared.host(
        &serde_json::from_value(json!({
            "channel": "ch", "agent": "wren", "dir": work.path(), "harness": "claude", "at": 1
        }))
        .unwrap(),
    );
    let runners = Runners::default();
    let _ = runners.shared.set(Arc::downgrade(&d.shared));
    let sup = Supervised::start_with(
        home.path().to_path_buf(),
        d.shared.store.clone(),
        runners,
        50,
    );
    let watching = tempfile::tempdir().unwrap();
    let mut watcher = Watcher {
        session: ch.session(watching.path(), &bee),
        store: Store::open(&watching.path().join("kiwi.db")).unwrap(),
    };
    let ask = WakeAsk {
        channel: "ch".into(),
        agent: "wren".into(),
        harness: "claude".into(),
        dir: work.path().to_path_buf(),
        unread: 1,
        why: UNREAD_MESSAGES.into(),
        bin: Some(bin),
        headless: true,
        ..WakeAsk::default()
    };
    let turns = || {
        std::fs::read_to_string(work.path().join("turns"))
            .unwrap_or_default()
            .lines()
            .count()
    };
    let limit = || {
        let s = hosted.state.lock().unwrap();
        s.activity.as_ref().and_then(|a| a.get("limit").cloned())
    };

    sup.wake(ask.clone()).unwrap();
    let blocked = watcher.until("can't work right now").await;
    assert_eq!(blocked.to, Some(vec!["bee".to_string()]));
    assert!(blocked.body.contains("3 turns in a row failed"));
    assert!(blocked.body.contains(SHOWN) && !blocked.body.contains("example.com"));
    assert!(blocked.body.contains("Waiting for it: T2."));
    assert_eq!(limit(), Some(json!(SHOWN)));
    assert_eq!(turns(), 3);

    ch.tell_wren(&bee, "and this").await;
    sup.wake(ask.clone()).unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(turns(), 3, "an agent's message waits for the next try");

    ch.tell_wren(&ash, "I signed it in").await;
    sup.wake(ask.clone()).unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(turns(), 4, "a person's message tries it at once");
    sup.wake(ask).unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(turns(), 4, "the same message tries it only once");

    std::fs::remove_file(work.path().join("bad")).unwrap();
    let back = watcher.until("works again.**").await;
    assert_eq!(back.to, Some(vec!["bee".to_string()]));
    assert_eq!(limit(), None);
    assert_eq!(watcher.by_wren("can't work right now").await.len(), 1);
    assert_eq!(watcher.by_wren("works again.**").await.len(), 1);
    let failed = watcher.by_wren("had a turn fail").await;
    assert_eq!(failed.len(), 4);
    assert_eq!(
        kiwi_core::format::describe_event(&failed[0], None).as_deref(),
        Some("had a turn fail in session s1")
    );
    watcher.until("finished a turn").await;
    d.shared.stop();
    server.abort();
}
