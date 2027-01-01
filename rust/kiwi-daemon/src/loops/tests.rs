#![cfg_attr(not(unix), allow(unused_imports, dead_code))]

use super::*;
use crate::{Daemon, Plugins};
use serde_json::json;

fn params(path: &[&str], args: Value, cwd: &Path) -> CmdParams {
    CmdParams {
        path: path.iter().map(|s| (*s).to_string()).collect(),
        args: args.as_object().cloned().unwrap_or_default(),
        cwd: cwd.to_path_buf(),
        // The harness comes from the caller's PATH: a stand-in claude beside the project.
        env: cwd
            .parent()
            .map(|up| {
                let mut env = Map::new();
                env.insert(
                    "PATH".into(),
                    Value::String(up.join("bin").to_string_lossy().into_owned()),
                );
                env
            })
            .unwrap_or_default(),
        json: true,
        stream: false,
    }
}

fn setup(home: &Path, dir: &Path) {
    // A claude that sits there like a session, so a test doesn't need Claude Code installed.
    let bin = dir.parent().unwrap().join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    #[cfg(unix)]
    crate::test_program::put_program(&bin.join("claude"), "#!/bin/sh\nexec sleep 60\n");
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

// Loops run their harness in a tmux pane: unix only.
#[cfg(unix)]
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

    let looping = params(&["agent", "loop"], json!({}), &proj);
    let second = prepare(&d.shared, &looping).await.unwrap().unwrap();
    let started = cmd(&d.shared, &looping).await.unwrap();
    assert_eq!(started["data"]["harness"], "claude");
    let hold = hold_of(&home).expect("the seat is held");
    assert_eq!(hold["holder"]["pid"], json!(std::process::id()));
    assert!(d.shared.loops.is_running("main", "fox"));

    let again = match start(&d.shared, second).await {
        Ok(_) => panic!("a second loop for the seat started"),
        Err(e) => e,
    };
    assert!(again.error.contains("is looping already"));

    assert!(d.shared.loops.stop("main", "fox"));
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

#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn two_starts_for_one_seat_refuse_exactly_one() {
    let tmp = tempfile::tempdir().unwrap();
    let (home, proj) = (tmp.path().join("home"), tmp.path().join("proj"));
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&proj).unwrap();
    setup(&home, &proj);
    let d = Daemon::start(&home, Plugins::default()).await.unwrap();
    let p = params(&["agent", "loop"], json!({}), &proj);
    let one = prepare(&d.shared, &p).await.unwrap().unwrap();
    let two = prepare(&d.shared, &p).await.unwrap().unwrap();
    let (a, b) = tokio::join!(start(&d.shared, one), start(&d.shared, two));
    let refusals: Vec<String> = [a, b]
        .into_iter()
        .filter_map(|r| r.err().map(|e| e.error))
        .collect();
    assert_eq!(refusals.len(), 1, "{refusals:?}");
    assert!(
        refusals[0].contains("is looping already"),
        "{}",
        refusals[0]
    );
    assert!(hold_of(&home).is_some(), "the started loop holds the seat");
    assert!(d.shared.loops.stop("main", "fox"));
    for _ in 0..100 {
        if !d.shared.loops.is_running("main", "fox") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(!d.shared.loops.is_running("main", "fox"));
    assert!(hold_of(&home).is_none(), "the hold is given back");
}

#[cfg(unix)]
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

#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn a_headless_agent_gets_no_second_session() {
    let tmp = tempfile::tempdir().unwrap();
    let (home, proj) = (tmp.path().join("home"), tmp.path().join("proj"));
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&proj).unwrap();
    setup(&home, &proj);
    config::update(&home, |cfg| {
        let dir = proj.to_string_lossy().into_owned();
        let seat = json!({
            "alias": "main", "as": "fox", "harness": "claude", "runner": true, "at": config::now_ms(),
            "hold": { "key": "k", "at": 1, "holder": { "pid": 999_999_999, "started": "gone" } }
        });
        config::store(cfg, &dir, vec![seat.as_object().unwrap().clone()]);
    })
    .unwrap();
    let d = Daemon::start(&home, Plugins::default()).await.unwrap();
    d.shared.host(&crate::store::AgentRow {
        channel: "main".into(),
        agent: "fox".into(),
        dir: proj.to_string_lossy().into_owned(),
        harness: "claude".into(),
        model: None,
        effort: None,
        session: Some("s1".into()),
        worktree: None,
        relay: None,
        room: None,
        brief: None,
        at: 1,
    });

    let up = params(&["channel", "up"], json!({ "since": "7d" }), &proj);
    let back = crate::cmds::up::cmd(&d.shared, &up).await.unwrap().unwrap();
    let seats = back["data"]["seats"].as_array().unwrap();
    assert_eq!(seats.len(), 1, "{seats:?}");
    assert_eq!(seats[0]["result"], "running", "{seats:?}");

    let err = cmd(&d.shared, &params(&["agent", "loop"], json!({}), &proj))
        .await
        .unwrap_err();
    assert!(err.error.contains("is a headless agent"), "{}", err.error);
    assert!(!d.shared.loops.is_running("main", "fox"));
}

mod driver {
    use super::super::driver::type_first_for_test;
    use super::super::driver::*;
    use super::super::recipe::*;
    use super::super::{LoopSeat, Said, Stop};
    use kiwi_core::loop_work::Work;
    use kiwi_harness::process::Sig;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicBool, Ordering};

    struct Fake {
        screens: Mutex<Vec<String>>,
        bracketed: Option<bool>,
        typed: Mutex<Vec<String>>,
        alive: AtomicBool,
    }

    impl Child for Fake {
        fn pid(&self) -> u32 {
            4242
        }
        fn alive(&self) -> bool {
            self.alive.load(Ordering::SeqCst)
        }
        fn screen(&self) -> Option<String> {
            let mut s = self.screens.lock().unwrap();
            Some(if s.len() > 1 {
                s.remove(0)
            } else {
                s[0].clone()
            })
        }
        fn bracketed(&self) -> Option<bool> {
            self.bracketed
        }
        fn type_text(&self, text: &str) -> bool {
            self.typed.lock().unwrap().push(text.to_string());
            true
        }
        fn stop(&self, _sig: Sig, _grace: std::time::Duration) {
            self.alive.store(false, Ordering::SeqCst);
        }
    }

    struct Typed;
    impl Recipe for Typed {
        fn harness(&self) -> &'static str {
            "kimi"
        }
        fn label(&self) -> &'static str {
            "Typed"
        }
        fn program(&self) -> &'static str {
            "typed"
        }
        fn takes_effort(&self) -> bool {
            false
        }
        fn takes_model(&self) -> bool {
            true
        }
        fn argv(&self, l: &Launch) -> Vec<String> {
            vec![l.bin.to_string()]
        }
        fn screen(&self, text: &str) -> Option<Screen> {
            Some(if text.contains("trust?") {
                Screen::Trust
            } else if text.contains("ready") {
                Screen::Ready
            } else {
                Screen::Starting
            })
        }
        fn started(&self, _: u32, _: i64, _: &str) -> Option<Started> {
            None
        }
    }

    fn seat() -> LoopSeat {
        LoopSeat {
            alias: "main".into(),
            me: "fox".into(),
            dir: "/w".into(),
            harness: "claude".into(),
            model: None,
            effort: None,
            token: "t".into(),
            bin: "/bin/claude".into(),
            env: [
                ("PATH", "/bin"),
                ("KIWI_SEAT_TOKEN", "secret"),
                ("KIWI_CHANNEL", "other"),
                ("CLAUDECODE", "1"),
                ("KIWI_HARNESS", "x"),
                ("HOME", "/h"),
            ]
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect(),
        }
    }

    #[test]
    fn each_session_lost_in_a_row_doubles_the_wait_up_to_an_hour() {
        let waits: Vec<u64> = (1..=9).map(|n| lost_pause(n).as_secs()).collect();
        assert_eq!(waits, [30, 60, 120, 240, 480, 960, 1920, 3600, 3600]);
        assert_eq!(lost_pause(u32::MAX).as_secs(), 3600);
    }

    #[test]
    fn a_session_that_exits_before_it_is_found_backs_off_like_one_that_never_shows() {
        let stop = Stop::default();
        let (exited, silent) = (never_bound(true, &stop), never_bound(false, &stop));
        assert_eq!(exited, Ended::Unbound { exited: true });
        assert_eq!(silent, Ended::Unbound { exited: false });
        let mut lost = 0;
        let mut wait_after = |ended: &Ended| {
            lost = lost_in_a_row(lost, ended);
            (lost > 0).then(|| lost_pause(lost).as_secs())
        };
        assert_eq!(wait_after(&exited), Some(30));
        assert_eq!(wait_after(&exited), Some(60));
        assert_eq!(wait_after(&silent), Some(120));
        assert_eq!(wait_after(&exited), Some(240));
        assert_eq!(wait_after(&Ended::Own { lived_ms: 35_000 }), None);
        assert_eq!(wait_after(&exited), Some(30));
        stop.ask();
        assert_eq!(never_bound(true, &stop), Ended::Stopped);
        assert_eq!(never_bound(false, &stop), Ended::Stopped);
    }

    #[test]
    fn a_session_starts_with_the_callers_env_minus_other_sessions() {
        let env = session_env(&seat(), &Work::Coding { task: 5 });
        let get = |k: &str| env.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
        assert_eq!(get("PATH"), Some("/bin"));
        assert_eq!(get("HOME"), Some("/h"));
        assert_eq!(
            get("KIWI_SEAT_TOKEN"),
            None,
            "the token stays with the loop"
        );
        assert_eq!(get("CLAUDECODE"), None);
        assert_eq!(get("KIWI_HARNESS"), None);
        assert_eq!(get("KIWI_CHANNEL"), Some("main"));
        assert_eq!(get("KIWI_AS"), Some("fox"));
        assert_eq!(get("KIWI_LOOP"), Some("1"));
        assert_eq!(get("KIWI_LOOP_TASK"), Some("5"));
        let env = session_env(&seat(), &Work::Answering);
        assert!(env.iter().all(|(k, _)| k != "KIWI_LOOP_TASK"));
    }

    #[test]
    fn the_fresh_ask_is_read_from_the_same_file_as_typescript() {
        let tmp = tempfile::tempdir().unwrap();
        let file = fresh_file(tmp.path(), "my chan", "fox");
        assert!(file.ends_with("fresh/my%20chan~fox.json"));
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, r#"{"task":7,"at":1000}"#).unwrap();
        assert_eq!(fresh_asked(tmp.path(), "my chan", "fox", 900), Some(7));
        assert_eq!(fresh_asked(tmp.path(), "my chan", "fox", 1001), None);
        assert_eq!(fresh_asked(tmp.path(), "other", "fox", 0), None);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_typed_first_prompt_waits_for_the_ready_screen_and_a_trust_answer() {
        let tmp = tempfile::tempdir().unwrap();
        let said = Said::new(tmp.path(), &seat());
        let stop = std::sync::Arc::new(Stop::default());
        let child = Fake {
            screens: Mutex::new(vec!["loading".into(), "trust? y/n".into(), "ready".into()]),
            bracketed: Some(true),
            typed: Mutex::new(Vec::new()),
            alive: AtomicBool::new(true),
        };
        assert!(type_first_for_test(&Typed, &child, "first prompt", &stop, &said).await);
        assert_eq!(
            *child.typed.lock().unwrap(),
            vec!["first prompt".to_string()]
        );
        let log = std::fs::read_to_string(said.path()).unwrap();
        assert!(
            log.contains("waiting for you to answer the trust prompt in this window (pid 4242)")
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_typed_first_prompt_gives_up_when_the_session_is_gone() {
        let tmp = tempfile::tempdir().unwrap();
        let said = Said::new(tmp.path(), &seat());
        let stop = std::sync::Arc::new(Stop::default());
        let child = Fake {
            screens: Mutex::new(vec!["loading".into()]),
            bracketed: Some(true),
            typed: Mutex::new(Vec::new()),
            alive: AtomicBool::new(false),
        };
        assert!(!type_first_for_test(&Typed, &child, "x", &stop, &said).await);
        assert!(child.typed.lock().unwrap().is_empty());
    }
}

#[cfg(unix)]
#[test]
fn a_loop_harness_in_its_install_place_off_path_is_found() {
    let tmp = tempfile::tempdir().unwrap();
    let local = tmp.path().join("home").join(".local").join("bin");
    std::fs::create_dir_all(&local).unwrap();
    let env = std::collections::BTreeMap::from([(
        "PATH".to_string(),
        tmp.path().join("empty").to_string_lossy().into_owned(),
    )]);
    let at = crate::harness_path::HarnessPath {
        daemon: String::new(),
        login: None,
        usual: vec![local.clone()],
    };
    for harness in ["claude", "gemini"] {
        let bin = local.join(harness);
        crate::test_program::put_program(&bin, "#!/bin/sh\n");
        let recipe = recipe::recipe_for(harness, &env, tmp.path()).unwrap();
        assert_eq!(
            super::driver::which_in(
                recipe.harness(),
                recipe.program(),
                env.get("PATH").map(String::as_str),
                &at
            ),
            Some(bin.to_string_lossy().into_owned())
        );
    }
}
