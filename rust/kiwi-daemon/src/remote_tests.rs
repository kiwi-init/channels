use super::*;
use crate::session::join::identity_path;
use crate::{Daemon, Plugins};
use kiwi_proto::Identity;
use kiwi_proto::crypto::{JoinCode, encode_join_code};
use sha2::{Digest, Sha256};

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
            by: By::App,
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
async fn a_name_is_free_again_when_its_key_file_belongs_to_a_member_who_left() {
    let w = world().await;
    set(&w.daemon.shared, true).await.unwrap();
    let fox = Identity::generate("fox");
    crate::session::join::save_identity(w.home.path(), ROOM, &fox).unwrap();
    for (left, why) in [(false, "taken"), (true, "invite")] {
        crate::hooks::config::update(w.home.path(), |cfg| {
            crate::session::people::note_left(cfg, ROOM, &fox.pk, left);
        })
        .unwrap();
        let args = w.args();
        let token = args["invite"].as_str().unwrap();
        let used = read_invite(token).unwrap().nonce;
        let at = json!({ "at": crate::store::now_ms() });
        let store = &w.daemon.shared.store;
        store.put_receipt(NONCES, &used, &at).unwrap();
        assert_eq!(w.why(args).await, why);
    }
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
        led: None,
        told: Told::default(),
        handle: "fox".into(),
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

#[tokio::test(flavor = "current_thread")]
async fn another_computer_starts_nothing_without_the_leads_word_and_a_folder_of_the_project() {
    let w = world().await;
    let shared = &w.daemon.shared;
    let me = crate::invite::machine_identity(w.home.path()).unwrap().pk;
    let lead = Identity::generate("lead");
    let mut args = w.args();
    args.insert("invite".into(), json!(w.invite(&lead, "fox")));
    let ask = |args: Map<String, Value>| Ask {
        by: By::Computer,
        signer: Identity::generate("studio").pk,
        ..w.ask("start", "ask-0001", args)
    };
    assert_eq!(run(shared, &ask(args.clone())).await["why"], "not-allowed");
    let mut proven = args.clone();
    remote_lead::prove(&lead, &me, ROOM, "ask-0001", "start", &mut proven).unwrap();
    assert_eq!(run(shared, &ask(proven.clone())).await["why"], "off");
    set(shared, true).await.unwrap();
    assert_eq!(run(shared, &ask(proven.clone())).await["why"], "not-lead");
    proven.insert("folder".into(), json!("/tmp"));
    assert_eq!(run(shared, &ask(proven)).await["why"], "not-allowed");

    let led = Led {
        room: ROOM.into(),
        owner_fp: owner_fingerprint(&w.person.pk).unwrap(),
        lead: lead.pk.clone(),
    };
    let now = crate::store::now_ms();
    assert!(start_of(&args, now, Some(&led)).is_ok());
    assert_eq!(start_of(&args, now, None).err(), Some("invite"));
    let by_owner = w.args();
    assert_eq!(start_of(&by_owner, now, Some(&led)).err(), Some("invite"));
    let gate = Gate {
        signer: w.person.pk.clone(),
        folder: std::fs::canonicalize(w.work.path()).unwrap(),
        led: Some(led),
        told: Told::default(),
        handle: "fox".into(),
    };
    assert_eq!(gate.open(shared).await, Err("not-allowed"));

    grant(shared, "/", ROOM, now);
    assert_eq!(recent_folders(shared, Some(ROOM)), ["/"]);
    assert!(recent_folders(shared, Some("another")).is_empty());
}

#[tokio::test(flavor = "current_thread")]
async fn ending_an_agent_that_has_not_started_yet_keeps_it_from_starting() {
    let w = world().await;
    let shared = &w.daemon.shared;
    let key = seat_key(ROOM, "fox");
    let by = json!({ "at": crate::store::now_ms(), "lead": "x", "by": "y" });
    shared.store.put_receipt(LED, &key, &by).unwrap();
    assert!(led_open(shared, ROOM, "Fox"));
    let args = json!({ "handle": "fox" });
    let said = led_stop(shared, args.as_object().unwrap(), ROOM).await;
    assert_eq!(said["stopped"], "not-running");
    assert!(!led_open(shared, ROOM, "fox"));
    prune(shared, crate::store::now_ms());
    assert!(shared.store.doc(LED, &key).unwrap().is_some());
}

#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn a_join_that_fails_soon_is_the_answer_to_the_start() {
    let w = world().await;
    let shared = &w.daemon.shared;
    set(shared, true).await.unwrap();
    let bin = w.home.path().join("claude");
    crate::test_program::put_program(&bin, "#!/bin/sh\nexit 0\n");
    let go = start_of(&w.args(), crate::store::now_ms(), None).unwrap();
    let gate = Gate {
        signer: w.person.pk.clone(),
        folder: std::fs::canonicalize(w.work.path()).unwrap(),
        led: None,
        handle: "fox".into(),
        told: Told::default(),
    };
    let seen = gate.told.0.subscribe();
    let c = CmdParams {
        args: serde_json::from_value(json!({
            "code": go.code, "as": go.handle, "folder": gate.folder, "invite": go.invite,
            "harness": "claude", "relay": "http://127.0.0.1:9",
        }))
        .unwrap(),
        env: serde_json::from_value(json!({ "PATH": w.home.path() })).unwrap(),
        cwd: gate.folder.clone(),
        json: true,
        ..CmdParams::default()
    };
    spawn::from_other_computer(shared, &c, gate).await.unwrap();
    let why = failed_soon(seen).await.unwrap();
    assert!(why.contains("join failed"), "{why}");
    assert!(!identity_path(w.home.path(), ROOM, "fox").exists());
}

#[tokio::test(start_paused = true)]
async fn a_start_that_joins_or_still_waits_has_not_failed() {
    let told = Told::default();
    assert_eq!(failed_soon(told.0.subscribe()).await, None);
    told.joined();
    assert_eq!(failed_soon(told.0.subscribe()).await, None);
    let gone = Told::default().0.subscribe();
    assert!(failed_soon(gone).await.is_some());
}

#[tokio::test(flavor = "current_thread")]
async fn a_computer_whose_repository_already_has_that_name_says_it_is_taken() {
    let w = world().await;
    let shared = &w.daemon.shared;
    set(shared, true).await.unwrap();
    let work = std::fs::canonicalize(w.work.path()).unwrap();
    let who = ["-c", "user.email=a@b", "-c", "user.name=a"];
    let git = |args: &[&str]| {
        let mut git = std::process::Command::new("git");
        let said = git.arg("-C").arg(&work).args(who).args(args).status();
        assert!(said.unwrap().success(), "{args:?}");
    };
    git(&["init", "-q"]);
    git(&["commit", "-q", "--allow-empty", "-m", "init"]);
    git(&["branch", "kiwi/fox"]);
    let go = start_of(&w.args(), crate::store::now_ms(), None).unwrap();
    let gate = |folder: &std::path::Path| Gate {
        signer: w.person.pk.clone(),
        folder: folder.to_path_buf(),
        led: Some(Led {
            room: ROOM.into(),
            owner_fp: owner_fingerprint(&w.person.pk).unwrap(),
            lead: w.person.pk.clone(),
        }),
        handle: "fox".into(),
        told: Told::default(),
    };
    let folder = work.to_string_lossy();
    let (why, said) = launch(shared, &go, &folder, gate(&work)).await.unwrap_err();
    assert_eq!(why, "taken");
    assert!(said.contains("'kiwi/fox' already exists"), "{said}");

    git(&["branch", "-D", "kiwi/fox"]);
    let theirs = w.home.path().join("agents").join(ROOM).join("fox");
    std::fs::create_dir_all(&theirs).unwrap();
    let (why, _) = launch(shared, &go, &folder, gate(&work)).await.unwrap_err();
    assert_eq!(why, "taken");
    assert_eq!(std::fs::read_dir(&theirs).unwrap().count(), 0);
}
