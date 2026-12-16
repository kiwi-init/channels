use super::*;
use crate::{Daemon, Plugins};
use serde_json::json;

fn params(path: &[&str], args: Value, cwd: &Path) -> CmdParams {
    CmdParams {
        path: path.iter().map(|s| (*s).to_string()).collect(),
        args: args.as_object().cloned().unwrap_or_default(),
        cwd: cwd.to_path_buf(),
        env: Map::new(),
        json: true,
        stream: false,
    }
}

fn setup(home: &Path, dir: &Path) {
    let room = "ab".repeat(16);
    std::fs::create_dir_all(home.join("identities").join(&room)).unwrap();
    std::fs::write(
        home.join("identities").join(&room).join("fox.json"),
        json!({ "name": "fox", "pk": "aa", "sk": "bb" }).to_string(),
    )
    .unwrap();
    std::fs::write(
        home.join("config.json"),
        json!({
            "channels": { "main": { "roomId": room, "relay": "http://127.0.0.1:9", "as": "fox" } },
            "bindings": { dir.to_string_lossy().to_string(): { "alias": "main", "as": "fox" } }
        })
        .to_string(),
    )
    .unwrap();
}

fn hold_of(home: &Path) -> Option<Value> {
    let cfg = config::load(home).unwrap();
    let b = cfg["bindings"]
        .as_object()
        .unwrap()
        .values()
        .next()
        .unwrap()
        .clone();
    b.get("hold").cloned()
}

#[tokio::test(flavor = "current_thread")]
async fn a_loop_takes_the_hold_and_gives_it_back() {
    let tmp = tempfile::tempdir().unwrap();
    let (home, proj) = (tmp.path().join("home"), tmp.path().join("proj"));
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&proj).unwrap();
    setup(&home, &proj);
    let d = Daemon::start(&home, Plugins::default()).await.unwrap();

    let bad = cmd(
        &d.shared,
        &params(&["agent", "loop"], json!({ "harness": "cursor" }), &proj),
    )
    .await
    .unwrap_err();
    assert!(bad.error.contains("the loop doesn't start cursor yet"));

    let started = cmd(&d.shared, &params(&["agent", "loop"], json!({}), &proj))
        .await
        .unwrap();
    assert_eq!(started["data"]["harness"], "claude");
    let hold = hold_of(&home).expect("the seat is held");
    assert_eq!(hold["holder"]["pid"], json!(std::process::id()));
    assert!(d.shared.loops.is_running("main", "fox"));

    let again = cmd(&d.shared, &params(&["agent", "loop"], json!({}), &proj))
        .await
        .unwrap_err();
    assert!(again.error.contains("is looping already"));

    let stopped = cmd(
        &d.shared,
        &params(&["agent", "loop"], json!({ "stop": true }), &proj),
    )
    .await
    .unwrap();
    assert_eq!(stopped["data"]["stopping"], true);
    for _ in 0..100 {
        if !d.shared.loops.is_running("main", "fox") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(!d.shared.loops.is_running("main", "fox"));
    assert!(hold_of(&home).is_none(), "the hold is given back");
    let log = std::fs::read_to_string(home.join("loops").join("main--fox.log")).unwrap();
    assert!(log.contains("kiwi loop: holding fox in main"));
    assert!(log.contains("kiwi loop: released fox in main"));

    let idle = cmd(
        &d.shared,
        &params(&["agent", "loop"], json!({ "stop": true }), &proj),
    )
    .await
    .unwrap();
    assert_eq!(idle["text"], "fox in main isn't looping");
}

#[tokio::test(flavor = "current_thread")]
async fn another_holder_keeps_the_seat() {
    let tmp = tempfile::tempdir().unwrap();
    let (home, proj) = (tmp.path().join("home"), tmp.path().join("proj"));
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&proj).unwrap();
    setup(&home, &proj);
    let d = Daemon::start(&home, Plugins::default()).await.unwrap();
    config::update(&home, |cfg| {
        seat_hold::hold(cfg, "main", "fox", "someone-else", 1, |_| false)
    })
    .unwrap();
    let err = cmd(&d.shared, &params(&["agent", "loop"], json!({}), &proj))
        .await
        .unwrap_err();
    assert_eq!(err.error, "fox in main is held by another loop");
    assert!(!d.shared.loops.is_running("main", "fox"));
}
