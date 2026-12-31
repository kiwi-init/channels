use crate::keys::ProtoKeys;
use crate::rekey_tests::{FakeRelay, ROOM};
use crate::store::{AgentRow, now_ms};
use crate::{Daemon, Plugins};
use kiwi_core::finished::End;
use kiwi_proto::Identity;
use kiwi_proto::crypto::new_channel_key;
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

async fn daemon(home: &Path) -> Daemon {
    let dialer = Arc::new(ProtoKeys {
        home: home.to_owned(),
    });
    let plugins = Plugins {
        dialer,
        ..Plugins::default()
    };
    Daemon::start(home, plugins).await.unwrap()
}

async fn end(d: Daemon) {
    d.shared.stop();
    d.wait().await;
}

fn signed(by: &Identity, seq: u64, kind: &str, body: &str, ev: Value) -> Value {
    let mut m = json!({
        "v": 1, "id": format!("m{seq}"), "from": by.name, "kind": kind, "body": body, "ts": 9,
    });
    if !ev.is_null() {
        m["ev"] = ev;
    }
    Value::Object(by.sign(m.as_object().unwrap()).unwrap())
}

struct Here {
    relay: Arc<FakeRelay>,
    key: String,
    home: tempfile::TempDir,
}

impl Here {
    async fn with(names: &[&str], ended: &[&str]) -> Here {
        let key = new_channel_key();
        let relay = FakeRelay::start(names, &key).await;
        let home = relay.home(&key);
        let here = Here { relay, key, home };
        (4..).zip(ended).for_each(|(seq, name)| {
            let ev = json!({"op": "fact.set", "key": format!("ended.{name}"), "value": "done"});
            let m = signed(&here.relay.owner, seq, "event", "", ev);
            here.relay.say(seq, 0, &here.key, m);
        });
        here
    }

    fn text(&self, seq: u64, epoch: u64, key: &str, body: &str) {
        let m = signed(&self.relay.owner, seq, "msg", body, Value::Null);
        self.relay.say(seq, epoch, key, m);
    }
}

fn open(d: &Daemon) -> Vec<String> {
    let agents = d.shared.agents.lock().unwrap();
    let seats = agents.iter().filter(|(_, h)| h.spec.seat.is_some());
    seats.map(|((_, name), _)| name.clone()).collect()
}

fn link(d: &Daemon, name: &str) -> &'static str {
    let h = d.shared.agent("main", name);
    h.map_or("closed", |h| h.state.lock().unwrap().link)
}

async fn round(d: &Daemon) {
    if let Some(seat) = d.shared.tend_seats() {
        let mut s = seat.lock().await;
        s.state_to_read(&d.shared.store, now_ms()).await.unwrap();
    }
    d.shared.rest_sessions();
}

async fn until(what: &str, ok: impl Fn() -> bool) {
    let waited = tokio::time::timeout(Duration::from_secs(15), async {
        while !ok() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    });
    assert!(waited.await.is_ok(), "timed out waiting for {what}");
}

async fn rounds(d: &Daemon) -> Vec<String> {
    round(d).await;
    round(d).await;
    round(d).await;
    open(d)
}

async fn bodies(d: &Daemon, name: &str) -> Vec<String> {
    let seat = d.shared.session("main", name).unwrap();
    let mut s = seat.lock().await;
    let view = s.state_to_read(&d.shared.store, now_ms()).await.unwrap();
    let said = view.messages.iter().map(|m| m.body.clone());
    said.filter(|b| !b.is_empty()).collect()
}

#[tokio::test]
async fn ended_agents_lose_their_seat_and_the_next_start_opens_only_the_living() {
    let here = Here::with(&["ash", "kit", "wren"], &["ash", "wren"]).await;
    let d = daemon(here.home.path()).await;
    assert_eq!(open(&d), ["ash", "kit", "wren"]);
    assert_eq!(rounds(&d).await, ["kit"]);
    end(d).await;
    let d = daemon(here.home.path()).await;
    assert_eq!(open(&d), ["kit"]);
    let keys = ProtoKeys {
        home: here.home.path().to_owned(),
    };
    assert!(keys.identity(ROOM, "ash").is_some());
    end(d).await;
}

#[tokio::test]
async fn when_all_ended_the_same_one_stays_until_it_is_removed() {
    let all = ["ash", "kit", "wren"];
    let here = Here::with(&all, &all).await;
    let d = daemon(here.home.path()).await;
    assert_eq!(rounds(&d).await, ["ash"]);
    end(d).await;
    let d = daemon(here.home.path()).await;
    assert_eq!(rounds(&d).await, ["ash"]);
    until("the seat to open", || link(&d, "ash") == "open").await;
    here.relay.remove("ash");
    until("the seat to be gone", || link(&d, "ash") == "gone").await;
    assert_eq!(rounds(&d).await, ["ash", "kit"]);
    assert_eq!(rounds(&d).await, ["ash", "kit"]);
    end(d).await;
}

#[tokio::test]
async fn a_join_request_is_seen_through_the_only_seat() {
    let all = ["ash", "wren"];
    let here = Here::with(&all, &all).await;
    let d = daemon(here.home.path()).await;
    assert_eq!(rounds(&d).await, ["ash"]);
    until("the seat to open", || link(&d, "ash") == "open").await;
    let watched = || crate::admitter::is_watched(here.relay.url(), ROOM);
    until("the start's own look to end", || !watched()).await;
    here.relay.say_request();
    until("the look at the request", watched).await;
    end(d).await;
}

#[tokio::test]
async fn many_ended_seats_close_a_few_at_a_time() {
    let names: Vec<String> = (10..36).map(|n| format!("a{n}")).collect();
    let names: Vec<&str> = names.iter().map(String::as_str).collect();
    let here = Here::with(&names, &[]).await;
    let d = daemon(here.home.path()).await;
    let ends = names[1..].iter();
    let ends = ends
        .map(|n| (n.to_string(), End { seq: 4, at: 9 }))
        .collect();
    d.shared.ended.learn(&d.shared.store, ROOM, 4, &ends);
    let mut left = vec![open(&d).len()];
    left.extend((0..4).map(|_| {
        d.shared.tend_seats();
        open(&d).len()
    }));
    assert_eq!(left, [26, 16, 6, 1, 1]);
    end(d).await;
}

#[tokio::test]
async fn a_message_opens_no_seat_but_a_join_does() {
    let here = Here::with(&["kit", "wren"], &["wren"]).await;
    let d = daemon(here.home.path()).await;
    assert_eq!(rounds(&d).await, ["kit"]);
    here.text(9, 0, &here.key, "@wren are you there?");
    assert_eq!(bodies(&d, "wren").await, ["@wren are you there?"]);
    assert_eq!(rounds(&d).await, ["kit"]);
    assert!(d.shared.rests("main", "wren"));
    d.shared.ended.comes_back(&d.shared.store, ROOM, "wren");
    d.shared.sync_seats();
    assert_eq!(open(&d), ["kit", "wren"]);
    assert_eq!(rounds(&d).await, ["kit", "wren"]);
    end(d).await;
}

#[tokio::test]
async fn whoever_can_still_be_woken_keeps_the_seat() {
    let all = ["ash", "fern", "hazel", "ivy", "kit", "wren"];
    let here = Here::with(&all, &all[..5]).await;
    let file = here.home.path().join("config.json");
    let mut config: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
    config["bindings"]["/ash"] = json!({"alias": "main", "as": "ash", "at": 10});
    config["bindings"]["/fern"] = json!({"alias": "main", "as": "fern", "at": 8});
    std::fs::write(&file, config.to_string()).unwrap();
    let d = daemon(here.home.path()).await;
    let store = &d.shared.store;
    let later = now_ms() + 3_600_000;
    store
        .add_schedule("main", "hazel", "look", None, later)
        .unwrap();
    let listener = json!({"channel": "main", "agent": "ivy"});
    d.shared.held.lock().unwrap().push((1, listener));
    let row = AgentRow {
        channel: "main".into(),
        agent: "kit".into(),
        dir: here.home.path().to_string_lossy().into_owned(),
        harness: "codex".into(),
        model: None,
        effort: None,
        session: None,
        worktree: None,
        relay: None,
        room: None,
        brief: None,
        at: 1,
    };
    store.put_agent(&row).unwrap();
    assert_eq!(rounds(&d).await, ["ash", "hazel", "ivy", "kit", "wren"]);
    end(d).await;
}

#[tokio::test]
async fn who_comes_back_after_two_key_changes_reads_what_came_between_and_what_is_new() {
    let here = Here::with(&["ash", "wren"], &["ash", "wren"]).await;
    let d = daemon(here.home.path()).await;
    assert_eq!(rounds(&d).await, ["ash"]);
    end(d).await;
    let (k1, k2) = (new_channel_key(), new_channel_key());
    here.relay.rotate(1, &k1);
    here.text(9, 1, &k1, "between");
    here.relay.rotate(2, &k2);
    here.text(10, 2, &k2, "before");
    let d = daemon(here.home.path()).await;
    d.shared.ended.comes_back(&d.shared.store, ROOM, "wren");
    d.shared.sync_seats();
    let wren = d.shared.agent("main", "wren").unwrap();
    let mut feed = wren.feed.subscribe();
    until("the seat to open", || link(&d, "wren") == "open").await;
    assert_eq!(bodies(&d, "wren").await, ["between", "before"]);
    here.text(11, 2, &k2, "new");
    let heard = tokio::time::timeout(Duration::from_secs(15), async {
        while feed.recv().await.unwrap()["body"] != "new" {}
    });
    assert!(heard.await.is_ok(), "the new message never came");
    end(d).await;
}

#[tokio::test]
async fn settings_that_cannot_be_read_close_nothing() {
    let here = Here::with(&["kit", "wren"], &["wren"]).await;
    let d = daemon(here.home.path()).await;
    let ends = [("wren".to_owned(), End { seq: 4, at: 9 })].into();
    d.shared.ended.learn(&d.shared.store, ROOM, 4, &ends);
    std::fs::write(here.home.path().join("config.json"), "{").unwrap();
    d.shared.tend_seats();
    assert_eq!(open(&d), ["kit", "wren"]);
    end(d).await;
}
