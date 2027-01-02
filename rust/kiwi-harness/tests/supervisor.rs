//! End to end: the supervisor running the fake harness (`src/bin/fake.rs`) as real processes.
#![cfg(unix)]

use kiwi_harness::env::agent_env;
use kiwi_harness::process::alive;
use kiwi_harness::supervisor::{AgentState, Launch};
use kiwi_harness::{
    AgentEvent, Change, HarnessKind, Instructions, Knobs, Part, Reminder, Run, SessionSpec,
    SupEvent, Supervisor, Told,
};
use serde_json::Value;
use std::path::PathBuf;
use std::time::Duration;
use tokio::sync::mpsc::UnboundedReceiver;

const FAKE: &str = env!("CARGO_BIN_EXE_kiwi-fake-harness");

struct World {
    sup: Supervisor,
    rx: UnboundedReceiver<SupEvent>,
    dir: PathBuf,
    seen: Vec<SupEvent>,
    /// What is answered when somebody has to look whether a refused prompt was kept.
    kept: Option<bool>,
}

fn outside_env() -> impl Iterator<Item = (String, String)> {
    std::env::vars().filter(|(k, _)| !k.starts_with("KIWI_") && !k.starts_with("CHANNELS_"))
}

fn knobs() -> Knobs {
    Knobs {
        park_after: Some(Duration::from_millis(400)),
        stall: Duration::from_secs(30),
        grace: Duration::from_millis(500),
        quick_end: Duration::from_millis(50),
        backoff: Duration::from_millis(50),
        backoff_max: Duration::from_millis(200),
        tick: Duration::from_millis(20),
        ..Knobs::default()
    }
}

impl World {
    fn new(name: &str, knobs: Knobs) -> World {
        let dir =
            std::env::temp_dir().join(format!("kiwi-harness-e2e-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let (sup, rx) = Supervisor::start(knobs);
        World {
            sup,
            rx,
            dir,
            seen: Vec::new(),
            kept: Some(false),
        }
    }

    fn spec(&self, kind: HarnessKind, agent: &str) -> SessionSpec {
        let mut spec = SessionSpec::new(kind, FAKE, &self.dir, "");
        let log = self.log_path();
        spec.env = agent_env(
            outside_env(),
            &[("FAKE_LOG", log.to_str().unwrap()), ("KIWI_AS", agent)],
            None,
        );
        spec
    }

    fn add(&self, kind: HarnessKind, agent: &str, session: Option<&str>) {
        self.sup.add(
            agent,
            Launch::Headless(self.spec(kind, agent)),
            session.map(str::to_owned),
        );
    }

    fn instructions(&self, text: &str, standing: &str) {
        let now = Instructions {
            text: text.into(),
            standing: standing.into(),
            ..Instructions::default()
        };
        self.sup.instructions("wren", now);
    }

    fn log_path(&self) -> PathBuf {
        self.dir.join("fake.log")
    }

    /// What the fake harness logged.
    fn log(&self) -> Vec<Value> {
        std::fs::read_to_string(self.log_path())
            .unwrap_or_default()
            .lines()
            .filter_map(|l| serde_json::from_str(l).ok())
            .collect()
    }

    /// Waits for an event that matches, keeping everything seen on the way.
    async fn until(&mut self, what: &str, mut hit: impl FnMut(&SupEvent) -> bool) -> SupEvent {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        loop {
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            match tokio::time::timeout(left, self.rx.recv()).await {
                Ok(Some(e)) => {
                    self.seen.push(e.clone());
                    self.look(&e);
                    if hit(&e) {
                        return e;
                    }
                }
                _ => panic!("no {what} within 15 s; saw {:#?}", self.seen),
            }
        }
    }

    fn look(&self, e: &SupEvent) {
        if let (SupEvent::Refused { agent, refused }, Some(kept)) = (e, self.kept) {
            let session = self.seen.iter().rev().find_map(|e| match e {
                SupEvent::Session { session, .. } => session.clone(),
                _ => None,
            });
            let session = session.unwrap_or_default();
            self.sup.looked(agent, session, refused.at, kept);
        }
    }

    async fn answer(&mut self, agent: &str) -> AgentEvent {
        let agent = agent.to_owned();
        match self.until("turn end", |e| matches!(e, SupEvent::Agent { agent: a, event: AgentEvent::TurnEnd { .. } } if *a == agent)).await {
            SupEvent::Agent { event, .. } => event,
            _ => unreachable!(),
        }
    }

    async fn spawned(&mut self, agent: &str) -> (u32, Option<String>, bool) {
        let agent = agent.to_owned();
        match self
            .until(
                "spawn",
                |e| matches!(e, SupEvent::Spawned { agent: a, .. } if *a == agent),
            )
            .await
        {
            SupEvent::Spawned {
                pid,
                resume,
                shared,
                ..
            } => (pid, resume, shared),
            _ => unreachable!(),
        }
    }

    async fn parked(&mut self, agent: &str) -> Option<String> {
        let agent = agent.to_owned();
        match self
            .until(
                "park",
                |e| matches!(e, SupEvent::Parked { agent: a, .. } if *a == agent),
            )
            .await
        {
            SupEvent::Parked { session, .. } => session,
            _ => unreachable!(),
        }
    }

    fn run(&self) -> Run {
        let last = self.seen.iter().rev().find_map(|e| match e {
            SupEvent::Spawned { run, .. } | SupEvent::Reviving { run, .. } => Some(*run),
            _ => None,
        });
        last.unwrap_or_default()
    }

    fn remind(&self, agent: &str, reminder: Reminder) {
        self.sup.remind(agent, self.run(), reminder);
    }

    fn said(&self, agent: &str) -> Vec<String> {
        self.seen
            .iter()
            .filter_map(|e| match e {
                SupEvent::Agent {
                    agent: a,
                    event: AgentEvent::Text { text },
                } if a == agent => Some(text.clone()),
                _ => None,
            })
            .collect()
    }
}

async fn gone(pid: u32) -> bool {
    for _ in 0..100 {
        if !alive(pid) {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    false
}

fn ok(e: &AgentEvent) -> bool {
    matches!(e, AgentEvent::TurnEnd { ok: true, .. })
}

#[tokio::test(flavor = "multi_thread")]
async fn an_agent_has_no_process_until_work_comes_and_parks_when_idle_then_resumes_its_session() {
    let mut w = World::new("park", knobs());
    w.add(HarnessKind::Claude, "wren", None);
    let status = w.sup.status().await;
    assert_eq!((status[0].state, status[0].pid), (AgentState::Parked, None));

    w.sup.deliver("wren", "hello");
    let (pid, resume, shared) = w.spawned("wren").await;
    assert_eq!((resume, shared), (None, false));
    assert!(ok(&w.answer("wren").await));
    assert_eq!(w.said("wren"), ["echo: hello"]);
    let session = w.parked("wren").await.expect("the session is kept");
    assert_eq!(session, format!("c-{pid}"));
    assert!(gone(pid).await, "a parked agent's harness is gone");

    w.sup.deliver("wren", "again");
    let (pid2, resume, _) = w.spawned("wren").await;
    assert_eq!(resume.as_deref(), Some(session.as_str()));
    assert_ne!(pid, pid2);
    assert!(ok(&w.answer("wren").await));
    let spawns: Vec<Value> = w
        .log()
        .into_iter()
        .filter(|l| l["ev"] == "spawn")
        .map(|l| l["resume"].clone())
        .collect();
    assert_eq!(spawns, [Value::Null, Value::String(session)]);
}

#[tokio::test(flavor = "multi_thread")]
async fn messages_to_a_live_agent_go_to_the_same_process() {
    let mut w = World::new(
        "live",
        Knobs {
            park_after: None,
            ..knobs()
        },
    );
    w.add(HarnessKind::Claude, "wren", None);
    w.sup.deliver("wren", "one");
    let (pid, ..) = w.spawned("wren").await;
    w.answer("wren").await;
    w.sup.deliver("wren", "two");
    w.answer("wren").await;
    assert_eq!(w.said("wren"), ["echo: one", "echo: two"]);
    assert!(
        !w.seen
            .iter()
            .any(|e| matches!(e, SupEvent::Spawned { pid: p, .. } if *p != pid))
    );
    let status = w.sup.status().await;
    assert_eq!(
        (status[0].state, status[0].pid, status[0].owed),
        (AgentState::Live, Some(pid), 0)
    );
    w.sup.shutdown().await;
    assert!(gone(pid).await);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_harness_that_dies_mid_turn_is_revived_resuming_its_session_and_told_again() {
    let mut w = World::new("crash", knobs());
    w.add(HarnessKind::Claude, "wren", None);
    w.sup.deliver("wren", "warm up");
    w.answer("wren").await;
    w.sup.deliver("wren", "please #crash");
    w.until("exit", |e| {
        matches!(
            e,
            SupEvent::Agent {
                event: AgentEvent::Exit { code: Some(3), .. },
                ..
            }
        )
    })
    .await;
    let reviving = w
        .until("revive", |e| matches!(e, SupEvent::Reviving { .. }))
        .await;
    let SupEvent::Reviving { resume, .. } = reviving else {
        unreachable!()
    };
    let (_, resumed, _) = w.spawned("wren").await;
    assert_eq!(resumed, resume);
    assert!(resumed.is_some());
    assert!(ok(&w.answer("wren").await));
    let last = w.said("wren").pop().unwrap();
    assert!(
        last.contains("Kiwi restarted") && last.contains("please #crash"),
        "{last}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn work_a_harness_never_answered_before_it_exited_is_given_again() {
    let mut lost = Vec::new();
    for (kind, share_codex) in [
        (HarnessKind::Codex, true),
        (HarnessKind::Codex, false),
        (HarnessKind::Cursor, true),
        (HarnessKind::Pi, true),
    ] {
        for word in ["unheard", "crash"] {
            let mut w = World::new(
                &format!("{word}-{kind:?}-{share_codex}"),
                Knobs {
                    share_codex,
                    ..knobs()
                },
            );
            w.add(kind, "wren", None);
            w.instructions("INSTRUCTIONS\n\nBOARD A", "BOARD A");
            w.sup.deliver("wren", format!("start with #{word}"));
            w.sup.deliver("wren", "AND THIS");
            w.until("revive", |e| matches!(e, SupEvent::Reviving { .. }))
                .await;
            assert!(ok(&w.answer("wren").await));
            let again = w.said("wren").pop().unwrap();
            let whole = format!(
                "echo: INSTRUCTIONS\n\n{}\n\nstart with #{word}\n\nAND THIS",
                Knobs::default().revive_text
            );
            if again != whole || w.sup.status().await[0].owed != 0 {
                lost.push((kind, share_codex, word, again));
            }
        }
    }
    assert!(lost.is_empty(), "{lost:#?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn work_given_to_a_harness_that_never_started_its_session_is_given_again() {
    let mut lost = Vec::new();
    for (kind, share_codex, session) in [
        (HarnessKind::Claude, true, Some("dead-1")),
        (HarnessKind::Codex, true, Some("dead-1")),
        (HarnessKind::Codex, false, Some("dead-1")),
        (HarnessKind::Codex, true, None),
        (HarnessKind::Codex, false, None),
        (HarnessKind::Cursor, true, None),
    ] {
        let mut w = World::new(
            &format!("setup-{kind:?}-{share_codex}-{}", session.is_some()),
            Knobs {
                share_codex,
                park_after: None,
                ..knobs()
            },
        );
        let mut spec = w.spec(kind, "wren");
        if session.is_none() {
            let mark = w.dir.join("refused").to_str().unwrap().to_owned();
            spec.env.push(("FAKE_REFUSES_FIRST".into(), mark));
        }
        w.sup
            .add("wren", Launch::Headless(spec), session.map(str::to_owned));
        w.sup.deliver("wren", "UNIQUE");
        w.sup.deliver("wren", "AND THIS");
        let e = w
            .until("revive", |e| matches!(e, SupEvent::Reviving { .. }))
            .await;
        assert!(matches!(e, SupEvent::Reviving { resume: None, .. }));
        let told_of = |hit: fn(&SupEvent) -> bool| w.seen.iter().filter(|e| hit(e)).count();
        assert_eq!(told_of(|e| matches!(e, SupEvent::Unanswered { .. })), 1);
        let ended = |e: &SupEvent| matches!(e, SupEvent::Agent { event, .. } if matches!(event, AgentEvent::TurnEnd { .. }));
        assert_eq!(told_of(ended), 0, "{kind:?}");
        w.instructions("INSTRUCTIONS", "");
        assert!(ok(&w.answer("wren").await));
        w.sup.deliver("wren", "LAST");
        w.until("the last answer", |e| {
            matches!(e, SupEvent::Agent { event: AgentEvent::Text { text }, .. } if text.contains("LAST"))
        })
        .await;
        let said = w.said("wren").join("\n");
        let once = ["UNIQUE", "AND THIS", "INSTRUCTIONS"]
            .iter()
            .all(|what| said.matches(what).count() == 1);
        if !once {
            lost.push((kind, share_codex, session, said));
        }
        w.sup.shutdown().await;
    }
    assert!(lost.is_empty(), "{lost:#?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reminder_later_than_the_answer_to_the_brief_never_repeats_the_instructions() {
    for (n, board) in ["", "BOARD B"].into_iter().enumerate() {
        let mut w = World::new(
            &format!("after-answer-{n}"),
            Knobs {
                park_after: None,
                ..knobs()
            },
        );
        w.add(HarnessKind::Claude, "wren", Some("dead-1"));
        w.instructions("INSTRUCTIONS\n\nBOARD A", "BOARD A");
        w.sup.deliver("wren", "USER");
        w.until("revive", |e| matches!(e, SupEvent::Reviving { .. }))
            .await;
        assert!(ok(&w.answer("wren").await));
        let from = w.said("wren").len() - 1;
        w.remind(
            "wren",
            Reminder {
                text: "NOT THIS".into(),
                if_briefed: board.into(),
            },
        );
        w.sup.deliver("wren", "LAST");
        w.until("the last answer", |e| {
            matches!(e, SupEvent::Agent { event: AgentEvent::Text { text }, .. } if text.contains("LAST"))
        })
        .await;
        let said = w.said("wren")[from..].join("\n");
        let count = |what: &str| said.matches(what).count();
        assert_eq!((count("INSTRUCTIONS"), count("USER")), (1, 1), "{said}");
        assert_eq!((count("BOARD A"), count("BOARD B")), (0, n), "{said}");
        assert_eq!(count("NOT THIS"), 0, "{said}");
        w.sup.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_turn_the_harness_itself_failed_is_not_given_again() {
    let mut w = World::new("failed", knobs());
    w.add(HarnessKind::Codex, "wren", None);
    w.sup.deliver("wren", "this will #fail");
    assert!(!ok(&w.answer("wren").await));
    assert_eq!(w.sup.status().await[0].owed, 0);
    w.sup.deliver("wren", "then #unheard");
    w.until("revive", |e| matches!(e, SupEvent::Reviving { .. }))
        .await;
    assert!(ok(&w.answer("wren").await));
    let last = w.said("wren").pop().unwrap();
    assert!(
        last.contains("then #unheard") && !last.contains("#fail"),
        "{last}"
    );
}

fn told(text: impl Into<String>) -> Reminder {
    let text = text.into();
    Reminder {
        if_briefed: text.clone(),
        text,
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_first_brief_given_again_carries_only_the_newest_standing() {
    let given_again = [
        ("BOARD B", "BOARD B", "BOARD B\n\n"),
        ("", "BOARD B", ""),
        ("", "", ""),
    ];
    for (n, (text, if_briefed, head)) in given_again.into_iter().enumerate() {
        let mut w = World::new(&format!("brief-{n}"), knobs());
        w.add(HarnessKind::Claude, "wren", None);
        w.instructions("INSTRUCTIONS\n\nBOARD A: T1 open", "BOARD A: T1 open");
        w.sup.deliver("wren", "start with #crash");
        w.until("revive", |e| matches!(e, SupEvent::Reviving { .. }))
            .await;
        w.remind(
            "wren",
            Reminder {
                text: text.into(),
                if_briefed: if_briefed.into(),
            },
        );
        assert!(ok(&w.answer("wren").await));
        assert_eq!(
            w.said("wren").pop().unwrap(),
            format!(
                "echo: INSTRUCTIONS\n\n{head}{}\n\nstart with #crash",
                Knobs::default().revive_text
            )
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restart_that_beats_its_reminder_still_never_repeats_an_old_board() {
    for (n, (live, late)) in [
        (false, ""),
        (false, "BOARD B"),
        (true, ""),
        (true, "BOARD B"),
    ]
    .into_iter()
    .enumerate()
    {
        let mut w = World::new(
            &format!("late-{n}"),
            Knobs {
                stall: Duration::from_millis(300),
                park_after: None,
                ..knobs()
            },
        );
        w.add(HarnessKind::Claude, "wren", None);
        w.instructions("INSTRUCTIONS\n\nBOARD A", "BOARD A");
        w.sup.deliver("wren", "USER #hang on");
        w.spawned("wren").await;
        if live {
            w.remind("wren", told("#hangforever BOARD L"));
        }
        let e = w
            .until("revive", |e| matches!(e, SupEvent::Reviving { .. }))
            .await;
        assert!(matches!(e, SupEvent::Reviving { after, .. } if after.is_zero()));
        w.spawned("wren").await;
        w.remind("wren", told(late));
        assert!(ok(&w.answer("wren").await));
        assert_eq!(
            w.said("wren").pop().unwrap(),
            format!(
                "echo: INSTRUCTIONS\n\n{}\n\nUSER #hang on",
                Knobs::default().revive_text
            )
        );
        if !late.is_empty() {
            assert!(ok(&w.answer("wren").await));
            assert_eq!(w.said("wren").pop().unwrap(), format!("echo: {late}"));
        }
        assert_eq!(w.sup.status().await[0].owed, 0);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reminder_asked_for_before_a_restart_is_ignored_after_it() {
    for (n, (now, live)) in [
        ("", false),
        ("", true),
        ("BOARD B", false),
        ("BOARD B", true),
    ]
    .into_iter()
    .enumerate()
    {
        let mut w = World::new(
            &format!("stale-{n}"),
            Knobs {
                stall: Duration::from_millis(300),
                park_after: None,
                ..knobs()
            },
        );
        w.add(HarnessKind::Claude, "wren", None);
        w.sup.deliver("wren", "USER #compact #hang on");
        let e = w
            .until("compaction", |e| matches!(e, SupEvent::Compacted { .. }))
            .await;
        let SupEvent::Compacted { run: before, .. } = e else {
            unreachable!()
        };
        assert_eq!(before, w.run());
        w.until("revive", |e| matches!(e, SupEvent::Reviving { .. }))
            .await;
        if live {
            w.spawned("wren").await;
        }
        w.sup.remind("wren", before, told("BOARD A"));
        w.remind("wren", told(now));
        w.sup.remind("wren", before, told("BOARD A"));
        assert!(ok(&w.answer("wren").await));
        w.sup.deliver("wren", "LAST");
        w.until("the last answer", |e| {
            matches!(e, SupEvent::Agent { event: AgentEvent::Text { text }, .. } if text.contains("LAST"))
        })
        .await;
        let said = w.said("wren").join("\n");
        assert!(!said.contains("BOARD A"), "{said}");
        assert_eq!(said.matches("BOARD B").count(), now.len() / 7, "{said}");
        w.sup.shutdown().await;
    }
}

/// Each kind of lane, alone in its process or not.
const LANES: [(HarnessKind, bool); 5] = [
    (HarnessKind::Claude, false),
    (HarnessKind::Codex, true),
    (HarnessKind::Codex, false),
    (HarnessKind::Cursor, false),
    (HarnessKind::Pi, false),
];

fn lane_world(name: &str, kind: HarnessKind, share_codex: bool) -> World {
    World::new(
        &format!("{name}-{kind:?}-{share_codex}"),
        Knobs {
            share_codex,
            park_after: None,
            fresh_after: 100,
            ..knobs()
        },
    )
}

fn told_in(w: &World) -> Vec<bool> {
    let inputs = inputs(w);
    inputs.iter().map(|t| t.contains("INSTRUCTIONS")).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_session_reads_its_instructions_until_a_turn_with_them_ends_well_and_never_again() {
    for (kind, share) in LANES {
        let mut w = lane_world("told-once", kind, share);
        w.add(kind, "wren", None);
        w.instructions("INSTRUCTIONS", "");
        for words in [
            "one #fail",
            "two #fail",
            "three #fail",
            "four",
            "five",
            "six #fail",
        ] {
            w.sup.deliver("wren", words);
            w.answer("wren").await;
        }
        w.sup.park("wren");
        w.parked("wren").await;
        w.instructions("INSTRUCTIONS AS THEY ARE NOW", "");
        w.sup.deliver("wren", "seven #crash");
        w.until("revive", |e| matches!(e, SupEvent::Reviving { .. }))
            .await;
        w.answer("wren").await;
        let told = told_in(&w);
        let once = [true, true, true, true, false, false, false, false];
        assert_eq!(told, once, "{kind:?}: {:#?}", inputs(&w));
        let knows = |e: &&SupEvent| {
            matches!(
                e,
                SupEvent::Session {
                    told: Told::Yes(_),
                    ..
                }
            )
        };
        assert_eq!(w.seen.iter().filter(knows).count(), 1, "{kind:?}");
        w.sup.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_program_that_dies_after_some_work_gets_its_instructions_once_more() {
    for (kind, share) in LANES {
        let mut w = lane_world("works-dies", kind, share);
        w.add(kind, "wren", None);
        w.instructions("INSTRUCTIONS", "");
        w.sup.deliver("wren", "one #works #crash");
        assert!(ok(&w.answer("wren").await));
        w.sup.deliver("wren", "two");
        assert!(ok(&w.answer("wren").await));
        assert_eq!(
            told_in(&w),
            [true, true, false],
            "{kind:?}: {:#?}",
            inputs(&w)
        );
        w.sup.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_session_that_was_told_before_is_not_told_again_and_a_given_one_is() {
    for (kind, share) in LANES {
        for knows in [true, false] {
            let mut w = lane_world(&format!("came-back-{knows}"), kind, share);
            w.add(kind, "wren", Some("s-1"));
            if knows {
                w.sup.told("wren", "s-1", None);
            }
            w.instructions("INSTRUCTIONS", "");
            for words in ["one", "two"] {
                w.sup.deliver("wren", words);
                assert!(ok(&w.answer("wren").await));
            }
            assert_eq!(told_in(&w), [!knows, false], "{kind:?}");
            w.sup.shutdown().await;
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_role_that_changed_goes_in_front_of_the_next_prompt_only_also_after_a_crash() {
    let role = |words: &str| Some(Part::Role(words.into()));
    for (kind, share) in LANES {
        let mut w = lane_world("role-changed", kind, share);
        w.add(kind, "wren", Some("s-1"));
        w.sup.told("wren", "s-1", role("a"));
        let now = |words: &str| Instructions {
            text: "INSTRUCTIONS".into(),
            part: role(words),
            change: Change {
                role: format!("NOW {words}."),
                anew: "ANEW".into(),
            },
            ..Instructions::default()
        };
        w.sup.instructions("wren", now("a"));
        for (words, work) in [
            ("a", "one"),
            ("b", "two"),
            ("b", "three"),
            ("c", "four #crash"),
            ("c", "five"),
        ] {
            w.sup.instructions("wren", now(words));
            w.sup.deliver("wren", work);
            assert!(ok(&w.answer("wren").await));
        }
        let inputs = inputs(&w);
        let told: Vec<&str> = inputs
            .iter()
            .map(|t| t.split('.').next().unwrap())
            .filter_map(|t| t.strip_prefix("NOW "))
            .collect();
        assert_eq!(told, ["b", "c", "c"], "{kind:?}: {inputs:#?}");
        assert_eq!(inputs.len(), 6);
        assert!(!inputs.concat().contains("INSTRUCTIONS"));
        w.sup.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_turn_already_running_does_not_prove_instructions_queued_behind_it() {
    for (kind, share) in LANES {
        let mut w = lane_world("behind", kind, share);
        w.add(kind, "wren", None);
        w.sup.deliver("wren", "one #slow");
        while inputs(&w).is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        w.instructions("INSTRUCTIONS", "");
        w.sup.deliver("wren", "two #fail");
        w.sup.deliver("wren", "three");
        w.sup.deliver("wren", "four");
        while inputs(&w).len() < 4 {
            w.answer("wren").await;
        }
        let claude_kept_it = kind == HarnessKind::Claude;
        let told = [false, true, !claude_kept_it, false];
        assert_eq!(told_in(&w), told, "{kind:?}: {:#?}", inputs(&w));
        w.sup.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn after_a_refused_prompt_the_next_ones_wait_until_somebody_looked_whether_it_was_kept() {
    for (kind, share) in LANES.into_iter().take(3) {
        for kept in [true, false] {
            let mut w = lane_world(&format!("looked-{kept}"), kind, share);
            w.kept = None;
            w.add(kind, "wren", None);
            w.instructions("INSTRUCTIONS", "");
            w.sup.deliver("wren", "one #slow #fail");
            let refused = |e: &SupEvent| matches!(e, SupEvent::Refused { .. });
            if kind == HarnessKind::Codex {
                while inputs(&w).is_empty() {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                w.sup.deliver("wren", "two #fail");
            }
            let e = w.until("refusal", refused).await;
            if kind == HarnessKind::Claude {
                w.sup.deliver("wren", "two #fail");
            }
            w.sup.deliver("wren", "three");
            tokio::time::sleep(Duration::from_millis(200)).await;
            assert_eq!(told_in(&w), [true], "{kind:?}: {:#?}", inputs(&w));

            w.kept = Some(kept);
            w.look(&e);
            while inputs(&w).len() < 3 {
                w.answer("wren").await;
            }
            let behind = !kept && kind == HarnessKind::Codex;
            assert_eq!(told_in(&w), [true, !kept, behind], "{kind:?}, {kept}");
            w.sup.shutdown().await;
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn words_of_a_person_during_a_turn_without_instructions_bring_them_along() {
    let mut w = lane_world("steer", HarnessKind::Codex, true);
    w.add(HarnessKind::Codex, "wren", None);
    w.sup.deliver("wren", "one #slow");
    while inputs(&w).is_empty() {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    w.instructions("INSTRUCTIONS", "");
    w.sup.say("wren", "paint the door".into(), "1");
    w.answer("wren").await;
    assert!(ok(&w.answer("wren").await));
    assert_eq!(told_in(&w), [false, true], "{:#?}", inputs(&w));
}

#[tokio::test(flavor = "multi_thread")]
async fn an_agent_added_again_ignores_a_reminder_asked_for_before_it_left() {
    let mut w = World::new(
        "again",
        Knobs {
            park_after: None,
            ..knobs()
        },
    );
    w.add(HarnessKind::Claude, "wren", None);
    w.sup.deliver("wren", "one");
    w.answer("wren").await;
    let before = w.run();
    w.sup.end("wren");
    w.until("end", |e| matches!(e, SupEvent::Ended { .. }))
        .await;
    w.add(HarnessKind::Claude, "wren", None);
    w.sup.deliver("wren", "two");
    w.answer("wren").await;
    w.sup.remind("wren", before, told("BOARD A"));
    w.sup.deliver("wren", "three");
    w.answer("wren").await;
    assert_eq!(w.said("wren").pop().unwrap(), "echo: three");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reminder_given_while_a_harness_restarts_is_read_once_before_what_it_owes() {
    let mut w = World::new(
        "remind",
        Knobs {
            backoff: Duration::from_millis(400),
            backoff_max: Duration::from_millis(400),
            quick_end: Duration::from_secs(30),
            park_after: None,
            ..knobs()
        },
    );
    w.add(HarnessKind::Claude, "wren", None);
    w.remind("wren", told("nobody is running"));
    w.sup.deliver("wren", "please #crash");
    w.until("revive", |e| matches!(e, SupEvent::Reviving { .. }))
        .await;
    w.remind("wren", told("OLD BOARD"));
    w.remind("wren", told("THE BOARD"));
    assert!(ok(&w.answer("wren").await));
    let last = w.said("wren").pop().unwrap();
    assert!(
        last.starts_with("echo: THE BOARD\n\nKiwi restarted") && last.contains("please #crash"),
        "{last}"
    );
    w.remind("wren", told("the board again"));
    assert!(ok(&w.answer("wren").await));
    assert_eq!(w.said("wren").pop().unwrap(), "echo: the board again");
    assert_eq!(w.sup.status().await[0].owed, 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reminder_lost_with_its_harness_is_replaced_by_the_newest_and_the_work_owed_is_kept() {
    let mut w = World::new(
        "remind-live",
        Knobs {
            backoff: Duration::from_millis(400),
            backoff_max: Duration::from_millis(400),
            quick_end: Duration::from_secs(30),
            fresh_after: 100,
            park_after: None,
            ..knobs()
        },
    );
    w.add(HarnessKind::Claude, "wren", None);
    w.sup.deliver("wren", "#hang on, USER WORK");
    let (mut pid, ..) = w.spawned("wren").await;
    w.until("start", |e| {
        matches!(
            e,
            SupEvent::Agent {
                event: AgentEvent::Started { .. },
                ..
            }
        )
    })
    .await;
    for n in 1..=3 {
        w.remind("wren", told(format!("#hangforever live BOARD {n}.")));
        while !w.log().iter().any(|l| {
            l["ev"] == "input"
                && l["text"]
                    .as_str()
                    .unwrap()
                    .contains(&format!("live BOARD {n}."))
        }) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(
            std::process::Command::new("kill")
                .args(["-9", &pid.to_string()])
                .status()
                .unwrap()
                .success()
        );
        w.until("revive", |e| matches!(e, SupEvent::Reviving { .. }))
            .await;
        let last = if n == 3 { "" } else { "#hangforever " };
        w.remind("wren", told(format!("{last}new BOARD {n}.")));
        pid = w.spawned("wren").await.0;
    }
    assert!(ok(&w.answer("wren").await));
    let brief = w.said("wren").pop().unwrap();
    assert_eq!(brief.matches("BOARD").count(), 1, "{brief}");
    assert!(brief.contains("new BOARD 3."), "{brief}");
    assert_eq!(brief.matches("USER WORK").count(), 1, "{brief}");
    assert_eq!(brief.matches("Kiwi restarted").count(), 1, "{brief}");

    w.sup.deliver("wren", "please #crash");
    w.until("revive", |e| matches!(e, SupEvent::Reviving { .. }))
        .await;
    assert!(ok(&w.answer("wren").await));
    let next = w.said("wren").pop().unwrap();
    assert!(!next.contains("BOARD"), "{next}");
    assert_eq!(w.sup.status().await[0].owed, 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_session_that_cant_be_resumed_is_dropped_and_the_agent_starts_fresh() {
    let mut w = World::new("dead", knobs());
    w.add(HarnessKind::Claude, "wren", Some("dead-1"));
    w.sup.deliver("wren", "hello");
    let (_, resume, _) = w.spawned("wren").await;
    assert_eq!(resume.as_deref(), Some("dead-1"));
    let exit = w
        .until("exit", |e| {
            matches!(
                e,
                SupEvent::Agent {
                    event: AgentEvent::Exit { .. },
                    ..
                }
            )
        })
        .await;
    let SupEvent::Agent {
        event: AgentEvent::Exit { code, error },
        ..
    } = exit
    else {
        unreachable!()
    };
    assert_eq!(code, Some(1));
    assert!(error.unwrap_or_default().contains("No conversation found"));
    let dropped = w
        .until("drop", |e| matches!(e, SupEvent::SessionDropped { .. }))
        .await;
    assert!(
        matches!(dropped, SupEvent::SessionDropped { session, why, .. } if session == "dead-1" && why.contains("couldn't resume"))
    );
    let (_, resume, _) = w.spawned("wren").await;
    assert_eq!(resume, None);
    assert!(ok(&w.answer("wren").await));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_turn_that_hangs_is_restarted_and_after_the_limit_the_agent_is_stuck_until_new_work() {
    let mut w = World::new(
        "stall",
        Knobs {
            stall: Duration::from_millis(300),
            stall_limit: 2,
            ..knobs()
        },
    );
    w.add(HarnessKind::Claude, "wren", None);
    w.sup.deliver("wren", "this #hang once");
    w.until("stall", |e| matches!(e, SupEvent::Stalled { .. }))
        .await;
    let (_, resume, _) = w.spawned("wren").await;
    assert!(resume.is_some(), "a hung session is resumed, not dropped");
    assert!(ok(&w.answer("wren").await));

    w.sup.deliver("wren", "#hangforever");
    w.until("first stall", |e| matches!(e, SupEvent::Reviving { .. }))
        .await;
    w.remind("wren", told("THE BOARD"));
    w.until("stuck", |e| matches!(e, SupEvent::Stuck { stalls: 2, .. }))
        .await;
    let spawns = w
        .seen
        .iter()
        .filter(|e| matches!(e, SupEvent::Spawned { .. }))
        .count();
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(w.sup.status().await[0].state, AgentState::Stuck);
    while let Ok(e) = w.rx.try_recv() {
        w.seen.push(e);
    }
    assert_eq!(
        w.seen
            .iter()
            .filter(|e| matches!(e, SupEvent::Spawned { .. }))
            .count(),
        spawns,
        "a stuck agent isn't restarted"
    );

    w.remind("wren", told("A BOARD THAT AGED"));
    w.sup.deliver("wren", "something new");
    let e = w
        .until("revive", |e| matches!(e, SupEvent::Reviving { .. }))
        .await;
    assert!(matches!(
        e,
        SupEvent::Reviving {
            resume: Some(_),
            ..
        }
    ));
    w.spawned("wren").await;
    assert!(ok(&w.answer("wren").await));
    assert_eq!(w.said("wren").pop().unwrap(), "echo: something new");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stuck_agent_woken_with_its_whole_brief_reads_the_board_once_also_when_it_then_dies() {
    for dies in [false, true] {
        let mut w = World::new(
            &format!("stuck-brief-{dies}"),
            Knobs {
                stall: Duration::from_millis(600),
                stall_limit: 1,
                park_after: None,
                ..knobs()
            },
        );
        w.add(HarnessKind::Claude, "wren", None);
        w.sup.deliver("wren", "#hangforever");
        w.until("stuck", |e| matches!(e, SupEvent::Stuck { .. }))
            .await;
        let words = if dies { "start with #crash" } else { "start" };
        w.instructions("INSTRUCTIONS\n\nBOARD A", "BOARD A");
        w.sup.deliver("wren", words);
        w.until("the restart", |e| matches!(e, SupEvent::Reviving { .. }))
            .await;
        if dies {
            w.until("the next restart", |e| {
                matches!(e, SupEvent::Reviving { .. })
            })
            .await;
        }
        w.remind("wren", told("BOARD B"));
        assert!(ok(&w.answer("wren").await));
        w.sup.deliver("wren", "LAST");
        w.until("the last answer", |e| {
            matches!(e, SupEvent::Agent { event: AgentEvent::Text { text }, .. } if text.contains("LAST"))
        })
        .await;
        let said = w.said("wren").join("\n");
        let count = |what: &str| said.matches(what).count();
        assert_eq!(count("INSTRUCTIONS"), 1, "{said}");
        let boards = (count("BOARD A"), count("BOARD B"));
        assert_eq!(boards, if dies { (0, 1) } else { (1, 0) }, "{said}");
        w.sup.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_after_a_long_idle_time_gets_the_whole_limit_and_later_ones_do_not_extend_it() {
    let stall = Duration::from_millis(900);
    let mut w = World::new(
        "idle",
        Knobs {
            stall,
            park_after: None,
            ..knobs()
        },
    );
    w.add(HarnessKind::Claude, "wren", None);
    w.sup.deliver("wren", "hello");
    let (pid, ..) = w.spawned("wren").await;
    assert!(ok(&w.answer("wren").await));
    tokio::time::sleep(stall * 2).await;

    w.sup.deliver("wren", "#hangforever");
    let asked = tokio::time::Instant::now();
    tokio::time::sleep(stall * 2 / 3).await;
    w.sup.deliver("wren", "are you there? #hangforever");
    let e = w
        .until("stall", |e| matches!(e, SupEvent::Stalled { .. }))
        .await;
    let waited = asked.elapsed();
    let SupEvent::Stalled { quiet, .. } = e else {
        unreachable!()
    };
    assert!(waited >= stall, "killed after {waited:?}");
    assert!(
        quiet + stall / 2 > waited,
        "counted {quiet:?} of {waited:?}"
    );
    assert!(gone(pid).await);
    w.sup.shutdown().await;
}

async fn owed(w: &World) -> usize {
    w.sup.status().await[0].owed
}

fn inputs(w: &World) -> Vec<String> {
    let log = w.log();
    let heard = log.iter().filter(|l| l["ev"] == "input");
    heard
        .map(|l| l["text"].as_str().unwrap().to_owned())
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn messages_answered_in_one_turn_leave_an_idle_agent_that_is_parked_and_not_told_again() {
    for text in ["#takes2 ONE", "#takes2 ONE #oldid", "#takes2 ONE #fail"] {
        let mut w = World::new(
            &format!("one-turn-{}", text.len()),
            Knobs {
                stall: Duration::from_millis(900),
                ..knobs()
            },
        );
        w.add(HarnessKind::Claude, "wren", None);
        w.sup.deliver("wren", text);
        w.sup.deliver("wren", "TWO");
        w.sup.deliver("wren", "THREE");
        w.answer("wren").await;
        assert_eq!(owed(&w).await, 0, "{text}");
        w.parked("wren").await;
        w.sup.deliver("wren", "FOUR");
        assert!(ok(&w.answer("wren").await));
        assert_eq!(inputs(&w), [&format!("{text} + TWO + THREE"), "FOUR"]);
        assert!(
            !w.seen
                .iter()
                .any(|e| matches!(e, SupEvent::Stalled { .. } | SupEvent::Reviving { .. }))
        );
        w.sup.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_the_last_turn_did_not_answer_stays_open_and_is_the_only_one_given_again() {
    let mut w = World::new(
        "late",
        Knobs {
            stall: Duration::from_millis(900),
            ..knobs()
        },
    );
    w.add(HarnessKind::Claude, "wren", None);
    w.sup.deliver("wren", "#takes2 ONE");
    w.sup.deliver("wren", "TWO");
    w.sup.deliver("wren", "THREE");
    w.sup.deliver("wren", "#hang FOUR");
    assert!(ok(&w.answer("wren").await));
    assert_eq!(owed(&w).await, 1);
    w.until("stall", |e| matches!(e, SupEvent::Stalled { .. }))
        .await;
    assert!(ok(&w.answer("wren").await));
    let told = inputs(&w).pop().unwrap();
    assert!(told.ends_with("#hang FOUR"), "{told}");
    assert!(!told.contains("ONE") && !told.contains("TWO"), "{told}");
    assert_eq!(owed(&w).await, 0);
    w.parked("wren").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_turn_claude_starts_by_itself_answers_no_message() {
    let mut w = World::new(
        "by-itself",
        Knobs {
            park_after: None,
            ..knobs()
        },
    );
    w.add(HarnessKind::Claude, "wren", None);
    for text in ["#alone #crash ONE", "#alone #crash TWO"] {
        w.sup.deliver("wren", text);
        assert!(ok(&w.answer("wren").await));
        w.until("revive", |e| matches!(e, SupEvent::Reviving { .. }))
            .await;
        assert!(ok(&w.answer("wren").await));
        assert!(ok(&w.answer("wren").await));
        let told = inputs(&w).pop().unwrap();
        assert!(told.ends_with(text), "{told}");
        assert_eq!(owed(&w).await, 0);
    }
    w.sup.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_claude_that_does_not_say_what_it_answered_is_parked_and_told_the_rest_with_the_next_message()
 {
    let mut w = World::new(
        "no-list",
        Knobs {
            stall: Duration::from_millis(900),
            ..knobs()
        },
    );
    let mut spec = w.spec(HarnessKind::Claude, "wren");
    spec.env.push(("FAKE_NO_LIST".into(), "1".into()));
    w.sup.add("wren", Launch::Headless(spec), None);
    w.sup.deliver("wren", "#takes2 ONE");
    w.sup.deliver("wren", "TWO");
    w.sup.deliver("wren", "THREE");
    assert!(ok(&w.answer("wren").await));
    w.parked("wren").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(w.sup.status().await[0].state, AgentState::Parked);

    w.sup.deliver("wren", "FOUR");
    assert!(ok(&w.answer("wren").await));
    assert_eq!(
        inputs(&w),
        ["#takes2 ONE + TWO + THREE", "TWO\n\nTHREE\n\nFOUR"]
    );
    w.parked("wren").await;
    assert_eq!(owed(&w).await, 0);

    w.sup.deliver("wren", "#hang FIVE");
    w.until("stall", |e| matches!(e, SupEvent::Stalled { .. }))
        .await;
    assert!(ok(&w.answer("wren").await));
    assert!(inputs(&w).pop().unwrap().ends_with("#hang FIVE"));
}

#[tokio::test(flavor = "multi_thread")]
async fn an_agent_waits_for_its_background_command_and_for_the_turn_it_starts() {
    let mut w = World::new("bg-ends", knobs());
    w.add(HarnessKind::Claude, "wren", None);
    w.sup.deliver("wren", "#bgends");
    let (pid, ..) = w.spawned("wren").await;
    assert!(ok(&w.answer("wren").await));
    assert!(ok(&w.answer("wren").await));
    assert!(
        !w.seen.iter().any(|e| matches!(
            e,
            SupEvent::Parked { .. } | SupEvent::Stalled { .. } | SupEvent::Reviving { .. }
        )),
        "{:#?}",
        w.seen
    );
    w.parked("wren").await;
    assert!(gone(pid).await);
    w.sup.deliver("wren", "NEXT");
    assert!(ok(&w.answer("wren").await));
    assert_eq!(inputs(&w), ["#bgends", "NEXT"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_background_command_past_the_limit_is_ended_and_the_agent_is_told_once() {
    let limit = Duration::from_millis(1200);
    let mut w = World::new(
        "bg-limit",
        Knobs {
            background_limit: limit,
            ..knobs()
        },
    );
    w.add(HarnessKind::Claude, "wren", None);
    w.sup.deliver("wren", "#bgruns");
    assert!(ok(&w.answer("wren").await));
    let idle = tokio::time::Instant::now();
    w.parked("wren").await;
    assert!(idle.elapsed() >= limit - Duration::from_millis(100));
    w.until(
        "the cut",
        |e| matches!(e, SupEvent::BackgroundCut { after, .. } if *after == limit),
    )
    .await;
    w.sup.deliver("wren", "NEXT #crash");
    assert!(ok(&w.answer("wren").await));
    w.sup.deliver("wren", "LAST");
    assert!(ok(&w.answer("wren").await));
    let heard = inputs(&w);
    let told = |text: &String| text.matches("“Start the site”").count();
    assert_eq!(heard.iter().map(told).collect::<Vec<_>>(), [0, 1, 1, 0]);
    assert!(heard[1].ends_with("NEXT #crash"), "{}", heard[1]);
    w.sup.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_survives_a_crash_after_the_empty_turn_that_follows_a_cut() {
    let mut w = World::new(
        "bg-cut-crash",
        Knobs {
            background_limit: Duration::from_millis(400),
            ..knobs()
        },
    );
    w.add(HarnessKind::Claude, "wren", None);
    w.sup.deliver("wren", "#bgruns");
    assert!(ok(&w.answer("wren").await));
    w.parked("wren").await;
    w.sup.deliver("wren", "#alone #crash NEXT");
    assert!(ok(&w.answer("wren").await));
    w.until("revive", |e| matches!(e, SupEvent::Reviving { .. }))
        .await;
    assert!(ok(&w.answer("wren").await));
    assert!(ok(&w.answer("wren").await));
    let told = inputs(&w).pop().unwrap();
    assert!(told.contains("“Start the site”"), "{told}");
    assert!(told.ends_with("#alone #crash NEXT"), "{told}");
    assert_eq!(owed(&w).await, 0);
    w.sup.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_background_limit_counts_from_the_last_turn_and_not_from_the_last_output() {
    let limit = Duration::from_millis(2000);
    let mut w = World::new(
        "bg-chatty",
        Knobs {
            background_limit: limit,
            ..knobs()
        },
    );
    w.add(HarnessKind::Claude, "wren", None);
    w.sup.deliver("wren", "#bgchats");
    assert!(ok(&w.answer("wren").await));
    tokio::time::sleep(limit * 3 / 5).await;
    w.sup.deliver("wren", "NEXT");
    assert!(ok(&w.answer("wren").await));
    let turned = tokio::time::Instant::now();
    w.parked("wren").await;
    let took = turned.elapsed();
    assert!(took >= limit - Duration::from_millis(100), "{took:?}");
    assert!(took < limit * 2, "{took:?}");
    w.sup.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_background_command_lost_in_a_crash_or_a_hang_is_named_to_the_agent() {
    for how in ["#crash", "#hang"] {
        let mut w = World::new(
            &format!("bg-{}", &how[1..]),
            Knobs {
                stall: Duration::from_millis(900),
                ..knobs()
            },
        );
        w.add(HarnessKind::Claude, "wren", None);
        w.sup.deliver("wren", "#bgruns");
        assert!(ok(&w.answer("wren").await));
        w.sup.deliver("wren", how);
        assert!(ok(&w.answer("wren").await));
        let told = inputs(&w).pop().unwrap();
        assert_eq!(told.matches("“Start the site”").count(), 1, "{told}");
        assert!(told.ends_with(how), "{told}");
        w.sup.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_turn_claude_started_by_itself_that_hangs_is_restarted() {
    let mut w = World::new(
        "bg-hangs",
        Knobs {
            stall: Duration::from_millis(1500),
            ..knobs()
        },
    );
    w.add(HarnessKind::Claude, "wren", None);
    w.sup.deliver("wren", "#bghangs");
    assert!(ok(&w.answer("wren").await));
    w.until("stall", |e| matches!(e, SupEvent::Stalled { .. }))
        .await;
    w.until("revive", |e| matches!(e, SupEvent::Reviving { .. }))
        .await;
    w.spawned("wren").await;
    assert!(ok(&w.answer("wren").await));
    assert!(!w.seen.iter().any(|e| matches!(e, SupEvent::Parked { .. })));
    let told = inputs(&w).pop().unwrap();
    assert!(told.contains("Kiwi restarted"), "{told}");
    assert!(!told.contains("#bghangs"), "{told}");
    w.sup.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_hung_turn_is_restarted_while_a_background_command_keeps_being_reported() {
    let mut w = World::new(
        "bg-chatty-hang",
        Knobs {
            stall: Duration::from_millis(900),
            ..knobs()
        },
    );
    w.add(HarnessKind::Claude, "wren", None);
    w.sup.deliver("wren", "#bgchats #hang");
    w.until("stall", |e| matches!(e, SupEvent::Stalled { .. }))
        .await;
    assert!(ok(&w.answer("wren").await));
    assert!(inputs(&w).pop().unwrap().ends_with("#bgchats #hang"));
    w.sup.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_start_that_finds_no_program_keeps_the_note_about_an_ended_command() {
    let mut w = World::new(
        "bg-cut-missing",
        Knobs {
            background_limit: Duration::from_millis(400),
            ..knobs()
        },
    );
    let bin = w.dir.join("claude");
    std::os::unix::fs::symlink(FAKE, &bin).unwrap();
    let mut spec = w.spec(HarnessKind::Claude, "wren");
    spec.bin = bin.clone();
    w.sup.add("wren", Launch::Headless(spec), None);
    w.sup.deliver("wren", "#bgruns");
    assert!(ok(&w.answer("wren").await));
    w.parked("wren").await;
    std::fs::remove_file(&bin).unwrap();
    for _ in 0..2 {
        w.sup.deliver("wren", "ONE");
        w.until("failure", |e| matches!(e, SupEvent::Failed { .. }))
            .await;
    }
    std::os::unix::fs::symlink(FAKE, &bin).unwrap();
    for text in ["TWO", "THREE"] {
        w.sup.deliver("wren", text);
        assert!(ok(&w.answer("wren").await));
    }
    let told = |text: &String| text.matches("“Start the site”").count();
    let heard = inputs(&w);
    assert_eq!(
        heard.iter().map(told).collect::<Vec<_>>(),
        [0, 1, 0],
        "{heard:?}"
    );
    w.sup.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn parking_and_ending_kill_everything_the_harness_started() {
    let mut w = World::new(
        "group",
        Knobs {
            park_after: None,
            ..knobs()
        },
    );
    w.add(HarnessKind::Claude, "wren", None);
    w.sup.deliver("wren", "start a #child");
    let (pid, ..) = w.spawned("wren").await;
    w.answer("wren").await;
    let child = w
        .log()
        .iter()
        .find(|l| l["ev"] == "child")
        .and_then(|l| l["pid"].as_u64())
        .expect("the fake started a child") as u32;
    assert!(alive(child));
    w.sup.park("wren");
    w.parked("wren").await;
    assert!(gone(pid).await);
    assert!(gone(child).await, "the harness's grandchild went with it");

    w.sup.deliver("wren", "another #child then #crash");
    w.until("exit", |e| {
        matches!(
            e,
            SupEvent::Agent {
                event: AgentEvent::Exit { code: Some(3), .. },
                ..
            }
        )
    })
    .await;
    let child = w
        .log()
        .iter()
        .rfind(|l| l["ev"] == "child")
        .and_then(|l| l["pid"].as_u64())
        .unwrap() as u32;
    assert!(
        gone(child).await,
        "a crashed harness's grandchild is killed too"
    );
    w.spawned("wren").await;
    w.answer("wren").await;
    w.sup.end("wren");
    w.until("end", |e| matches!(e, SupEvent::Ended { .. }))
        .await;
    assert!(w.sup.status().await.is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn every_codex_agent_shares_one_app_server_which_ends_when_the_last_parks() {
    let mut w = World::new(
        "codex",
        Knobs {
            park_after: None,
            ..knobs()
        },
    );
    w.add(HarnessKind::Codex, "wren", None);
    w.add(HarnessKind::Codex, "otter", None);
    w.sup.deliver("wren", "hi wren");
    let (pid, _, shared) = w.spawned("wren").await;
    assert!(shared);
    w.answer("wren").await;
    w.sup.deliver("otter", "hi otter");
    let (pid2, _, _) = w.spawned("otter").await;
    assert_eq!(pid, pid2, "one app-server for both");
    w.answer("otter").await;
    assert_eq!(w.said("wren"), ["echo: hi wren"]);
    assert_eq!(w.said("otter"), ["echo: hi otter"]);
    let log = w.log();
    assert_eq!(log.iter().filter(|l| l["ev"] == "spawn").count(), 1);
    let seats: Vec<Value> = log
        .iter()
        .filter(|l| l["ev"] == "thread")
        .map(|l| l["config"]["shell_environment_policy.set"]["KIWI_AS"].clone())
        .collect();
    assert_eq!(
        seats,
        ["wren", "otter"],
        "each thread's commands get their own agent's seat"
    );

    w.sup.park("wren");
    let wren_thread = w.parked("wren").await.unwrap();
    assert!(alive(pid), "the server stays up while otter is on it");
    w.sup.deliver("otter", "still here?");
    assert!(ok(&w.answer("otter").await));
    w.sup.park("otter");
    w.parked("otter").await;
    assert!(gone(pid).await, "the server ends with its last thread");

    w.sup.deliver("wren", "back");
    let (pid3, resume, _) = w.spawned("wren").await;
    assert_ne!(pid3, pid);
    assert_eq!(resume, Some(wren_thread));
    assert!(ok(&w.answer("wren").await));
    w.sup.shutdown().await;
    assert!(gone(pid3).await);
}

#[tokio::test(flavor = "multi_thread")]
async fn codex_agents_of_different_channels_keep_their_own_identity_on_one_server() {
    let mut w = World::new(
        "codex-identity",
        Knobs {
            park_after: None,
            ..knobs()
        },
    );
    let identity = |agent: &str| -> Vec<(String, String)> {
        [
            ("AS", agent.to_owned()),
            ("CHANNEL", format!("{agent}-room")),
            ("SEAT_TOKEN", format!("{agent}-token")),
        ]
        .into_iter()
        .flat_map(|(k, v)| {
            [
                (format!("KIWI_{k}"), v.clone()),
                (format!("CHANNELS_{k}"), v),
            ]
        })
        .chain([("KIWI_HEADLESS".to_owned(), "1".to_owned())])
        .collect()
    };
    let agents = ["wren", "otter", "finch"];
    for (agent, session) in agents.into_iter().zip([None, None, Some("th-old")]) {
        let mut spec = w.spec(HarnessKind::Codex, agent);
        spec.env.retain(|(k, _)| k != "KIWI_AS");
        spec.env.push(("FAKE_LOG_IDENTITY".into(), "1".into()));
        spec.env.push(("CHANNELS_HOME".into(), "/kiwi".into()));
        spec.env.extend(identity(agent));
        w.sup
            .add(agent, Launch::Headless(spec), session.map(str::to_owned));
        w.sup.deliver(agent, format!("hi {agent}"));
        w.spawned(agent).await;
        assert!(ok(&w.answer(agent).await));
    }

    let log = w.log();
    let processes: Vec<&Value> = log.iter().filter(|l| l["ev"] == "spawn").collect();
    assert_eq!(processes.len(), 1);
    assert_eq!(
        processes[0]["kiwi"],
        serde_json::json!({ "CHANNELS_HOME": "/kiwi", "KIWI_HEADLESS": "shared" })
    );
    let threads: Vec<&Value> = log.iter().filter(|l| l["ev"] == "thread").collect();
    assert_eq!(threads.len(), 3);
    assert_eq!(threads[2]["resumed"], true);
    for (thread, agent) in threads.into_iter().zip(agents) {
        let set = &thread["config"]["shell_environment_policy.set"];
        for (k, v) in identity(agent) {
            assert_eq!(set[&k], v, "{agent} {k}");
        }
    }
    w.sup.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn acp_and_pi_agents_run_through_the_supervisor() {
    let mut w = World::new("acp", knobs());
    for (kind, agent) in [
        (HarnessKind::Opencode, "oc"),
        (HarnessKind::Grok, "gk"),
        (HarnessKind::Pi, "pi"),
    ] {
        w.add(kind, agent, None);
        w.sup.deliver(agent, format!("hello {agent}"));
        w.spawned(agent).await;
        assert!(ok(&w.answer(agent).await));
        assert_eq!(w.said(agent), [format!("echo: hello {agent}")]);
        let session = w.parked(agent).await;
        assert!(session.is_some());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn work_owed_outlives_a_restart_that_finds_no_program() {
    let mut w = World::new("vanished", knobs());
    let bin = w.dir.join("claude");
    std::os::unix::fs::symlink(FAKE, &bin).unwrap();
    let mut spec = w.spec(HarnessKind::Claude, "wren");
    spec.bin = bin.clone();
    w.sup.add("wren", Launch::Headless(spec), None);
    w.instructions("INSTRUCTIONS\n\nBOARD A", "BOARD A");
    w.sup.deliver("wren", "USER #crash");
    w.until("exit", |e| {
        matches!(
            e,
            SupEvent::Agent {
                event: AgentEvent::Exit { .. },
                ..
            }
        )
    })
    .await;
    std::fs::remove_file(&bin).unwrap();
    for _ in 0..2 {
        w.until("failure", |e| matches!(e, SupEvent::Failed { .. }))
            .await;
        w.until("revive", |e| matches!(e, SupEvent::Reviving { .. }))
            .await;
        w.remind("wren", told("BOARD B"));
    }
    std::os::unix::fs::symlink(FAKE, &bin).unwrap();
    assert!(ok(&w.answer("wren").await));
    let said = w.said("wren").join("\n");
    let count = |what: &str| said.matches(what).count();
    assert_eq!((count("INSTRUCTIONS"), count("USER")), (1, 1), "{said}");
    assert_eq!((count("BOARD A"), count("BOARD B")), (0, 1), "{said}");
    assert_eq!(w.sup.status().await[0].owed, 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_harness_that_cant_start_is_reported() {
    let mut w = World::new("missing", knobs());
    let mut spec = w.spec(HarnessKind::Claude, "wren");
    spec.bin = "/nonexistent/claude".into();
    w.sup.add("wren", Launch::Headless(spec), None);
    w.sup.deliver("wren", "hello");
    let failed = w
        .until("failure", |e| matches!(e, SupEvent::Failed { .. }))
        .await;
    assert!(
        matches!(failed, SupEvent::Failed { error, .. } if error.contains("/nonexistent/claude"))
    );
    assert_eq!(w.sup.status().await[0].state, AgentState::Parked);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_interactive_harness_in_a_tmux_pane_is_typed_to_and_its_turn_end_seen() {
    if std::process::Command::new("tmux")
        .arg("-V")
        .output()
        .is_err()
    {
        eprintln!("no tmux here: skipped");
        return;
    }
    use kiwi_harness::tmux::{TmuxHarness, TmuxSpec};
    let mut w = World::new(
        "tmux",
        Knobs {
            park_after: None,
            ..knobs()
        },
    );
    let socket = w.dir.join("tmux.sock");
    let mut spec = TmuxSpec::new(
        TmuxHarness::Other(vec![FAKE.into(), "tty".into()]),
        FAKE,
        &w.dir,
        &socket,
    );
    spec.settle = Duration::from_millis(300);
    spec.env = agent_env(
        outside_env(),
        &[("FAKE_LOG", w.log_path().to_str().unwrap())],
        None,
    );
    w.sup.add("wren", Launch::Tmux(spec), None);
    w.sup.deliver("wren", "hello pane");
    let (pid, ..) = w.spawned("wren").await;
    w.until("start", |e| {
        matches!(
            e,
            SupEvent::Agent {
                event: AgentEvent::Started { .. },
                ..
            }
        )
    })
    .await;
    assert!(ok(&w.answer("wren").await));
    w.sup.deliver("wren", "second");
    assert!(ok(&w.answer("wren").await));
    let inputs: Vec<Value> = w
        .log()
        .into_iter()
        .filter(|l| l["ev"] == "input")
        .map(|l| l["text"].clone())
        .collect();
    assert_eq!(inputs, ["hello pane", "second"]);
    w.sup.end("wren");
    w.until("end", |e| matches!(e, SupEvent::Ended { .. }))
        .await;
    assert!(gone(pid).await);
    let _ = std::process::Command::new("tmux")
        .arg("-S")
        .arg(&socket)
        .arg("kill-server")
        .status();
}

#[tokio::test]
async fn a_turn_says_which_messages_of_people_it_answered() {
    let mut w = World::new("answering", knobs());
    for kind in [HarnessKind::Claude, HarnessKind::Codex] {
        let agent = format!("{kind:?}");
        w.add(kind, &agent, None);
        w.sup.say(agent.as_str(), "hello".into(), "m-1");
        let said = w
            .until("an answering", |e| matches!(e, SupEvent::Answering { .. }))
            .await;
        let ids = vec!["m-1".to_owned()];
        assert_eq!(
            said,
            SupEvent::Answering {
                agent: agent.clone(),
                ids
            }
        );
        w.answer(&agent).await;
        w.sup.deliver(agent.as_str(), "a schedule");
        w.answer(&agent).await;
        let named = w
            .seen
            .iter()
            .filter(|e| matches!(e, SupEvent::Answering { agent: a, .. } if *a == agent))
            .count();
        assert_eq!(named, 1, "a turn nobody started names no message");
    }
    w.sup.shutdown().await;
}
