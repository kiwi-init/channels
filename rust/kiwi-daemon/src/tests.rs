//! The daemon end to end over its real socket, in a temporary home.

use super::*;
use agent::WakeAsk;
use serde_json::json;
use std::process::Command;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;

struct Rec(Mutex<Vec<WakeAsk>>);
impl Harness for Rec {
    fn wake(&self, ask: WakeAsk) -> Result<(), String> {
        self.0.lock().unwrap().push(ask);
        Ok(())
    }
}

struct Client {
    r: BufReader<tokio::net::unix::OwnedReadHalf>,
    w: tokio::net::unix::OwnedWriteHalf,
    token: String,
    id: u64,
}

impl Client {
    async fn new(home: &Path) -> Client {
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
    async fn send(&mut self, verb: &str, mut params: Value) -> u64 {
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
    async fn line(&mut self) -> Value {
        let mut l = String::new();
        tokio::time::timeout(Duration::from_secs(10), self.r.read_line(&mut l))
            .await
            .unwrap()
            .unwrap();
        serde_json::from_str(&l).unwrap()
    }
    async fn call(&mut self, verb: &str, params: Value) -> Value {
        self.send(verb, params).await;
        self.line().await
    }
    async fn cmd(&mut self, path: &[&str], args: Value, cwd: &Path) -> Value {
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
async fn socket_verbs_agents_schedules_leases() {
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

    // A schedule due now wakes the agent through the harness.
    let s = c
        .cmd(
            &["schedule", "add"],
            json!({ "_": ["standup"], "agent": "wren", "channel": "main", "in": 0 }),
            r.path(),
        )
        .await;
    assert_eq!(s["ok"], true, "{s}");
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
    assert!(
        shared.store.schedules().unwrap().is_empty(),
        "one-off dropped"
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
    assert_eq!(taken["error"], "wren holds src/x.rs");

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

async fn reach_of_seat_becomes(d: &Daemon, want: &str) {
    for _ in 0..500 {
        if seat_reach(d) == Some(want) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("the seat's reach never became {want}: {:?}", seat_reach(d));
}

async fn seated_daemon(h: &Path) -> Daemon {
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

fn sleeper() -> std::process::Child {
    Command::new("sleep").arg("60").spawn().unwrap()
}

fn end(mut child: std::process::Child) {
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
