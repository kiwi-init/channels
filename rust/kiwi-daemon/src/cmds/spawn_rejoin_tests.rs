use super::*;
use crate::session::state::tests::{record, relay_with};
use crate::{Daemon, Plugins};
use kiwi_proto::Identity;
use std::os::unix::fs::PermissionsExt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const ROOM: &str = "ROOM";

async fn asked_of(from: &mut TcpStream) -> Vec<u8> {
    let mut asked = vec![];
    while !asked.ends_with(b"\r\n\r\n") {
        let Ok(byte) = from.read_u8().await else {
            return asked;
        };
        asked.push(byte);
    }
    let length = String::from_utf8_lossy(&asked)
        .to_ascii_lowercase()
        .lines()
        .find_map(|l| l.strip_prefix("content-length:")?.trim().parse().ok())
        .unwrap_or(0);
    let mut body = vec![0; length];
    let _ = from.read_exact(&mut body).await;
    asked.extend(body);
    asked
}

fn answer(status: &str, body: &Value) -> Vec<u8> {
    let body = body.to_string();
    format!(
        "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    )
    .into_bytes()
}

async fn lets_in(relay: String, info: Value, keys: Value, unread: Arc<AtomicBool>) -> String {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    tokio::spawn(async move {
        while let Ok((mut from, _)) = l.accept().await {
            let asked = asked_of(&mut from).await;
            let text = String::from_utf8_lossy(&asked).to_string();
            let path = text.split([' ', '?']).nth(1).unwrap_or_default();
            let said = match path.strip_prefix("/v1/rooms/ROOM").unwrap_or_default() {
                "/info" => answer("200 OK", &info),
                "/keys" => answer("200 OK", &keys),
                _ if unread.load(Ordering::SeqCst) => {
                    answer("403 Forbidden", &json!({ "error": "busy" }))
                }
                _ => {
                    let mut to = TcpStream::connect(relay.trim_start_matches("http://"))
                        .await
                        .unwrap();
                    to.write_all(&asked).await.unwrap();
                    let mut said = vec![];
                    to.read_to_end(&mut said).await.unwrap();
                    said
                }
            };
            let _ = from.write_all(&said).await;
        }
    });
    url
}

struct Seat {
    d: Daemon,
    task: SpawnTask,
    unread: Arc<AtomicBool>,
    _tmp: tempfile::TempDir,
}

impl Seat {
    async fn stopped_once() -> (Seat, i64) {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        let bin = tmp.path().join("claude");
        std::fs::write(&bin, "#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();

        let owner = Identity::generate("ash");
        let fox = Identity::generate("fox");
        let key = kiwi_proto::crypto::new_channel_key();
        j::save_identity(&home, ROOM, &fox).unwrap();
        let members = json!([record(&owner, &key, &owner), record(&owner, &key, &fox)]);
        let (relay, _) = relay_with(vec![], members).await;
        let signed = json!({ "room": ROOM, "xpk": owner.xpk, "v": 2 });
        let sig = owner.sign(signed.as_object().unwrap()).unwrap()["sig"].clone();
        let info = json!({ "ownerPk": owner.pk, "ownerXpk": owner.xpk, "ownerSig": sig });
        let sealed = kiwi_proto::crypto::seal_to(
            fox.xpk.as_ref().unwrap(),
            &key,
            &kiwi_proto::crypto::key_info(ROOM, 0),
        )
        .unwrap();
        let sig = owner
            .sign_text(&format!("kiwi-key\n{ROOM}\n0\n{}\n{sealed}", fox.pk))
            .unwrap();
        let wrapped = json!({ "box": sealed, "sig": sig }).to_string();
        let keys = json!({ "epoch": 0, "keys": { "0": wrapped } });
        let unread = Arc::new(AtomicBool::new(false));

        let task = SpawnTask {
            code: "code".into(),
            room_id: ROOM.into(),
            owner_fp: crate::session::info::owner_fingerprint(&owner.pk).unwrap(),
            relay: lets_in(relay, info, keys, unread.clone()).await,
            alias: Some("main".into()),
            handle: "fox".into(),
            nick: None,
            role: None,
            invite: None,
            dir: tmp.path().to_path_buf(),
            worktree: None,
            harness: "claude".into(),
            bin,
            model: None,
            effort: None,
            log_path: tmp.path().join("fox.log"),
            caller_env: Env::new(),
            gate: None,
            start: Default::default(),
        };
        let d = Daemon::start(&home, Plugins::default()).await.unwrap();
        let seat = Seat {
            d,
            task,
            unread,
            _tmp: tmp,
        };
        seat.spawn().await;
        seat.stop().await;
        let note = seat.note().await.expect("the stop is noted");
        (seat, note)
    }

    async fn spawn(&self) {
        run_spawned(self.d.shared.clone(), self.task.clone()).await;
        let log = std::fs::read_to_string(&self.task.log_path).unwrap_or_default();
        let hosted = self.d.shared.agent("main", "fox");
        assert!(hosted.is_some_and(|h| h.spec.harness != "none"), "{log}");
    }

    async fn spawn_while_the_channel_cannot_be_read(&self) {
        self.unread.store(true, Ordering::SeqCst);
        self.spawn().await;
        self.unread.store(false, Ordering::SeqCst);
        assert!(self.note_is_left_to_remove());
    }

    async fn stop(&self) {
        let args = json!({ "stop": true, "channel": "main", "as": "fox" });
        let c = CmdParams {
            path: vec!["run".into()],
            args: args.as_object().cloned().unwrap(),
            cwd: self.task.dir.clone(),
            ..CmdParams::default()
        };
        let said = Box::pin(crate::cmds::run::cmd(&self.d.shared, &c)).await;
        assert_eq!(said.unwrap()["data"]["stopped"], "stopped");
    }

    async fn note(&self) -> Option<i64> {
        let seat = self.d.shared.session("main", "fox").unwrap();
        let mut s = seat.lock().await;
        s.look_again();
        let view = s.state(&self.d.shared.store, now_ms()).await.unwrap();
        let note = view.state.facts.get(&kiwi_core::finished::ended_key("fox"));
        note.map(|f| f.seq)
    }

    fn note_is_left_to_remove(&self) -> bool {
        let list = self.d.shared.home.join("agents/uncleared.json");
        std::fs::read_to_string(list).is_ok_and(|text| text.contains("fox"))
    }

    fn relay_is_back(&self) {
        if let Some(h) = self.d.shared.agent("main", "fox") {
            h.state.lock().unwrap().link = "open";
        }
        crate::cmds::run::retry_uncleared(&self.d.shared);
    }

    async fn close(self) {
        self.d.shared.stop();
        self.d.wait().await;
    }
}

#[tokio::test(flavor = "current_thread")]
async fn a_rejoin_that_cannot_read_the_channel_removes_the_old_stop_note_later() {
    let (seat, old) = Seat::stopped_once().await;
    seat.spawn_while_the_channel_cannot_be_read().await;
    assert_eq!(seat.note().await, Some(old));

    seat.relay_is_back();
    let gone = async {
        while seat.note_is_left_to_remove() || seat.note().await.is_some() {
            seat.relay_is_back();
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(20), gone)
        .await
        .expect("the old note goes once the relay is back");
    seat.close().await;
}

#[tokio::test(flavor = "current_thread")]
async fn a_stop_after_such_a_rejoin_keeps_its_own_note() {
    let (seat, old) = Seat::stopped_once().await;
    seat.spawn_while_the_channel_cannot_be_read().await;

    let agent = seat.d.shared.agent("main", "fox").unwrap();
    agent.state.lock().unwrap().link = "open";
    crate::cmds::run::retry_uncleared(&seat.d.shared);
    seat.stop().await;
    assert!(!seat.note_is_left_to_remove());
    let new = seat.note().await.expect("the new stop is noted");
    assert!(new > old);

    seat.relay_is_back();
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(seat.note().await, Some(new));
    seat.close().await;
}

async fn stopped_while_joining(kept_before: bool) {
    use crate::session::join::tests::{ROOM, relay};
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join("home");
    std::fs::create_dir_all(&home).unwrap();
    let bin = tmp.path().join("claude");
    std::fs::write(&bin, "#!/bin/sh\nexit 0\n").unwrap();
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    let key_file = j::identity_path(&home, ROOM, "fork-1");
    if kept_before {
        j::save_identity(&home, ROOM, &Identity::generate("fork-1")).unwrap();
    }

    let owner = Identity::generate("owner");
    let channel_key = kiwi_proto::crypto::new_channel_key();
    let name = Some("fork-1");
    let invite =
        crate::invite::mint_invite(&owner, ROOM, name, Some("Fork"), None, now_ms()).unwrap();
    let nonce = j::peek_invite(&invite).unwrap().nonce;
    let (url, seen) = relay(owner.clone(), channel_key, nonce).await;
    let code = kiwi_proto::crypto::encode_join_code(&kiwi_proto::crypto::JoinCode {
        room_id: ROOM.into(),
        owner_fp: crate::session::info::owner_fingerprint(&owner.pk).unwrap(),
    })
    .unwrap();
    let asks = |path: &[&str], args: Value| CmdParams {
        path: path.iter().map(|p| p.to_string()).collect(),
        args: args.as_object().cloned().unwrap(),
        env: serde_json::from_value(json!({ "PATH": tmp.path() })).unwrap(),
        cwd: tmp.path().to_path_buf(),
        json: true,
        ..CmdParams::default()
    };

    let d = Daemon::start(&home, Plugins::default()).await.unwrap();
    let start = json!({
        "code": code, "as": "fork-1", "folder": tmp.path(), "invite": invite,
        "harness": "claude", "relay": url,
    });
    let said = from_app(&d.shared, &asks(&["agent", "spawn"], start), &code, None).await;
    let log = PathBuf::from(said.unwrap()["data"]["place"].as_str().unwrap());
    let until = async |done: &dyn Fn() -> bool| {
        let wait = async {
            while !done() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(20), wait)
            .await
            .expect("it gets there");
    };
    until(&|| {
        let seen = seen.lock().unwrap();
        seen.iter().any(|l| l.starts_with("POST"))
    })
    .await;

    let stop = asks(
        &["run"],
        json!({ "stop": true, "code": code, "as": "fork-1" }),
    );
    let said = Box::pin(crate::cmds::run::cmd(&d.shared, &stop)).await;
    assert_eq!(said.unwrap()["data"]["stopped"], "stopped");

    until(&|| std::fs::read_to_string(&log).is_ok_and(|l| l.contains("not started"))).await;
    until(&|| !d.shared.joining.call_off(ROOM, "fork-1", || ()).0).await;
    assert!(d.shared.agents.lock().unwrap().is_empty());
    assert!(!home.join("agents/runners.json").exists());
    assert_eq!(key_file.exists(), kept_before);
    assert!(
        Box::pin(crate::cmds::run::cmd(&d.shared, &stop))
            .await
            .is_err()
    );
    d.shared.stop();
    d.wait().await;
}

#[tokio::test(flavor = "current_thread")]
async fn a_stop_while_the_agent_is_still_joining_calls_the_start_off() {
    stopped_while_joining(false).await;
}

impl Seat {
    fn is_listed(&self) -> bool {
        let runners = self.d.shared.home.join("agents/runners.json");
        std::fs::read_to_string(runners).is_ok_and(|t| t.contains("fox"))
    }
}

#[tokio::test(flavor = "current_thread")]
async fn a_stop_that_cannot_read_the_channels_is_an_error_and_never_stopped() {
    let (mut seat, _) = Seat::stopped_once().await;
    let config = seat.d.shared.home.join("config.json");
    let kept = std::fs::read(&config).unwrap();
    std::fs::write(&config, "{").unwrap();
    seat.task.start = seat.d.shared.joining.begin(ROOM, "fox");
    let stop = async || crate::cmds::run::stop_in_room(&seat.d.shared, ROOM, "fox").await;
    let said = stop().await.map_err(|e| e.error);
    assert!(said.unwrap_err().contains("isn't valid JSON"));
    assert!(seat.task.start.is_called_off());

    std::fs::write(&config, kept).unwrap();
    seat.task.start = Default::default();
    seat.spawn().await;
    std::fs::write(&config, "{").unwrap();
    assert!(stop().await.is_err());
    assert!(seat.is_listed() && seat.d.shared.agent("main", "fox").is_some());
    seat.close().await;
}

#[tokio::test(flavor = "current_thread")]
async fn a_start_called_off_leaves_a_key_that_was_there_before_it() {
    stopped_while_joining(true).await;
}
