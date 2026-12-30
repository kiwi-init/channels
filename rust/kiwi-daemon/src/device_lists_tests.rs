use crate::keys::ProtoKeys;
use crate::rekey_tests::FakeRelay;
use crate::{Daemon, Plugins};
use kiwi_proto::Identity;
use kiwi_proto::crypto::new_channel_key;
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

fn take(i: usize) -> Value {
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("vectors/pairing.json");
    let v: Value = serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap();
    v["takes"][i].clone()
}

const RENEWED: usize = 1;
const REVOKED: usize = 8;
const OLDER_WITH_LOST: usize = 17;
const FORGED: usize = 20;
const BRANCH: usize = 21;
const HELD_WHILE_REMOVED: usize = 27;
const THIRD_LIST: usize = 28;

fn put(home: &Path, m: &Value) {
    std::fs::write(home.join("machine.json"), m.to_string()).unwrap();
}

fn machine(home: &Path) -> Value {
    serde_json::from_str(&std::fs::read_to_string(home.join("machine.json")).unwrap()).unwrap()
}

fn devices(by: &Identity, links: &Value) -> Value {
    let m = json!({
        "v": 1, "id": "d", "from": by.name, "kind": "event", "body": "", "ts": 1,
        "ev": {"op": "devices", "links": links},
    });
    Value::Object(by.sign(m.as_object().unwrap()).unwrap())
}

fn devices_beside(by: &Identity, links: &Value, branches: &Value) -> Value {
    let m = json!({
        "v": 1, "id": "d", "from": by.name, "kind": "event", "body": "", "ts": 1,
        "ev": {"op": "devices", "links": links, "branches": branches},
    });
    Value::Object(by.sign(m.as_object().unwrap()).unwrap())
}

async fn daemon(home: &Path) -> Daemon {
    let d = Daemon::start(
        home,
        Plugins {
            dialer: Arc::new(ProtoKeys {
                home: home.to_owned(),
            }),
            ..Plugins::default()
        },
    )
    .await
    .unwrap();
    d.shared.sync_seats();
    d
}

async fn end(d: Daemon) {
    d.shared.stop();
    d.wait().await;
}

async fn until(what: &str, ok: impl Fn() -> bool) {
    let waited = tokio::time::timeout(Duration::from_secs(15), async {
        while !ok() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await;
    assert!(waited.is_ok(), "timed out waiting for {what}");
}

fn mark(d: &Daemon) -> Option<i64> {
    let room = crate::rekey_tests::ROOM;
    d.shared
        .store
        .meta(&super::meta_key(room))
        .unwrap()
        .and_then(|t| t.parse().ok())
}

#[tokio::test]
async fn a_list_heard_live_is_taken() {
    let key = new_channel_key();
    let relay = FakeRelay::start(&["wren", "kit"], &key).await;
    let home = relay.home(&key);
    let h = home.path();
    put(h, &take(RENEWED)["start"]);
    relay.say(
        4,
        0,
        &key,
        json!({"from": "kit", "kind": "msg", "body": "hi"}),
    );
    let d = daemon(h).await;
    until("the first read", || mark(&d) == Some(4)).await;

    relay.say(5, 0, &key, devices(&relay.owner, &take(RENEWED)["links"]));
    until("the newer list", || {
        machine(h)["device"]["links"] == take(RENEWED)["links"]
    })
    .await;
    until("the mark to pass it", || mark(&d) == Some(5)).await;
    end(d).await;
}

#[tokio::test]
async fn a_removal_posted_while_the_daemon_was_off_is_taken_at_the_next_start() {
    let key = new_channel_key();
    let relay = FakeRelay::start(&["wren", "kit"], &key).await;
    let home = relay.home(&key);
    let h = home.path();
    put(h, &take(REVOKED)["start"]);
    crate::store::Store::open(&crate::paths::store_path(h))
        .unwrap()
        .set_meta(&super::meta_key(crate::rekey_tests::ROOM), "5")
        .unwrap();
    relay.say(5, 0, &key, devices(&relay.owner, &take(RENEWED)["links"]));
    relay.say(6, 0, &key, devices(&relay.owner, &take(REVOKED)["links"]));
    relay.say(
        7,
        0,
        &key,
        json!({"from": "kit", "kind": "msg", "body": "later"}),
    );
    let d = daemon(h).await;
    until("the removal", || machine(h).get("device").is_none()).await;
    assert!(machine(h)["identity"] == take(REVOKED)["start"]["identity"]);
    until("the mark to pass it", || mark(&d) == Some(7)).await;
    end(d).await;
}

#[tokio::test]
async fn a_removal_posted_before_this_daemon_ever_read_the_channel_is_taken() {
    let key = new_channel_key();
    let relay = FakeRelay::start(&["wren"], &key).await;
    let home = relay.home(&key);
    let h = home.path();
    put(h, &take(REVOKED)["start"]);
    relay.say(4, 0, &key, devices(&relay.owner, &take(REVOKED)["links"]));
    let d = daemon(h).await;
    until("the removal", || machine(h).get("device").is_none()).await;
    end(d).await;
}

#[tokio::test]
async fn unsigned_older_and_branching_lists_leave_the_kept_list_alone() {
    let key = new_channel_key();
    let relay = FakeRelay::start(&["wren"], &key).await;
    let home = relay.home(&key);
    let h = home.path();
    let start = take(BRANCH)["start"].clone();
    put(h, &start);
    let mut unsigned = devices(&relay.owner, &take(BRANCH)["links"]);
    unsigned["body"] = json!("changed after signing");
    relay.say(4, 0, &key, unsigned);
    relay.say(
        5,
        0,
        &key,
        devices(&relay.owner, &take(OLDER_WITH_LOST)["links"]),
    );
    relay.say(6, 0, &key, devices(&relay.owner, &take(FORGED)["links"]));
    let d = daemon(h).await;
    until("the first read", || mark(&d) == Some(6)).await;
    assert!(machine(h)["device"] == start["device"]);

    relay.say(7, 0, &key, devices(&relay.owner, &take(BRANCH)["links"]));
    until("the split to be noted", || {
        machine(h)["device"]["split"]["kind"] == "open"
    })
    .await;
    assert!(machine(h)["device"]["links"] == start["device"]["links"]);
    let noted = machine(h);
    relay.say(8, 0, &key, devices(&relay.owner, &take(BRANCH)["links"]));
    until("the copy to be read", || mark(&d) == Some(8)).await;
    assert!(machine(h) == noted);
    end(d).await;
}

#[tokio::test]
async fn a_removal_on_a_third_list_counts_after_a_restart() {
    let key = new_channel_key();
    let relay = FakeRelay::start(&["wren"], &key).await;
    let home = relay.home(&key);
    let h = home.path();
    put(h, &take(THIRD_LIST)["start"]);
    relay.say(
        4,
        0,
        &key,
        devices(&relay.owner, &take(THIRD_LIST)["links"]),
    );
    let d = daemon(h).await;
    until("the split to be noted", || {
        machine(h)["device"]["split"]["kind"] == "open"
    })
    .await;
    end(d).await;

    let removal = take(HELD_WHILE_REMOVED)["links"].clone();
    relay.say(5, 0, &key, devices(&relay.owner, &removal));
    let kept = machine(h);
    let home = relay.home(&key);
    let h = home.path();
    put(h, &kept);
    let d = daemon(h).await;
    until("the removal", || machine(h).get("device").is_none()).await;
    end(d).await;
    assert!(machine(h)["removedBy"].is_string());
}

#[tokio::test]
async fn a_removal_carried_beside_the_owners_list_is_taken() {
    let key = new_channel_key();
    let relay = FakeRelay::start(&["wren"], &key).await;
    let home = relay.home(&key);
    let h = home.path();
    let start = take(HELD_WHILE_REMOVED)["start"].clone();
    put(h, &start);
    let removal = take(HELD_WHILE_REMOVED)["links"].clone();
    relay.say(
        4,
        0,
        &key,
        devices_beside(&relay.owner, &start["device"]["links"], &json!([removal])),
    );
    let d = daemon(h).await;
    until("the removal", || machine(h).get("device").is_none()).await;
    end(d).await;
    assert_eq!(
        machine(h)["removedBy"],
        take(HELD_WHILE_REMOVED)["after"]["removedBy"]
    );
}

#[tokio::test]
async fn a_computer_nobody_paired_reads_nothing() {
    let key = new_channel_key();
    let relay = FakeRelay::start(&["wren"], &key).await;
    let home = relay.home(&key);
    let h = home.path();
    let mut alone = take(RENEWED)["start"].clone();
    alone.as_object_mut().unwrap().shift_remove("device");
    put(h, &alone);
    let d = daemon(h).await;
    until("the seat", || {
        d.shared
            .agent("main", "wren")
            .is_some_and(|a| a.state.lock().unwrap().link == "open")
    })
    .await;
    relay.say(4, 0, &key, devices(&relay.owner, &take(RENEWED)["links"]));
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(machine(h).get("device").is_none());
    assert_eq!((mark(&d), relay.reads()), (None, 0));
    end(d).await;
}
