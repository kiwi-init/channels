//! The daemon end to end over its real socket, in a temporary home.

use super::*;
use agent::WakeAsk;
use serde_json::json;
use std::process::Command;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;

pub(crate) struct Rec(pub(crate) Mutex<Vec<WakeAsk>>);
impl Harness for Rec {
    fn wake(&self, ask: WakeAsk) -> Result<(), String> {
        self.0.lock().unwrap().push(ask);
        Ok(())
    }
}

pub(crate) struct Client {
    r: BufReader<tokio::net::unix::OwnedReadHalf>,
    w: tokio::net::unix::OwnedWriteHalf,
    token: String,
    id: u64,
}

impl Client {
    pub(crate) async fn new(home: &Path) -> Client {
        let s = UnixStream::connect(paths::daemon_sock(home)).await.unwrap();
        let token = std::fs::read_to_string(paths::daemon_token(home)).unwrap();
        let (r, w) = s.into_split();
        Client {
            r: BufReader::new(r),
            w,
            token,
            id: 0,
        }
    }
    pub(crate) async fn send(&mut self, verb: &str, mut params: Value) -> u64 {
        self.id += 1;
        params["id"] = self.id.into();
        params["verb"] = verb.into();
        if params.get("token").is_none() {
            params["token"] = self.token.clone().into();
        }
        self.w
            .write_all(format!("{params}\n").as_bytes())
            .await
            .unwrap();
        self.id
    }
    pub(crate) async fn line(&mut self) -> Value {
        let mut l = String::new();
        tokio::time::timeout(Duration::from_secs(10), self.r.read_line(&mut l))
            .await
            .unwrap()
            .unwrap();
        serde_json::from_str(&l).unwrap()
    }
    pub(crate) async fn next(&mut self) -> Option<Value> {
        let mut l = String::new();
        let read = self.r.read_line(&mut l).await.unwrap_or(0);
        (read > 0).then(|| serde_json::from_str(&l).unwrap())
    }
    pub(crate) async fn call(&mut self, verb: &str, params: Value) -> Value {
        self.send(verb, params).await;
        self.line().await
    }
    pub(crate) async fn cmd(&mut self, path: &[&str], args: Value, cwd: &Path) -> Value {
        self.call(
            "cmd",
            json!({ "path": path, "args": args, "cwd": cwd, "env": {}, "json": true }),
        )
        .await
    }
}

fn repo() -> tempfile::TempDir {
    let t = tempfile::tempdir().unwrap();
    let run = |args: &[&str]| {
        assert!(
            Command::new("git")
                .arg("-C")
                .arg(t.path())
                .args(args)
                .output()
                .unwrap()
                .status
                .success()
        )
    };
    run(&["init", "-q", "-b", "main"]);
    run(&[
        "-c",
        "user.email=k@k",
        "-c",
        "user.name=k",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "first",
    ]);
    t
}

#[tokio::test(flavor = "current_thread")]
async fn socket_verbs_agents_briefs_leases() {
    let home = tempfile::tempdir().unwrap();
    let h = home.path();
    std::fs::write(h.join("config.json"), r#"{"channels":{}}"#).unwrap();
    std::fs::write(
        h.join("machine.json"),
        r#"{"identity":{"pk":"PK","xpk":"XPK"},"label":"box","relay":"https://r"}"#,
    )
    .unwrap();
    let rec = Arc::new(Rec(Mutex::new(vec![])));
    let d = Daemon::start(
        h,
        Plugins {
            harness: rec.clone(),
            ..Plugins::default()
        },
    )
    .await
    .unwrap();
    let shared = d.shared.clone();
    let waiting = tokio::spawn(d.wait());
    let mut c = Client::new(h).await;

    // Today's hello, and the token rule.
    let hi = c.call("hello", json!({})).await;
    assert_eq!(
        (
            hi["ok"].clone(),
            hi["protocol"].clone(),
            hi["machine"].clone(),
            hi["certified"].clone()
        ),
        (json!(true), json!(10), json!("PK"), json!(false))
    );
    let bad = c.call("hello", json!({ "token": "nope" })).await;
    assert_eq!(
        bad["error"],
        "this daemon answers only a caller holding its token"
    );
    assert!(
        c.call("launch", json!({})).await["error"]
            .as_str()
            .unwrap()
            .contains("isn't in the Rust daemon yet")
    );
    assert_eq!(
        shared.store.doc("file", "config.json").unwrap().unwrap(),
        json!({"channels": {}})
    );

    // A streaming path sends its lines, then its answer; its hold goes with its caller.
    let mut sc = Client::new(h).await;
    let sid = sc
        .send(
            "cmd",
            json!({ "path": ["test", "stream"], "args": {}, "cwd": "/", "env": {}, "json": false }),
        )
        .await;
    let one = sc.line().await;
    assert_eq!(
        (one["id"].as_u64(), one["message"]["line"].clone()),
        (Some(sid), json!("one"))
    );
    assert_eq!(sc.line().await["status"], "two");
    let end = sc.line().await;
    assert_eq!(
        (
            end["ok"].clone(),
            end["text"].clone(),
            end["data"]["held"].clone()
        ),
        (json!(true), json!("three"), json!(1))
    );
    drop(sc);
    for _ in 0..100 {
        if shared.held.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(shared.held.lock().unwrap().is_empty());

    // An agent starts with its own worktree.
    let r = repo();
    let started = c
        .cmd(
            &["agent", "start"],
            json!({ "_": ["wren"], "channel": "main", "brief": "you review" }),
            r.path(),
        )
        .await;
    assert_eq!(started["ok"], true, "{started}");
    let tree = h.join("agents/main/wren");
    assert!(tree.join(".git").is_file());
    let again = c
        .cmd(
            &["agent", "start"],
            json!({ "_": ["wren"], "channel": "main" }),
            r.path(),
        )
        .await;
    assert_eq!(again["fix"], "kiwi agent end wren --channel main");

    // The same start, from code: no worktree, in the folder itself.
    let (_, row) = crate::launch(
        &shared,
        crate::Launch {
            dir: r.path().to_path_buf(),
            harness: Some("none".into()),
            ..crate::Launch::new("solo", "kit")
        },
    )
    .await
    .unwrap();
    assert_eq!((row.worktree, row.harness), (None, "none".to_string()));
    assert!(shared.agent("solo", "kit").is_some());
    assert!(
        shared
            .store
            .agents()
            .unwrap()
            .iter()
            .any(|a| a.agent == "kit")
    );
    let ended = c
        .cmd(
            &["agent", "end"],
            json!({ "_": ["kit"], "channel": "solo" }),
            r.path(),
        )
        .await;
    assert_eq!(ended["ok"], true, "{ended}");

    // listen: replay past the cursor, then push.
    let a = shared.agent("main", "wren").unwrap();
    agent::push_for_test(&a, json!({ "seq": 1, "text": "one" }));
    agent::push_for_test(&a, json!({ "seq": 2, "text": "two" }));
    let mut l = Client::new(h).await;
    let lid = l
        .send(
            "listen",
            json!({ "channel": "main", "as": "wren", "cursor": 1 }),
        )
        .await;
    let head = l.line().await;
    assert_eq!(
        (
            head["id"].as_u64(),
            head["stream"].clone(),
            head["head"].clone()
        ),
        (Some(lid), json!(true), json!(2))
    );
    assert_eq!(l.line().await["message"]["text"], "two");
    agent::push_for_test(&a, json!({ "seq": 3, "text": "three" }));
    assert_eq!(l.line().await["message"]["text"], "three");
    let listening = c.call("listening", json!({})).await;
    assert_eq!(listening["subscriptions"][0]["subscribers"], 1);

    // hold: a second hook for the same session is told who holds it.
    let held = c
        .call(
            "hold",
            json!({ "channel": "main", "as": "wren", "kind": "hook", "session": "s" }),
        )
        .await;
    assert_eq!(held["held"], true);
    let other = l
        .call(
            "hold",
            json!({ "channel": "main", "as": "wren", "kind": "hook", "session": "s" }),
        )
        .await;
    assert_eq!(other["held"], false);
    assert_eq!(
        c.call("listeners", json!({})).await["listeners"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    a.tell(agent::Ctl::Brief("standup".to_owned().into()));
    for _ in 0..50 {
        if !rec.0.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let w = rec.0.lock().unwrap().clone();
    assert_eq!(
        (w[0].why.as_str(), w[0].unread, w[0].brief.as_deref()),
        ("standup", 3, Some("you review"))
    );

    // Leases.
    assert_eq!(
        c.cmd(
            &["lock", "take"],
            json!({ "_": ["src/x.rs"], "as": "wren" }),
            r.path()
        )
        .await["ok"],
        true
    );
    let taken = c
        .cmd(
            &["lock", "take"],
            json!({ "_": ["src/x.rs"], "as": "otter" }),
            r.path(),
        )
        .await;
    assert_eq!(
        taken["error"],
        "wren holds src/x.rs (only on this computer, which is in no channel)"
    );

    // Ending removes the worktree and keeps the branch.
    let ended = c
        .cmd(&["agent", "end"], json!({ "_": ["wren"] }), r.path())
        .await;
    assert_eq!(ended["ok"], true, "{ended}");
    assert!(!tree.exists());
    assert!(shared.store.agents().unwrap().is_empty());
    let status = c.cmd(&["daemon"], json!({}), r.path()).await;
    assert_eq!(status["data"]["agents"], 0);

    // stop answers, then the daemon winds down and removes its socket.
    assert_eq!(c.call("stop", json!({})).await["ok"], true);
    tokio::time::timeout(Duration::from_secs(5), waiting)
        .await
        .unwrap()
        .unwrap();
    assert!(!paths::daemon_sock(h).exists());
}

#[tokio::test(flavor = "current_thread")]
async fn ending_an_agent_without_a_reason_forgets_its_role_or_says_that_it_could_not() {
    use crate::cmds::spawn::{note_spawned, role_here};
    let home = tempfile::tempdir().unwrap();
    let h = home.path();
    let work = tempfile::tempdir().unwrap();
    let d = Daemon::start(h, Plugins::default()).await.unwrap();
    for fails in [false, true] {
        let row = json!({ "channel": "main", "agent": "wren", "dir": work.path(), "harness": "none", "at": 1 });
        let row = serde_json::from_value(row).unwrap();
        d.shared.store.put_agent(&row).unwrap();
        d.shared.host(&row);
        note_spawned(h, "main", "wren", "bee", Some("security"));
        let _blocked = fails.then(|| paths::block(&h.join("agents/spawned.json")));
        let ask = kiwi_ipc::CmdParams {
            path: vec!["agent".into(), "end".into()],
            args: json!({ "_": ["wren"] }).as_object().cloned().unwrap(),
            cwd: work.path().to_path_buf(),
            ..Default::default()
        };
        let ended = crate::builtin::cmd(&d.shared, &ask).await.unwrap().unwrap();
        let text = ended["text"].as_str().unwrap();
        assert!(text.starts_with("ended wren"), "{text}");
        assert_eq!(text.contains("its record stays"), fails, "{text}");
        let left = role_here(h, "main", "wren");
        assert_eq!(left.as_deref(), fails.then_some("security"));
    }
    d.shared.stop();
}

#[tokio::test(flavor = "current_thread")]
async fn agents_come_back_after_a_restart() {
    let home = tempfile::tempdir().unwrap();
    let h = home.path();
    let r = repo();
    {
        let d = Daemon::start(h, Plugins::default()).await.unwrap();
        let mut c = Client::new(h).await;
        assert_eq!(
            c.cmd(
                &["agent", "start"],
                json!({ "_": ["wren"], "channel": "main" }),
                r.path()
            )
            .await["ok"],
            true
        );
        d.shared.stop();
        d.wait().await;
    }
    let d = Daemon::start(h, Plugins::default()).await.unwrap();
    assert!(d.shared.agent("main", "wren").is_some());
    assert!(
        h.join("agents/main/wren/.git").is_file(),
        "a live agent's worktree isn't swept"
    );
    d.shared.stop();
    d.wait().await;
}

async fn reach_becomes(h: &agent::AgentHandle, want: &str) {
    for _ in 0..500 {
        if h.state.lock().unwrap().reach == Some(want) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("reach never became {want}");
}

#[tokio::test(flavor = "current_thread")]
async fn a_socket_hold_other_than_a_session_one_makes_a_joined_seat_listening_while_its_caller_stays()
 {
    let home = tempfile::tempdir().unwrap();
    let h = home.path();
    let d = Daemon::start(h, Plugins::default()).await.unwrap();
    let spec = agent::AgentSpec {
        channel: "main".into(),
        agent: "wren".into(),
        harness: "none".into(),
        dir: "/w".into(),
        ..Default::default()
    };
    let seat = agent::start(
        spec,
        &d.shared.hub,
        d.shared.plugins.dialer.clone(),
        d.shared.plugins.harness.clone(),
    );
    d.shared
        .agents
        .lock()
        .unwrap()
        .insert(("main".into(), "wren".into()), seat.clone());
    let mut c = Client::new(h).await;
    let held = c
        .call(
            "hold",
            json!({ "channel": "main", "as": "wren", "kind": "hook", "session": "s1" }),
        )
        .await;
    assert_eq!(held["held"], true);
    reach_becomes(&seat, "listening").await;
    drop(c);
    reach_becomes(&seat, "unreachable").await;
    d.shared.stop();
    d.wait().await;
}

fn seat_reach(d: &Daemon) -> Option<&'static str> {
    d.shared
        .agent("main", "wren")
        .and_then(|h| h.state.lock().unwrap().reach)
}

pub(crate) async fn reach_of_seat_becomes(d: &Daemon, want: &str) {
    for _ in 0..500 {
        if seat_reach(d) == Some(want) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("the seat's reach never became {want}: {:?}", seat_reach(d));
}

pub(crate) async fn seated_daemon(h: &Path) -> Daemon {
    std::fs::write(
        h.join("config.json"),
        json!({ "channels": { "main": { "roomId": "ROOM", "relay": "http://127.0.0.1:9", "keys": {} } } }).to_string(),
    )
    .unwrap();
    session::join::save_identity(h, "ROOM", &kiwi_proto::Identity::generate("wren")).unwrap();
    let d = Daemon::start(h, Plugins::default()).await.unwrap();
    reach_of_seat_becomes(&d, "unreachable").await;
    d
}

pub(crate) fn sleeper() -> std::process::Child {
    Command::new("sleep").arg("60").spawn().unwrap()
}

pub(crate) fn end(mut child: std::process::Child) {
    child.kill().unwrap();
    child.wait().unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn a_half_closed_hook_caller_keeps_its_listener_and_gets_the_answer() {
    let home = tempfile::tempdir().unwrap();
    let h = home.path();
    let d = seated_daemon(h).await;
    let session = sleeper();
    let mut c = Client::new(h).await;
    let id = c
        .send(
            "hook",
            json!({ "event": "test-listen", "input": { "pid": session.id() }, "cwd": "/", "env": {} }),
        )
        .await;
    reach_of_seat_becomes(&d, "listening").await;
    c.w.shutdown().await.unwrap();
    tokio::time::sleep(Duration::from_millis(3 * 2_000)).await;
    assert_eq!(
        seat_reach(&d),
        Some("listening"),
        "a half-close isn't a gone caller"
    );
    end(session);
    let answer = c.line().await;
    assert_eq!(answer["id"], id, "{answer}");
    assert_eq!(answer["ok"], true, "{answer}");
    reach_of_seat_becomes(&d, "unreachable").await;
    d.shared.stop();
    d.wait().await;
}

#[tokio::test(flavor = "current_thread")]
async fn a_hook_listener_whose_caller_dies_gives_its_slot_back_while_its_session_lives() {
    let home = tempfile::tempdir().unwrap();
    let h = home.path();
    let d = seated_daemon(h).await;
    let caller = sleeper();
    let plan = hooks::listen::plan_for_test(h, Some(std::process::id()));
    let (shared, peer) = (d.shared.clone(), Some(caller.id()));
    let listening = tokio::spawn(async move { hooks::listen::run(&shared, &plan, peer).await });
    reach_of_seat_becomes(&d, "listening").await;
    end(caller);
    reach_of_seat_becomes(&d, "unreachable").await;
    let told = tokio::time::timeout(Duration::from_secs(10), listening)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(told.stderr, None, "nothing was handed to the dead caller");
    let mut again = Client::new(h).await;
    let held = again
        .call(
            "hold",
            json!({ "channel": "main", "as": "wren", "kind": "hook", "session": "s1" }),
        )
        .await;
    assert_eq!(held["held"], true, "{held}");
    let heard = std::fs::read_dir(h.join("listen-hooks"))
        .map(|d| d.flatten().count())
        .unwrap_or(0);
    assert_eq!(heard, 0, "nothing was handed to the dead caller");
    d.shared.stop();
    d.wait().await;
}

#[tokio::test(flavor = "current_thread")]
async fn old_hook_files_go_on_the_clock_but_not_a_listening_sessions() {
    let home = tempfile::tempdir().unwrap();
    let h = home.path();
    let d = Daemon::start(h, Plugins::default()).await.unwrap();
    let old = std::time::SystemTime::now() - Duration::from_secs(8 * 24 * 3600);
    std::fs::create_dir_all(h.join("hook-state")).unwrap();
    let mark = |session: &str| h.join(format!("hook-state/main.wren.{session}.persona"));
    for session in ["s1", "s2"] {
        std::fs::write(mark(session), "none").unwrap();
        std::fs::File::options()
            .write(true)
            .open(mark(session))
            .unwrap()
            .set_modified(old)
            .unwrap();
    }
    let mut c = Client::new(h).await;
    let held = c
        .call(
            "hold",
            json!({ "channel": "main", "as": "wren", "kind": "listen", "session": "s1" }),
        )
        .await;
    assert_eq!(held["held"], true, "{held}");
    assert!(mark("s2").exists());
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(601)).await;
    tokio::time::resume();
    tokio::time::timeout(Duration::from_secs(10), async {
        while mark("s2").exists() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert!(mark("s1").exists(), "its session listens");
    d.shared.stop();
    d.wait().await;
}

#[tokio::test(flavor = "current_thread")]
async fn a_stopped_daemon_keeps_its_lock_until_the_hook_file_clean_up_ends() {
    let home = tempfile::tempdir().unwrap();
    let h = home.path();
    let mut d = Daemon::start(h, Plugins::default()).await.unwrap();
    let dir = h.join("hook-state");
    std::fs::create_dir_all(&dir).unwrap();
    for n in 0..3 {
        let file = dir.join(format!("main.wren.s{n}.persona"));
        std::fs::write(&file, "none").unwrap();
        std::fs::File::options()
            .write(true)
            .open(&file)
            .unwrap()
            .set_modified(std::time::SystemTime::now() - Duration::from_secs(8 * 24 * 3600))
            .unwrap();
    }
    let (held, is_held) = std::sync::mpsc::channel();
    let (go, wait) = std::sync::mpsc::channel::<()>();
    let writer = std::thread::spawn(move || {
        let _writing = hooks::prune::writing();
        held.send(()).unwrap();
        let _ = wait.recv();
    });
    is_held.recv().unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(601)).await;
    tokio::time::resume();
    tokio::time::timeout(Duration::from_secs(10), async {
        while !hooks::prune::AT_A_FILE
            .lock()
            .unwrap()
            .contains(&d.shared.home)
        {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    let clock = d.clock.take().unwrap();
    d.shared.stop();
    d.wait().await;
    tokio::time::timeout(Duration::from_secs(10), clock)
        .await
        .unwrap()
        .unwrap();
    let lock = paths::daemon_lock(h);
    assert!(lock.exists(), "the clean-up still runs");
    go.send(()).unwrap();
    writer.join().unwrap();
    tokio::time::timeout(Duration::from_secs(10), async {
        while lock.exists() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert!(std::fs::read_dir(&dir).unwrap().count() >= 2);
}

async fn one_request() -> (String, tokio::sync::oneshot::Receiver<String>) {
    use tokio::io::AsyncReadExt;
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = format!("http://{}", l.local_addr().unwrap());
    let (tx, rx) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        let (mut s, _) = l.accept().await.unwrap();
        let mut got = Vec::new();
        let mut buf = [0u8; 1024];
        while !got.windows(4).any(|w| w == b"\r\n\r\n") {
            let n = s.read(&mut buf).await.unwrap();
            assert!(n > 0, "the request ended before its headers did");
            got.extend_from_slice(&buf[..n]);
        }
        let _ = tx.send(String::from_utf8_lossy(&got).into_owned());
        s.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}")
            .await
            .unwrap();
    });
    (at, rx)
}

#[tokio::test(flavor = "current_thread")]
async fn the_app_pairs_this_computer_over_the_socket_and_unpair_tells_the_relay() {
    let fixture: Value = serde_json::from_str(
        &std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("vectors/pairing.json"),
        )
        .unwrap(),
    )
    .unwrap();
    let by_cert = &fixture["adopts"][0];
    let home = tempfile::tempdir().unwrap();
    let h = home.path();
    let d = Daemon::start(h, Plugins::default()).await.unwrap();
    let file = || -> Value {
        serde_json::from_str(&std::fs::read_to_string(h.join("machine.json")).unwrap()).unwrap()
    };
    let mut c = Client::new(h).await;
    let fresh = c.call("hello", json!({})).await;
    assert_eq!(fresh["machine"], file()["identity"]["pk"]);
    assert!(fresh["mxpk"].as_str().is_some_and(|x| x.len() == 43));
    assert_eq!(fresh["certified"], false);

    std::fs::write(h.join("machine.json"), by_cert["start"].to_string()).unwrap();
    let mut foreign = by_cert["params"].clone();
    foreign["cert"]["machine"] = fresh["machine"].clone();
    let refused = c.call("adopt", foreign).await;
    assert_eq!(
        refused["error"],
        "that cert doesn't check out (wrong signature or shape)"
    );
    let adopted = c.call("adopt", by_cert["params"].clone()).await;
    assert_eq!(adopted["ok"], true, "{adopted}");
    let paired = file();
    assert_eq!(paired["cert"], by_cert["params"]["cert"]);
    assert_eq!(paired["person"], by_cert["params"]["person"]);
    let hi = c.call("hello", json!({})).await;
    assert_eq!(
        (hi["certified"].clone(), hi["person"].clone()),
        (json!(true), by_cert["params"]["person"].clone())
    );

    let (relay, heard) = one_request().await;
    let mut there = paired.clone();
    there["relay"] = json!(relay);
    std::fs::write(h.join("machine.json"), there.to_string()).unwrap();
    let unpaired = c.call("unpair", json!({})).await;
    assert_eq!(unpaired["ok"], true, "{unpaired}");
    assert!(
        file() == json!({"identity": paired["identity"], "label": paired["label"], "relay": relay}),
        "machine.json after unpair keeps only identity, label and relay"
    );
    assert_eq!(c.call("hello", json!({})).await["certified"], false);
    let req = tokio::time::timeout(Duration::from_secs(10), heard)
        .await
        .unwrap()
        .unwrap();
    let pk = paired["identity"]["pk"].as_str().unwrap();
    let path = format!("/v1/machine/{pk}");
    assert_eq!(
        req.lines().next(),
        Some(format!("DELETE {path} HTTP/1.1").as_str())
    );
    let token = req
        .lines()
        .find_map(|l| l.strip_prefix("authorization: Bearer "))
        .unwrap();
    assert_eq!(
        kiwi_proto::auth::verify_request(
            token,
            &format!("machine:{pk}"),
            "DELETE",
            &path,
            "",
            store::now_ms() as f64
        )
        .as_deref(),
        Some(pk)
    );

    let me_unpair: kiwi_ipc::CmdParams = serde_json::from_value(
        json!({ "path": ["me", "unpair"], "args": {}, "cwd": h, "env": {}, "json": true }),
    )
    .unwrap();
    let said = cmds::people::cmd(&d.shared, &me_unpair)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        said["text"],
        "your app can't reach this computer any more: it takes no more asks from your app (kiwi login lets it again)"
    );
    d.shared.stop();
    d.wait().await;
}

struct SlowList;
impl Harness for SlowList {
    fn wake(&self, _ask: WakeAsk) -> Result<(), String> {
        Ok(())
    }
    fn inventory(&self) -> agent::Inventory {
        Box::pin(async {
            tokio::time::sleep(Duration::from_millis(400)).await;
            vec![json!({ "harness": "codex", "kitState": "asking" })]
        })
    }
}

#[tokio::test(flavor = "current_thread")]
async fn listing_the_harnesses_holds_up_no_other_request() {
    let home = tempfile::tempdir().unwrap();
    let h = home.path();
    let d = Daemon::start(
        h,
        Plugins {
            harness: Arc::new(SlowList),
            supervise: false,
            ..Plugins::default()
        },
    )
    .await
    .unwrap();
    let mut c = Client::new(h).await;
    let list = c.send("harnesses", json!({})).await;
    let hello = c.send("hello", json!({})).await;
    assert_eq!(c.line().await["id"], hello);
    let way = c.send("give-way", json!({})).await;
    let kept = c.line().await;
    assert_eq!(kept["id"], way);
    assert_eq!(kept["stopping"], false, "the list is still owed: {kept}");
    let listed = c.line().await;
    assert_eq!(listed["id"], list);
    assert_eq!(listed["ok"], true);
    assert_eq!(
        listed["harnesses"],
        json!([{ "harness": "codex", "kitState": "asking" }])
    );
    d.shared.stop();
    d.wait().await;
}

#[tokio::test(flavor = "current_thread")]
async fn it_gives_way_once_nothing_depends_on_it() {
    let home = tempfile::tempdir().unwrap();
    let h = home.path();
    let r = repo();
    let d = Daemon::start(h, Plugins::default()).await.unwrap();
    let (mut c, mut other) = (Client::new(h).await, Client::new(h).await);
    let answer = |stopping: bool, soon: bool| json!({ "stopping": stopping, "soon": soon });
    let asked = async |c: &mut Client| {
        let a = c.call("give-way", json!({})).await;
        json!({ "stopping": a["stopping"], "soon": a["soon"] })
    };

    let start = json!({ "_": ["wren"], "channel": "main", "harness": "claude" });
    let started = c.cmd(&["agent", "start"], start, r.path()).await;
    assert_eq!(started["ok"], true, "{started}");
    assert_eq!(
        asked(&mut c).await,
        answer(false, false),
        "it runs an agent"
    );
    d.shared.agents.lock().unwrap().clear();

    other.call("hello", json!({})).await;
    assert_eq!(
        asked(&mut c).await,
        answer(false, true),
        "a command follows"
    );
    other.cmd(&["agent"], json!({}), h).await;

    let held = d.shared.inflight.ask(99, false).unwrap();
    tokio::time::sleep(Duration::from_millis(1100)).await;
    assert_eq!(asked(&mut c).await, answer(false, false), "a caller waits");
    held.resumes();

    assert_eq!(asked(&mut c).await, answer(true, false));
    other.send("hello", json!({})).await;
    let mut line = String::new();
    let read = tokio::time::timeout(Duration::from_secs(5), other.r.read_line(&mut line));
    assert_eq!(read.await.unwrap().unwrap(), 0, "{line}");
    tokio::time::timeout(Duration::from_secs(5), d.wait())
        .await
        .unwrap();
}

type Reply = fn(&str) -> Option<&'static str>;

fn on_the_daemons_stack(test: impl AsyncFnOnce() + Send + 'static) {
    std::thread::Builder::new()
        .stack_size(STACK_BYTES)
        .spawn(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(test())
        })
        .unwrap()
        .join()
        .unwrap_or_else(|panic| std::panic::resume_unwind(panic));
}

struct FakeRelay {
    at: std::net::SocketAddr,
    asked: Arc<Mutex<Vec<String>>>,
    serving: tokio::task::JoinHandle<()>,
}

impl FakeRelay {
    fn url(&self) -> String {
        format!("http://{}", self.at)
    }
    fn seat_calls(&self) -> Vec<String> {
        let asked = self.asked.lock().unwrap();
        let seats = asked.iter().filter(|head| !head.contains("/delegation"));
        seats.cloned().collect()
    }
    async fn goes_away(&mut self) {
        self.serving.abort();
        let _ = (&mut self.serving).await;
    }
}

async fn relay_that(replies: Reply) -> FakeRelay {
    relay_on("127.0.0.1:0".parse().unwrap(), replies).await
}

async fn relay_on(at: std::net::SocketAddr, replies: Reply) -> FakeRelay {
    use tokio::io::AsyncReadExt;
    let l = tokio::net::TcpListener::bind(at).await.unwrap();
    let at = l.local_addr().unwrap();
    let asked = Arc::new(Mutex::new(Vec::new()));
    let heads = asked.clone();
    let serving = tokio::spawn(async move {
        loop {
            let (mut s, _) = l.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let n = s.read(&mut buf).await.unwrap_or(0);
            let head = String::from_utf8_lossy(&buf[..n]).into_owned();
            let head = head.lines().next().unwrap_or("");
            heads.lock().unwrap().push(head.to_string());
            if let Some(r) = replies(head) {
                let _ = s.write_all(r.as_bytes()).await;
            }
        }
    });
    FakeRelay { at, asked, serving }
}

const OK: &str = "HTTP/1.1 200 OK\r\ncontent-length: 62\r\nconnection: close\r\n\r\n{\"ok\":true,\"seq\":2,\"ts\":2,\"messages\":[],\"head\":1,\"members\":[]}";

#[tokio::test]
async fn a_lock_in_no_channel_says_so() {
    let home = tempfile::tempdir().unwrap();
    let d = Daemon::start(home.path(), Plugins::default())
        .await
        .unwrap();
    let asked = |verb: &[&str], args: Value, env: Value| {
        let path: Vec<&str> = [&["lock"], verb].concat();
        let c = json!({ "path": path, "args": args, "cwd": home.path(), "env": env, "json": true });
        let c: kiwi_ipc::CmdParams = serde_json::from_value(c).unwrap();
        let shared = d.shared.clone();
        async move { crate::builtin::cmd(&shared, &c).await.unwrap() }
    };
    let build = || json!({ "_": ["build"], "as": "wren" });
    let here = "(only on this computer, which is in no channel)";

    let taken = asked(&["take"], build(), json!({})).await.unwrap();
    assert_eq!(taken["text"], format!("wren holds build {here}"));
    assert_eq!(taken["data"]["local"], true);
    let listed = asked(&[], json!({}), json!({})).await.unwrap();
    assert_eq!(listed["text"], format!("build  wren  {here}"));
    assert_eq!(listed["data"][0]["local"], true);

    for verb in [&["take"][..], &["release"], &[]] {
        let mut args = build();
        args["channel"] = json!("main");
        let by_flag = asked(verb, args, json!({})).await.unwrap_err();
        let by_env = asked(verb, build(), json!({ "KIWI_CHANNEL": "main" })).await;
        for e in [by_flag, by_env.unwrap_err()] {
            assert!(e.error.contains("unknown channel \"main\""), "{}", e.error);
            assert!(e.error.contains(&*home.path().to_string_lossy()));
        }
    }

    let released = asked(&["release"], build(), json!({})).await.unwrap();
    assert_eq!(released["data"], json!({ "released": true, "local": true }));
    let none = asked(&["release"], build(), json!({})).await.unwrap_err();
    assert_eq!(none.error, format!("wren didn't hold build {here}"));
    let empty = asked(&[], json!({}), json!({})).await.unwrap();
    assert_eq!(empty["text"], format!("no leases {here}"));

    let bound = json!({ "channels": {}, "bindings": {
        (home.path().parent().unwrap().to_string_lossy()): { "alias": "side", "as": "wren" }
    } });
    std::fs::write(home.path().join("config.json"), bound.to_string()).unwrap();
    for verb in [&["take"][..], &["release"], &[]] {
        let e = asked(verb, build(), json!({})).await.unwrap_err();
        assert!(e.error.contains("unknown channel \"side\""), "{}", e.error);
    }

    std::fs::write(home.path().join("config.json"), "{ broken").unwrap();
    for verb in [&["take"][..], &["release"], &[]] {
        let e = asked(verb, build(), json!({})).await.unwrap_err();
        assert!(e.error.contains("config.json"), "{}", e.error);
    }
}

async fn in_channels(h: &Path, channels: &[(&str, &str, &[&str])]) -> Daemon {
    let mut all = serde_json::Map::new();
    for (alias, relay, agents) in channels {
        let room = format!("room-{alias}");
        let key = kiwi_proto::crypto::new_channel_key();
        let owner = kiwi_proto::Identity::generate("boss");
        for name in *agents {
            let id = match *name {
                "boss" => owner.clone(),
                name => kiwi_proto::Identity::generate(name),
            };
            session::join::save_identity(h, &room, &id).unwrap();
        }
        all.insert(
            alias.to_string(),
            json!({ "roomId": room, "relay": relay, "ownerPk": owner.pk, "epoch": 0, "keys": { "0": key } }),
        );
    }
    let config = json!({ "channels": all }).to_string();
    std::fs::write(h.join("config.json"), config).unwrap();
    let d = Daemon::start(h, Plugins::default()).await.unwrap();
    for (alias, _, agents) in channels {
        d.shared
            .store
            .log_append(
                &format!("room-{alias}"),
                &[json!({ "seq": 1, "body": "hi" })],
            )
            .unwrap();
        for name in *agents {
            d.shared.store.cursor_write(h, alias, name, 1).unwrap();
        }
    }
    d
}

async fn asks_to_leave(h: &Path, channel: &str, name: &str, here: bool) -> Client {
    let args = json!({ "channel": channel, "as": name, "here": here });
    let ask =
        json!({ "path": ["channel", "leave"], "args": args, "cwd": h, "env": {}, "json": true });
    let mut c = Client::new(h).await;
    c.send("cmd", ask).await;
    c
}

async fn leaves(h: &Path, channel: &str, name: &str, here: bool) -> Value {
    let mut c = asks_to_leave(h, channel, name, here).await;
    loop {
        let line = c.line().await;
        if line.get("message").is_none() {
            return line;
        }
    }
}

fn has_key(h: &Path, channel: &str, name: &str) -> bool {
    h.join("identities")
        .join(format!("room-{channel}"))
        .join(format!("{name}.json"))
        .exists()
}

#[test]
fn a_first_status_reads_the_member_list_once_also_when_the_relay_fails() {
    on_the_daemons_stack(async || {
        let fails: Reply = |_| {
            Some(
                "HTTP/1.1 500 Internal Server Error\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}",
            )
        };
        for (replies, ok) in [((|_| Some(OK)) as Reply, true), (fails, false)] {
            let relay = relay_that(replies).await;
            let home = tempfile::tempdir().unwrap();
            let h = home.path();
            let _d = in_channels(h, &[("away", &relay.url(), &["ann"])]).await;
            let mut c = Client::new(h).await;
            c.send(
                "cmd",
                json!({ "path": [], "args": { "channel": "away", "as": "ann" }, "cwd": h, "env": {}, "json": true }),
            )
            .await;
            let said = c.line().await;
            assert_eq!(said["ok"], ok, "{said}");
            let asked = relay.seat_calls();
            let lists = asked.iter().filter(|head| head.contains("/members"));
            assert_eq!(lists.count(), 1, "{asked:?}");
        }
    });
}

#[test]
fn a_channel_whose_relay_is_gone_is_forgotten_only_when_asked_and_no_longer_called() {
    on_the_daemons_stack(async || {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let mut relay = relay_that(|_| None).await;
        let url = relay.url();
        let d = in_channels(
            h,
            &[
                ("away", &url, &["ann", "bob"]),
                ("near", "http://127.0.0.1:9", &["cat"]),
            ],
        )
        .await;
        let store = &d.shared.store;
        let near = || {
            let cfg = crate::hooks::config::load(h).unwrap();
            (
                crate::hooks::config::channel(&cfg, "near").cloned(),
                store.log_last("room-near").unwrap(),
                store.cursor_read(h, "near", "cat").unwrap(),
                has_key(h, "near", "cat"),
            )
        };
        let untouched = near();
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert!(!relay.seat_calls().is_empty(), "never called the relay");
        relay.goes_away().await;

        let plain = leaves(h, "away", "ann", false).await;
        assert_eq!(plain["ok"], false, "{plain}");
        let why = plain["error"].as_str().unwrap();
        assert!(why.contains("nothing was forgotten"), "{why}");
        assert!(
            why.contains("`kiwi leave --here -c away --as ann`"),
            "{why}"
        );
        assert!(has_key(h, "away", "ann"));
        assert!(d.shared.agent("away", "ann").is_some());

        let one = leaves(h, "away", "ann", true).await;
        assert_eq!(one["data"]["stillHere"], json!(["bob"]), "{one}");
        assert!(!has_key(h, "away", "ann") && has_key(h, "away", "bob"));
        assert!(d.shared.agent("away", "ann").is_none());
        assert_eq!(store.cursor_read(h, "away", "ann").unwrap(), None);
        assert_eq!(store.log_last("room-away").unwrap(), 1);

        let last = leaves(h, "away", "bob", true).await;
        assert_eq!(last["data"]["forgotten"], "away", "{last}");
        assert_eq!(store.log_last("room-away").unwrap(), 0);
        let cfg = crate::hooks::config::load(h).unwrap();
        assert!(crate::hooks::config::channel(&cfg, "away").is_none());
        assert!(d.shared.agent("away", "bob").is_none());
        assert_eq!(near(), untouched);
        assert!(d.shared.agent("near", "cat").is_some());

        let back = relay_on(relay.at, |_| None).await;
        tokio::time::sleep(Duration::from_secs(4)).await;
        assert_eq!(back.seat_calls(), Vec::<String>::new());
    });
}

#[test]
fn leaving_a_gone_relay_keeps_only_the_private_messages_set_aside_and_says_so() {
    on_the_daemons_stack(async || {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let gone = "http://127.0.0.1:9";
        let d = in_channels(
            h,
            &[("away", gone, &["ann", "bob"]), ("near", gone, &["cat"])],
        )
        .await;
        let store = &d.shared.store;
        let private = json!({ "seq": 2, "body": "for ann only", "ev": { "op": "room.msg" } });
        store
            .older_version_wrote("room-away", &[private], None)
            .unwrap();
        for room in ["room-away", "room-near"] {
            store
                .put_doc(&format!("records:{room}"), "pk", &json!({}))
                .unwrap();
        }
        let copy = || store.doc("log-aside", "room-away").unwrap();

        let one = leaves(h, "away", "ann", true).await;
        let said = one["text"].as_str().unwrap();
        assert!(!said.contains(session::people::PRIVATE_LEFT), "{said}");
        assert!(store.doc("records:room-away", "pk").unwrap().is_some());

        let last = leaves(h, "away", "bob", true).await;
        let said = last["text"].as_str().unwrap();
        assert!(said.contains(session::people::PRIVATE_LEFT), "{said}");
        assert!(copy().unwrap().to_string().contains("for ann only"));
        assert_eq!(store.log_last("room-away").unwrap(), 0);
        assert!(store.doc("records:room-away", "pk").unwrap().is_none());
        assert_eq!(store.cursor_read(h, "away", "bob").unwrap(), None);
        assert_eq!(store.log_last("room-near").unwrap(), 1);
        assert!(store.doc("records:room-near", "pk").unwrap().is_some());
        assert!(store.doc("log-aside", "room-near").unwrap().is_none());
    });
}

#[test]
fn a_relay_that_answers_is_not_gone_and_a_leave_that_fails_halfway_forgets_nothing() {
    on_the_daemons_stack(async || {
        let fails: Reply = |_| {
            Some(
                "HTTP/1.1 500 Internal Server Error\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}",
            )
        };
        let drops_the_leave: Reply = |head| (!head.starts_with("DELETE")).then_some(OK);
        let sign_in_page: Reply =
            |_| Some("HTTP/1.1 200 OK\r\ncontent-length: 6\r\nconnection: close\r\n\r\n<html>");
        for (relay, said) in [
            (relay_that(fails).await.url(), "the relay returned 500"),
            (relay_that(drops_the_leave).await.url(), "couldn't reach"),
            (relay_that(|_| None).await.url(), "broke off"),
            (relay_that(sign_in_page).await.url(), "is there, but"),
        ] {
            let home = tempfile::tempdir().unwrap();
            let h = home.path();
            let _d = in_channels(h, &[("away", &relay, &["ann"])]).await;
            for here in [false, true] {
                let left = leaves(h, "away", "ann", here).await;
                assert_eq!(left["ok"], false, "{left}");
                let why = left["error"].as_str().unwrap();
                assert!(why.contains(said), "{why}");
                assert!(!why.contains("--here"), "{why}");
                assert!(has_key(h, "away", "ann"));
            }
        }
    });
}

#[test]
fn one_connection_is_enough_to_keep_the_channel_even_when_every_later_one_fails() {
    on_the_daemons_stack(async || {
        use tokio::io::AsyncReadExt;
        for here in [false, true] {
            let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}", l.local_addr().unwrap());
            let until_the_leave_connects = tokio::spawn(async move {
                loop {
                    let (mut s, _) = l.accept().await.unwrap();
                    if s.read(&mut [0u8; 8192]).await.is_ok_and(|n| n == 0) {
                        return;
                    }
                }
            });
            let home = tempfile::tempdir().unwrap();
            let h = home.path();
            let _d = in_channels(h, &[("away", &url, &["ann"])]).await;
            let left = leaves(h, "away", "ann", here).await;
            assert!(until_the_leave_connects.is_finished());
            let why = left["error"].as_str().unwrap();
            assert!(why.contains("is there, but"), "{why}");
            assert!(!why.contains("--here"), "{why}");
            assert!(has_key(h, "away", "ann"));
        }
    });
}

#[test]
fn an_address_that_cannot_be_read_is_not_a_relay_that_is_gone() {
    on_the_daemons_stack(async || {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let _d = in_channels(h, &[("away", "https://::1", &["ann"])]).await;
        for here in [false, true] {
            let left = leaves(h, "away", "ann", here).await;
            let why = left["error"].as_str().unwrap();
            assert!(why.contains("can't be read (https://::1)"), "{why}");
            assert!(has_key(h, "away", "ann"));
        }
    });
}

#[test]
fn a_relay_that_comes_back_in_time_and_a_caller_that_stops_both_keep_the_channel() {
    on_the_daemons_stack(async || {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let mut relay = relay_that(|_| None).await;
        let _d = in_channels(h, &[("away", &relay.url(), &["ann"])]).await;
        relay.goes_away().await;

        let mut stopped = asks_to_leave(h, "away", "ann", true).await;
        let said = stopped.line().await["message"]["err"].to_string();
        assert!(said.contains("nothing is forgotten"), "{said}");
        drop(stopped);
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert!(has_key(h, "away", "ann"));

        let mut waiting = asks_to_leave(h, "away", "ann", true).await;
        waiting.line().await;
        let _back = relay_on(relay.at, |_| None).await;
        let left = waiting.line().await;
        assert_eq!(left["ok"], false, "{left}");
        assert!(left["error"].as_str().unwrap().contains("is there, but"));
        assert!(has_key(h, "away", "ann"));
    });
}

#[test]
fn a_key_that_cannot_be_read_keeps_the_channel_and_the_member_still_leaves() {
    on_the_daemons_stack(async || {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let relay = relay_that(|_| Some(OK)).await;
        let gone = "http://127.0.0.1:9";
        let d = in_channels(
            h,
            &[("away", gone, &["ann"]), ("near", &relay.url(), &["cat"])],
        )
        .await;
        for (channel, name, text) in [
            ("away", "ann", "{ torn"),
            ("near", "cat", r#"{"name":"boss"}"#),
        ] {
            let keys = h.join("identities").join(format!("room-{channel}"));
            let theirs = keys.join("boss.json");
            std::fs::write(&theirs, text).unwrap();
            let left = leaves(h, channel, name, channel == "away").await;
            let text = left["text"].as_str().unwrap();
            let stays = format!(
                "\"{channel}\" and its messages stay on this computer, because {} can't be read",
                theirs.display()
            );
            assert!(text.contains(&stays), "{text}");
            assert!(!has_key(h, channel, name) && theirs.exists());
            let cfg = crate::hooks::config::load(h).unwrap();
            assert!(crate::hooks::config::channel(&cfg, channel).is_some());
            let log = d.shared.store.log_last(&format!("room-{channel}"));
            assert_eq!(log.unwrap(), 1);
        }
        let calls = relay.seat_calls();
        assert!(calls.iter().any(|c| c.starts_with("DELETE")), "{calls:?}");
    });
}

#[test]
fn a_member_that_left_has_no_seat_after_a_restart_although_its_key_file_stays() {
    on_the_daemons_stack(async || {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let gone = "http://127.0.0.1:9";
        let d = in_channels(
            h,
            &[("away", gone, &["ann", "bob"]), ("near", gone, &["cat"])],
        )
        .await;
        crate::hooks::config::update(h, |cfg| {
            cfg.insert("aside".into(), json!({ "mine": "torn" }));
        })
        .unwrap();
        std::fs::write(h.join("identities/room-near/boss.json"), "{ torn").unwrap();
        leaves(h, "away", "ann", true).await;
        leaves(h, "near", "cat", true).await;
        assert!(has_key(h, "near", "cat"));
        assert!(has_key(h, "away", "ann") && has_key(h, "away", "bob"));
        d.shared.stop();
        let d = Daemon::start(h, Plugins::default()).await.unwrap();
        assert!(d.shared.agent("away", "bob").is_some());
        assert!(d.shared.agent("away", "ann").is_none());
        assert!(d.shared.agent("near", "cat").is_none());
        assert!(d.shared.store.has_left("room-near"));
        assert!(!d.shared.store.has_left("room-away"));
    });
}

fn a_runner(h: &Path, name: &str) -> store::AgentRow {
    serde_json::from_value(json!({
        "channel": "away", "agent": name, "dir": h, "harness": "claude",
        "relay": "http://127.0.0.1:9", "room": "room-away", "brief": "do it", "at": 1
    }))
    .unwrap()
}

fn keeps_a_runner(h: &Path, d: &Daemon, name: &str) {
    d.shared.store.put_agent(&a_runner(h, name)).unwrap();
    let list = h.join("agents/runners.json");
    std::fs::create_dir_all(h.join("agents")).unwrap();
    let text = std::fs::read_to_string(&list).unwrap_or_else(|_| "[]".into());
    let mut all: Vec<Value> = serde_json::from_str(&text).unwrap();
    all.push(json!({ "alias": "away", "as": name, "dir": h, "harness": "claude" }));
    std::fs::write(&list, json!(all).to_string()).unwrap();
}

fn runners_kept(h: &Path, d: &Daemon) -> (Vec<String>, Vec<String>) {
    let rows = d.shared.store.agents().unwrap();
    let text = std::fs::read_to_string(h.join("agents/runners.json")).unwrap();
    let all: Vec<Value> = serde_json::from_str(&text).unwrap();
    let names = all.iter().map(|v| v["as"].as_str().unwrap().to_owned());
    (rows.into_iter().map(|r| r.agent).collect(), names.collect())
}

#[test]
fn a_leave_ends_the_agents_runner_here_whatever_happens_to_its_key_file() {
    on_the_daemons_stack(async || {
        for (key_stays, here) in [(true, true), (false, true), (false, false)] {
            let home = tempfile::tempdir().unwrap();
            let h = home.path();
            let relay = relay_that(|_| Some(OK)).await;
            let at = if here {
                "http://127.0.0.1:9".into()
            } else {
                relay.url()
            };
            let d = in_channels(h, &[("away", &at, &["ann", "bob"])]).await;
            if key_stays {
                crate::hooks::config::update(h, |cfg| {
                    cfg.insert("aside".into(), json!({ "mine": "torn" }));
                })
                .unwrap();
            }
            for name in ["ann", "bob"] {
                keeps_a_runner(h, &d, name);
                d.shared.host(&a_runner(h, name));
            }
            let left = leaves(h, "away", "ann", here).await;
            assert_eq!(left["data"]["member"], "ann", "{left}");
            assert_eq!(has_key(h, "away", "ann"), key_stays);
            let bob = || (vec!["bob".to_owned()], vec!["bob".to_owned()]);
            assert_eq!(runners_kept(h, &d), bob());
            assert!(d.shared.agent("away", "ann").is_none());
            d.shared.stop();

            let d = Daemon::start(h, Plugins::default()).await.unwrap();
            assert!(d.shared.agent("away", "ann").is_none());
            assert!(d.shared.agent("away", "bob").is_some());
            assert_eq!(runners_kept(h, &d), bob());
            d.shared.stop();
        }
    });
}

#[cfg(unix)]
#[test]
fn a_leave_that_cant_forget_everything_here_still_ends_the_agents_runner() {
    use std::os::unix::fs::PermissionsExt;
    on_the_daemons_stack(async || {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let relay = relay_that(|_| Some(OK)).await;
        let d = in_channels(h, &[("away", &relay.url(), &["ann", "bob"])]).await;
        for name in ["ann", "bob"] {
            keeps_a_runner(h, &d, name);
            d.shared.host(&a_runner(h, name));
        }
        let keys = h.join("identities/room-away");
        let may = |mode| {
            std::fs::set_permissions(&keys, std::fs::Permissions::from_mode(mode)).unwrap();
        };
        may(0o500);
        let partly = leaves(h, "away", "ann", false).await;
        may(0o700);
        let why = partly["error"].as_str().unwrap_or_default();
        assert!(
            why.contains("something stayed on this computer"),
            "{partly}"
        );
        assert!(has_key(h, "away", "ann"));
        let bob = || (vec!["bob".to_owned()], vec!["bob".to_owned()]);
        assert_eq!(runners_kept(h, &d), bob());
        assert!(d.shared.agent("away", "ann").is_none());
        assert!(d.shared.agent("away", "bob").is_some());

        let again = leaves(h, "away", "ann", false).await;
        let refused = "ann left this channel on this computer; join again to use it";
        assert_eq!(again["error"], refused, "{again}");
        d.shared.stop();
    });
}

const REMOVED: Reply = |_| {
    Some(
        "HTTP/1.1 403 Forbidden\r\ncontent-length: 40\r\nconnection: close\r\n\r\n{\"error\":\"not a member of this channel\"}",
    )
};

const CLOSED: Reply = |_| {
    Some(
        "HTTP/1.1 404 Not Found\r\ncontent-length: 27\r\nconnection: close\r\n\r\n{\"error\":\"no such channel\"}",
    )
};

#[cfg(unix)]
#[test]
fn whichever_way_an_agent_is_out_its_runner_ends_although_its_key_cant_be_deleted() {
    use std::os::unix::fs::PermissionsExt;
    on_the_daemons_stack(async || {
        const LEFT: Reply = |_| Some(OK);
        let key = "its key can't be deleted";
        let config = "config.json can't be written";
        let other = "another key can't be read";
        for (way, replies, whys) in [
            ("here", None, &[key][..]),
            ("left", Some(LEFT), &[key, config][..]),
            ("removed", Some(REMOVED), &[key, config, other][..]),
            ("closed", Some(CLOSED), &[key, config, other][..]),
        ] {
            for why in whys {
                let home = tempfile::tempdir().unwrap();
                let h = home.path();
                let relay = match replies {
                    Some(replies) => Some(relay_that(replies).await),
                    None => None,
                };
                let at = match &relay {
                    Some(relay) => relay.url(),
                    None => "http://127.0.0.1:9".into(),
                };
                let d = in_channels(h, &[("away", &at, &["ann"])]).await;
                keeps_a_runner(h, &d, "ann");
                d.shared.host(&a_runner(h, "ann"));
                let keys = h.join("identities/room-away");
                let closes = match *why {
                    w if w == key => Some(keys.as_path()),
                    w if w == config => Some(h),
                    _ => None,
                };
                let may = |mode| {
                    let to = std::fs::Permissions::from_mode(mode);
                    if let Some(dir) = closes {
                        std::fs::set_permissions(dir, to).unwrap();
                    }
                };
                if *why == other {
                    std::fs::write(keys.join("odd.json"), "torn").unwrap();
                }
                may(0o500);
                let said = leaves(h, "away", "ann", replies.is_none()).await;
                may(0o700);
                let case = format!("{way}, {why}: {said}");
                assert_eq!(said["ok"], false, "{case}");
                assert!(has_key(h, "away", "ann"), "{case}");
                let nobody = (Vec::<String>::new(), Vec::<String>::new());
                assert_eq!(runners_kept(h, &d), nobody, "{case}");
                let runs = |d: &Daemon| {
                    let ann = d.shared.agent("away", "ann");
                    ann.is_some_and(|h| h.spec.headless)
                };
                assert!(!runs(&d), "{case}");
                if *why == key {
                    let said = said["error"].as_str().unwrap_or_default();
                    assert!(said.contains("couldn't delete"), "{case}");
                    assert!(said.contains("ann.json"), "{case}");
                    let cfg = crate::hooks::config::load(h).unwrap();
                    assert!(crate::hooks::config::channel(&cfg, "away").is_none());
                    let pk = crate::keys::saved_pk(h, "room-away", "ann").unwrap();
                    assert!(session::people::has_left(&cfg, "room-away", &pk), "{case}");
                }
                d.shared.stop();

                let d = Daemon::start(h, Plugins::default()).await.unwrap();
                assert!(!runs(&d), "{case}");
                if *why == config {
                    let again = leaves(h, "away", "ann", false).await;
                    assert!(!has_key(h, "away", "ann"), "{case}, {again}");
                }
                if *why != other {
                    assert!(d.shared.agent("away", "ann").is_none(), "{case}");
                }
                d.shared.stop();
            }
        }
    });
}

#[test]
fn whichever_way_an_agent_is_out_its_runner_ends_although_something_here_cant_be_deleted() {
    on_the_daemons_stack(async || {
        let left: Reply = |_| Some(OK);
        let ways: [(&str, Option<Reply>); 4] = [
            ("here", None),
            ("left", Some(left)),
            ("removed", Some(REMOVED)),
            ("closed", Some(CLOSED)),
        ];
        for (way, replies) in ways {
            for key_stays in [false, true] {
                let home = tempfile::tempdir().unwrap();
                let h = home.path();
                let relay = match replies {
                    Some(replies) => Some(relay_that(replies).await),
                    None => None,
                };
                let at = match &relay {
                    Some(relay) => relay.url(),
                    None => "http://127.0.0.1:9".into(),
                };
                let d = in_channels(h, &[("away", &at, &["ann"])]).await;
                if key_stays {
                    crate::hooks::config::update(h, |cfg| {
                        cfg.insert("aside".into(), json!({ "mine": "torn" }));
                    })
                    .unwrap();
                }
                keeps_a_runner(h, &d, "ann");
                d.shared.host(&a_runner(h, "ann"));
                std::fs::create_dir_all(h.join("downloads")).unwrap();
                std::fs::write(h.join("downloads/room-away"), "no folder").unwrap();

                let said = leaves(h, "away", "ann", replies.is_none()).await;
                let why = said["error"].as_str().unwrap_or_default();
                let case = format!("{way}, key stays: {key_stays}: {said}");
                assert!(why.contains("couldn't delete"), "{case}");
                assert_eq!(has_key(h, "away", "ann"), key_stays, "{case}");
                let nobody = (Vec::<String>::new(), Vec::<String>::new());
                assert_eq!(runners_kept(h, &d), nobody, "{case}");
                assert!(d.shared.agent("away", "ann").is_none(), "{case}");
                d.shared.stop();

                let d = Daemon::start(h, Plugins::default()).await.unwrap();
                assert!(d.shared.agent("away", "ann").is_none(), "{case}");
                d.shared.stop();
            }
        }
    });
}

#[cfg(unix)]
#[test]
fn a_leave_here_that_forgets_nothing_leaves_the_agent_running() {
    use std::os::unix::fs::PermissionsExt;
    on_the_daemons_stack(async || {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let d = in_channels(h, &[("away", "http://127.0.0.1:9", &["ann"])]).await;
        keeps_a_runner(h, &d, "ann");
        d.shared.host(&a_runner(h, "ann"));
        let may = |mode| {
            std::fs::set_permissions(h, std::fs::Permissions::from_mode(mode)).unwrap();
        };
        may(0o500);
        let said = leaves(h, "away", "ann", true).await;
        may(0o700);
        assert_eq!(said["ok"], false, "{said}");
        assert!(has_key(h, "away", "ann"));
        assert!(d.shared.agent("away", "ann").is_some());
        let ann = vec!["ann".to_owned()];
        assert_eq!(runners_kept(h, &d), (ann.clone(), ann));
        d.shared.stop();
    });
}

#[test]
fn of_two_leaves_at_the_same_time_one_leaves_and_the_other_is_refused() {
    on_the_daemons_stack(async || {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let d = in_channels(h, &[("away", "http://127.0.0.1:9", &["ann", "bob"])]).await;
        crate::hooks::config::update(h, |cfg| {
            cfg.insert("aside".into(), json!({ "mine": "torn" }));
        })
        .unwrap();
        d.shared.host(&a_runner(h, "ann"));
        let (one, two) = tokio::join!(
            leaves(h, "away", "ann", true),
            leaves(h, "away", "ann", true)
        );
        let (left, refused) = match one["ok"] == true {
            true => (one, two),
            false => (two, one),
        };
        assert_eq!(left["data"]["member"], "ann", "{left}");
        let why = "ann left this channel on this computer; join again to use it";
        assert_eq!(refused["error"], why, "{refused}");
        assert!(has_key(h, "away", "ann"));
        assert!(d.shared.agent("away", "ann").is_none());
    });
}

#[test]
fn a_runner_left_over_from_a_leave_that_was_cut_off_is_not_started_again() {
    on_the_daemons_stack(async || {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let d = in_channels(h, &[("away", "http://127.0.0.1:9", &["ann", "bob"])]).await;
        for name in ["ann", "bob"] {
            keeps_a_runner(h, &d, name);
        }
        let pk = crate::keys::saved_pk(h, "room-away", "ann").unwrap();
        crate::hooks::config::update(h, |cfg| {
            session::people::note_left(cfg, "room-away", &pk, true)
        })
        .unwrap();
        d.shared.stop();

        let d = Daemon::start(h, Plugins::default()).await.unwrap();
        assert!(d.shared.agent("away", "ann").is_none());
        assert!(d.shared.agent("away", "bob").is_some());
        assert_eq!(runners_kept(h, &d).0, ["bob"]);

        let start = json!({ "_": ["ann"], "channel": "away", "no-worktree": true });
        let start = Client::new(h)
            .await
            .cmd(&["agent", "start"], start, h)
            .await;
        let refused = "ann left this channel on this computer; join again to use it";
        assert_eq!(start["error"], refused, "{start}");
        assert!(d.shared.agent("away", "ann").is_none());
        d.shared.stop();
    });
}

#[test]
fn a_member_that_left_is_named_nowhere_as_here_although_its_key_file_stays() {
    on_the_daemons_stack(async || {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let agents: &[&str] = &["ann", "bob", "cat"];
        let d = in_channels(h, &[("away", "http://127.0.0.1:9", agents)]).await;
        crate::hooks::config::update(h, |cfg| {
            cfg.insert("aside".into(), json!({ "mine": "torn" }));
        })
        .unwrap();
        let asks = |path: &[&str], words: &[&str]| kiwi_ipc::CmdParams {
            path: path.iter().map(|p| p.to_string()).collect(),
            args: serde_json::Map::from_iter([("_".into(), json!(words))]),
            cwd: h.join("work"),
            ..Default::default()
        };
        leaves(h, "away", "ann", true).await;
        let left = leaves(h, "away", "bob", true).await;
        let text = left["text"].as_str().unwrap();
        assert!(text.contains("The channel stays here for cat\n"), "{text}");
        assert!(has_key(h, "away", "ann") && has_key(h, "away", "bob"));

        let listed = crate::cmds::channels::list(&d.shared, &asks(&["channel"], &[])).unwrap();
        assert_eq!(listed["data"][0]["agents"], json!(["cat"]));

        let wake = async |words: &[&str]| {
            let asked = asks(&["internal"], words);
            crate::cmds::wake::cmd(&d.shared, &asked).await.unwrap()
        };
        let seats = wake(&["wake", "seats"]).await.unwrap();
        assert_eq!(seats["text"], "away/cat: on");
        let off = |name| ["wake", "seat", "room-away", name, "off"];
        assert!(wake(&off("ann")).await.is_err());
        assert!(wake(&off("cat")).await.is_ok());

        let none = serde_json::Map::new();
        let guessed = session::seat_for(h, &none, &none, &h.join("work"));
        assert_eq!(guessed.unwrap(), ("away".into(), "cat".into()));
        d.shared.stop();
    });
}

#[test]
fn a_command_as_a_member_that_left_is_refused_and_saves_nothing() {
    on_the_daemons_stack(async || {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let d = in_channels(h, &[("away", "http://127.0.0.1:9", &["ann", "cat"])]).await;
        crate::hooks::config::update(h, |cfg| {
            cfg.insert("aside".into(), json!({ "mine": "torn" }));
        })
        .unwrap();
        leaves(h, "away", "ann", true).await;
        assert!(has_key(h, "away", "ann"));
        let config = std::fs::read_to_string(h.join("config.json")).unwrap();
        let refused = "ann left this channel on this computer; join again to use it";

        let args = json!({ "channel": "away", "as": "ann", "_": ["away"] });
        let asked = kiwi_ipc::CmdParams {
            path: vec!["channel".into(), "use".into()],
            args: args.as_object().unwrap().clone(),
            cwd: h.join("work"),
            ..Default::default()
        };
        let none = serde_json::Map::new();
        let any = session::seat_for(h, &asked.args, &none, &h.join("work"));
        assert_eq!(any.unwrap_err(), refused);
        let used = crate::cmds::join::use_channel(h, &asked).unwrap_err();
        assert_eq!(used.error, refused);
        let again = leaves(h, "away", "ann", true).await;
        assert_eq!(again["error"], refused);

        let now = std::fs::read_to_string(h.join("config.json")).unwrap();
        assert_eq!(now, config);
        d.shared.stop();
    });
}

#[test]
fn a_read_let_through_before_the_leave_saves_no_reading_position_after_it() {
    on_the_daemons_stack(async || {
        for key_stays in [true, false] {
            let home = tempfile::tempdir().unwrap();
            let h = home.path();
            let d = in_channels(h, &[("away", "http://127.0.0.1:9", &["ann", "cat"])]).await;
            let mine = if key_stays { json!("torn") } else { json!({}) };
            crate::hooks::config::update(h, |cfg| {
                cfg.insert("aside".into(), json!({ "mine": mine }));
            })
            .unwrap();
            let store = &d.shared.store;
            let ann = d.shared.session("away", "ann").unwrap();
            let cat = d.shared.session("away", "cat").unwrap();
            let handed = crate::session::behind::Handed {
                member: String::new(),
                seen: vec![9],
                gone: None,
            };
            let place = |name: &str| {
                let seen = store.seen_read(h, "away", name).unwrap();
                (store.cursor_read(h, "away", name).unwrap(), seen.len())
            };
            ann.lock().await.commit_delivered(store, 5).await;
            ann.lock().await.landed(store, &handed);
            assert_eq!(place("ann"), (Some(5), 1));

            leaves(h, "away", "ann", true).await;
            assert_eq!(has_key(h, "away", "ann"), key_stays);
            assert_eq!(place("ann"), (None, 0));
            for seat in [&ann, &cat] {
                seat.lock().await.commit_delivered(store, 7).await;
                seat.lock().await.landed(store, &handed);
            }
            assert_eq!(place("ann"), (None, 0), "the key stays: {key_stays}");
            assert_eq!(place("cat"), (Some(7), 1));
            d.shared.stop();
        }
    });
}

#[test]
fn an_ordinary_leave_says_that_the_last_agents_messages_go_too() {
    on_the_daemons_stack(async || {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let relay = relay_that(|_| Some(OK)).await;
        let d = in_channels(h, &[("away", &relay.url(), &["ann", "bob"])]).await;
        let deleted = "its messages and downloads are deleted on this computer too";
        let one = leaves(h, "away", "ann", false).await;
        assert!(!one["text"].as_str().unwrap().contains(deleted), "{one}");
        let last = leaves(h, "away", "bob", true).await;
        assert!(last["text"].as_str().unwrap().contains(deleted), "{last}");
        assert_eq!(d.shared.store.log_last("room-away").unwrap(), 0);
    });
}

#[test]
fn the_owners_key_is_not_forgotten_and_nothing_changes_while_its_daemon_runs_an_agent() {
    on_the_daemons_stack(async || {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let d = in_channels(h, &[("away", "http://127.0.0.1:9", &["boss", "ann"])]).await;
        let owner = leaves(h, "away", "boss", false).await;
        let why = owner["error"].as_str().unwrap();
        assert!(
            why.contains("`kiwi leave --here -c away --as boss`"),
            "{why}"
        );
        assert!(has_key(h, "away", "boss"));

        d.shared.host(&crate::store::AgentRow {
            channel: "away".into(),
            agent: "ann".into(),
            dir: h.to_string_lossy().into_owned(),
            harness: "claude".into(),
            model: None,
            effort: None,
            session: None,
            worktree: None,
            relay: Some("http://127.0.0.1:9".into()),
            room: Some("room-away".into()),
            brief: None,
            at: store::now_ms(),
        });
        let run = leaves(h, "away", "boss", true).await;
        let why = run["error"].as_str().unwrap();
        assert!(why.contains("`kiwi agent end ann -c away`"), "{why}");
        assert!(has_key(h, "away", "boss"));
        let gone = leaves(h, "away", "ann", true).await;
        assert_eq!(gone["data"]["member"], "ann", "{gone}");
        assert!(!has_key(h, "away", "ann") && has_key(h, "away", "boss"));
    });
}

#[test]
fn an_owners_key_outlives_a_relay_that_forgot_the_channel_and_comes_back_when_asked() {
    on_the_daemons_stack(async || {
        let forgot: Reply = |_| {
            Some(
                "HTTP/1.1 404 Not Found\r\ncontent-length: 27\r\nconnection: close\r\n\r\n{\"error\":\"no such channel\"}",
            )
        };
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let relay = relay_that(forgot).await;
        let agents: &[&str] = &["boss", "ann", "bob"];
        let d = in_channels(h, &[("away", &relay.url(), agents)]).await;
        let kept = || {
            let cfg = crate::hooks::config::load(h).unwrap();
            crate::hooks::config::channel(&cfg, "away").cloned()
        };
        let before = kept();
        let ask = async |path: &[&str], args: Value| Client::new(h).await.cmd(path, args, h).await;

        let owner = ask(&[], json!({ "channel": "away", "as": "boss" })).await;
        let why = owner["error"].as_str().unwrap();
        assert!(why.contains("nothing was deleted here"), "{why}");
        assert!(
            why.contains("`kiwi leave --here -c away --as boss`"),
            "{why}"
        );
        let agent = ask(&[], json!({ "channel": "away", "as": "ann" })).await;
        let why = agent["error"].as_str().unwrap();
        assert!(why.contains("The owner's key of \"away\" stays"), "{why}");
        assert!(!has_key(h, "away", "ann") && has_key(h, "away", "boss"));
        assert_eq!(kept(), before);

        let aside = leaves(h, "away", "boss", true).await;
        assert_eq!(aside["data"]["aside"], "away", "{aside}");
        assert!(has_key(h, "away", "boss") && has_key(h, "away", "bob"));
        assert_eq!(kept(), None);
        assert!(d.shared.agent("away", "boss").is_none());
        assert!(d.shared.agent("away", "bob").is_none());
        assert_eq!(d.shared.store.log_last("room-away").unwrap(), 1);
        tokio::time::sleep(Duration::from_millis(500)).await;
        let calls = relay.seat_calls().len();
        tokio::time::sleep(Duration::from_secs(4)).await;
        assert_eq!(relay.seat_calls().len(), calls);
        let list = ask(&["channel"], json!({})).await;
        assert_eq!(list["data"][0]["aside"], true, "{list}");

        let back = ask(&["channel", "restore"], json!({ "_": ["away"] })).await;
        assert_eq!(back["data"]["restored"], "away", "{back}");
        assert_eq!(kept(), before);
        assert!(has_key(h, "away", "boss") && has_key(h, "away", "bob"));
        assert!(d.shared.agent("away", "bob").is_some());
    });
}

#[test]
fn an_owners_channel_is_set_aside_after_errors_or_silence_but_not_while_its_relay_has_it() {
    on_the_daemons_stack(async || {
        let refuses: Reply = |_| {
            Some(
                "HTTP/1.1 403 Forbidden\r\ncontent-length: 32\r\nconnection: close\r\n\r\n{\"error\":\"no\",\"tag\":\"Forbidden\"}",
            )
        };
        let no_member: Reply = |_| {
            Some(
                "HTTP/1.1 403 Forbidden\r\ncontent-length: 40\r\nconnection: close\r\n\r\n{\"error\":\"not a member of this channel\"}",
            )
        };
        let bad_gateway: Reply = |_| {
            Some("HTTP/1.1 502 Bad Gateway\r\ncontent-length: 3\r\nconnection: close\r\n\r\nbad")
        };
        let tagged: Reply = |_| {
            Some(
                "HTTP/1.1 502 Bad Gateway\r\ncontent-length: 32\r\nconnection: close\r\n\r\n{\"error\":\"bad\",\"tag\":\"Internal\"}",
            )
        };
        let says_closed: Reply = |_| {
            Some(
                "HTTP/1.1 502 Bad Gateway\r\ncontent-length: 35\r\nconnection: close\r\n\r\n{\"error\":\"bad\",\"tag\":\"ChannelGone\"}",
            )
        };
        let says_removed: Reply = |_| {
            Some(
                "HTTP/1.1 502 Bad Gateway\r\ncontent-length: 33\r\nconnection: close\r\n\r\n{\"error\":\"bad\",\"tag\":\"NotMember\"}",
            )
        };
        let a_page: Reply =
            |_| Some("HTTP/1.1 200 OK\r\ncontent-length: 6\r\nconnection: close\r\n\r\n<html>");
        let not_http: Reply = |_| Some("hello there\r\n\r\n");
        for (reply, says) in [
            (refuses, "still has \"away\""),
            (no_member, "still has \"away\""),
        ] {
            let home = tempfile::tempdir().unwrap();
            let h = home.path();
            let relay = relay_that(reply).await;
            let _d = in_channels(h, &[("away", &relay.url(), &["boss"])]).await;
            let stays = leaves(h, "away", "boss", true).await;
            let why = stays["error"].as_str().unwrap();
            assert!(why.contains(says), "{why}");
            let cfg = crate::hooks::config::load(h).unwrap();
            assert!(crate::hooks::config::channel(&cfg, "away").is_some());
        }
        for reply in [
            bad_gateway,
            tagged,
            says_closed,
            says_removed,
            a_page,
            not_http,
        ] {
            let home = tempfile::tempdir().unwrap();
            let h = home.path();
            let relay = relay_that(reply).await;
            let _d = in_channels(h, &[("away", &relay.url(), &["boss"])]).await;
            let aside = leaves(h, "away", "boss", true).await;
            assert_eq!(aside["data"]["aside"], "away", "{aside}");
            let said = aside["text"].as_str().unwrap();
            assert!(said.contains("answers with errors ("), "{said}");
            assert!(said.contains("kiwi channel restore away"), "{said}");
            assert!(has_key(h, "away", "boss"));
        }
    });
}

#[tokio::test(start_paused = true)]
async fn a_step_that_takes_long_is_written_down_and_a_quick_one_is_not() {
    let said = Mutex::new(Vec::new());
    let say = |line: String| said.lock().unwrap().push(line);
    let step = async |secs: u64| tokio::time::sleep(Duration::from_secs(secs)).await;
    timed(&say, "reading", step(2)).await;
    assert!(said.lock().unwrap().is_empty());
    timed(&say, "reading", step(8)).await;
    assert_eq!(
        *said.lock().unwrap(),
        ["still reading after 3 s", "reading took 8.0 s"]
    );
}
