use super::*;
use crate::{Daemon, Plugins};
use kiwi_proto::Identity;
use kiwi_proto::crypto::{JoinCode, encode_join_code};

const ROOM: &str = "00112233445566778899aabbccddeeff";

struct World {
    home: tempfile::TempDir,
    work: tempfile::TempDir,
    daemon: Daemon,
    person: Identity,
}

fn signed(by: &Identity, v: Value) -> Value {
    Value::Object(by.sign(v.as_object().unwrap()).unwrap())
}

async fn world() -> World {
    let home = tempfile::tempdir().unwrap();
    let person = Identity::generate("Ada");
    let me = Identity::generate("machine");
    let cert = signed(
        &person,
        json!({
            "kind": "kiwi-machine-cert", "v": 1, "name": "Ada", "machine": me.pk,
            "mxpk": me.xpk, "label": "box", "at": crate::store::now_ms(),
        }),
    );
    let machine = json!({
        "identity": me, "label": "box", "relay": "http://127.0.0.1:9", "cert": cert,
        "person": { "pk": person.pk, "xpk": person.xpk, "name": "Ada" },
    });
    std::fs::write(home.path().join("machine.json"), machine.to_string()).unwrap();
    let daemon = Daemon::start(home.path(), Plugins::default())
        .await
        .unwrap();
    World {
        home,
        work: tempfile::tempdir().unwrap(),
        daemon,
        person,
    }
}

impl World {
    fn invite(&self, by: &Identity, handle: &str) -> String {
        let nonce = kiwi_proto::b64url(&Sha256::digest(Identity::generate("n").pk)[..16]);
        let v = signed(
            by,
            json!({
                "v": 1, "what": "kiwi-invite", "room": ROOM, "nonce": nonce, "handle": handle,
                "exp": crate::store::now_ms() + 60_000,
            }),
        );
        kiwi_proto::b64url(v.to_string().as_bytes())
    }

    fn args(&self) -> Map<String, Value> {
        let code = encode_join_code(&JoinCode {
            room_id: ROOM.into(),
            owner_fp: owner_fingerprint(&self.person.pk).unwrap(),
        });
        let v = json!({
            "code": code.unwrap(), "handle": "fox", "invite": self.invite(&self.person, "fox"),
            "harness": "claude", "folder": self.work.path().to_string_lossy(),
        });
        v.as_object().unwrap().clone()
    }

    fn ask(&self, verb: &str, id: &str, args: Map<String, Value>) -> Ask {
        Ask {
            signer: self.person.pk.clone(),
            verb: verb.into(),
            args,
            id: id.into(),
            at: crate::store::now_ms(),
            reply: "r".repeat(43),
        }
    }

    async fn say(&self, verb: &str, id: &str, args: Map<String, Value>) -> Value {
        run(&self.daemon.shared, &self.ask(verb, id, args)).await
    }

    async fn why(&self, args: Map<String, Value>) -> String {
        let id = Identity::generate("ask").pk;
        let got = self.say("start", &id, args).await;
        assert_eq!(got["ok"], false, "{got}");
        got["why"].as_str().unwrap().to_string()
    }

    fn with(&self, key: &str, v: Value) -> Map<String, Value> {
        let mut args = self.args();
        args.insert(key.into(), v);
        args
    }
}

#[tokio::test(flavor = "current_thread")]
async fn a_computer_answers_nothing_about_its_folders_until_it_is_switched_on() {
    let w = world().await;
    let shared = &w.daemon.shared;
    let none = Map::new();
    assert_eq!(
        w.say("places", "ask-0001", none.clone()).await,
        json!({ "ok": true, "on": false })
    );
    let at = json!({ "folder": w.work.path().to_string_lossy() });
    let at = at.as_object().unwrap().clone();
    assert_eq!(w.say("folders", "ask-0002", at.clone()).await["why"], "off");
    assert_eq!(w.why(w.args()).await, "off");

    set(shared, true).await.unwrap();
    std::fs::create_dir_all(w.work.path().join("api/.git")).unwrap();
    std::fs::create_dir(w.work.path().join(".hidden")).unwrap();
    std::fs::write(w.work.path().join("secret.txt"), "x").unwrap();
    let got = w.say("folders", "ask-0003", at).await;
    assert_eq!(
        (&got["folders"], &got["git"]),
        (&json!(["api"]), &json!(false))
    );
    assert_eq!(w.say("places", "ask-0004", none).await["on"], true);

    set(shared, false).await.unwrap();
    let refused = w.args();
    let off = w.say("start", "ask-0005", refused.clone()).await;
    assert_eq!(off["why"], "off");
    set(shared, true).await.unwrap();
    assert_eq!(w.say("start", "ask-0005", refused).await, off);
}

#[tokio::test(flavor = "current_thread")]
async fn a_start_takes_only_a_signed_invite_and_plain_fields() {
    let w = world().await;
    set(&w.daemon.shared, true).await.unwrap();
    for (key, v, why) in [
        ("command", json!("rm -rf /"), "bad-args"),
        ("env", json!({ "A": "b" }), "bad-args"),
        ("model", json!("--dangerously"), "bad-args"),
        ("handle", json!("../fox"), "bad-args"),
        ("harness", json!("bash"), "bad-args"),
        ("handle", json!("owl"), "invite"),
        (
            "invite",
            json!(w.invite(&Identity::generate("Eve"), "fox")),
            "invite",
        ),
        ("folder", json!("work"), "folder"),
        ("folder", json!("/"), "folder"),
        (
            "folder",
            json!(w.work.path().join("nope").to_string_lossy()),
            "folder",
        ),
    ] {
        assert_eq!(w.why(w.with(key, v.clone())).await, why, "{key} {v}");
    }
    let mut late = w.ask("start", "ask-late", w.args());
    late.at -= START_FRESH_MS + 1;
    assert_eq!(run(&w.daemon.shared, &late).await["why"], "stale");
    let mut stranger = w.ask("start", "ask-other", w.args());
    stranger.signer = Identity::generate("Eve").pk;
    assert_eq!(run(&w.daemon.shared, &stranger).await["why"], "not-allowed");

    let kept = identity_path(w.home.path(), ROOM, "fox");
    std::fs::create_dir_all(kept.parent().unwrap()).unwrap();
    std::fs::write(kept, "{}").unwrap();
    assert_eq!(w.why(w.args()).await, "taken");
}

#[tokio::test(flavor = "current_thread")]
async fn a_repeated_start_gets_the_first_answer_and_starts_nothing_twice() {
    let w = world().await;
    let store = &w.daemon.shared.store;
    let args = w.args();
    let began = json!({ "at": crate::store::now_ms(), "digest": digest(&args) });
    store.put_receipt(RECEIPTS, "ask-0001", &began).unwrap();
    assert_eq!(
        w.say("start", "ask-0001", args.clone()).await["why"],
        "unknown"
    );
    let mut done = began;
    done["answer"] = json!({ "ok": true, "handle": "fox" });
    store.put_receipt(RECEIPTS, "ask-0001", &done).unwrap();
    assert_eq!(w.say("start", "ask-0001", args).await, done["answer"]);
    let other = w.with("harness", json!("codex"));
    assert_eq!(w.say("start", "ask-0001", other).await["why"], "reused");
}

#[tokio::test(flavor = "current_thread")]
async fn the_gate_shuts_when_the_switch_or_the_signer_goes() {
    let w = world().await;
    let shared = &w.daemon.shared;
    set(shared, true).await.unwrap();
    let gate = Gate {
        signer: w.person.pk.clone(),
        folder: std::fs::canonicalize(w.work.path()).unwrap(),
    };
    assert_eq!(gate.open(shared).await, Ok(()));
    set(shared, false).await.unwrap();
    assert_eq!(gate.open(shared).await, Err("off"));
    set(shared, true).await.unwrap();
    pairing::unpair(w.home.path()).unwrap();
    assert_eq!(gate.open(shared).await, Err("off"));
    assert!(set(shared, true).await.is_err());
}

#[tokio::test(flavor = "current_thread")]
async fn settings_have_the_shape_the_app_reads() {
    let w = world().await;
    let got = w.say("settings", "ask-0001", Map::new()).await;
    assert_eq!(got["ok"], true);
    assert!(got["settings"]["hooks"].is_array() && got["settings"]["seats"].is_array());
    assert_eq!(
        w.say("kitchen", "ask-0002", Map::new()).await["why"],
        "unknown-verb"
    );
}
