use super::*;
use crate::agent::Ctl;
use crate::store::Store;
use crate::{Daemon, Plugins};

const OLD_TABLE: &str = "CREATE TABLE agents (
  channel TEXT NOT NULL, agent TEXT NOT NULL,
  dir TEXT NOT NULL, harness TEXT NOT NULL,
  model TEXT, effort TEXT, session TEXT,
  worktree TEXT, relay TEXT, room TEXT, brief TEXT, at INTEGER NOT NULL,
  PRIMARY KEY (channel, agent)
)";

#[derive(Default)]
struct Asked(Mutex<Vec<WakeAsk>>);
impl Harness for Asked {
    fn wake(&self, ask: WakeAsk) -> Result<(), String> {
        self.0.lock().unwrap().push(ask);
        Ok(())
    }
}

impl Asked {
    fn wren(&self) -> Vec<WakeAsk> {
        let all = self.0.lock().unwrap();
        all.iter().filter(|a| a.agent == "wren").cloned().collect()
    }
}

struct Restarted {
    relay: Arc<FakeRelay>,
    key: String,
    asked: Arc<Asked>,
    daemon: Daemon,
    wren: AgentHandle,
    seq: u64,
    _home: tempfile::TempDir,
}

impl Restarted {
    async fn with(harness: &str) -> Restarted {
        Restarted::in_session(harness, Some("s-1")).await
    }

    async fn in_session(harness: &str, session: Option<&str>) -> Restarted {
        let key = new_channel_key();
        let relay = FakeRelay::start(&["wren"], &key).await;
        let home = relay.home(&key);
        let db = rusqlite::Connection::open(home.path().join("kiwi.db")).unwrap();
        db.execute_batch(OLD_TABLE).unwrap();
        db.execute(
            "INSERT INTO agents VALUES ('main', 'wren', ?1, ?2, 'm-1', 'high', ?5, NULL, ?3, ?4, 'you review', 1)",
            rusqlite::params![home.path().to_str(), harness, relay.url, ROOM, session],
        )
        .unwrap();
        drop(db);
        let asked = Arc::new(Asked::default());
        let plugins = Plugins {
            dialer: Arc::new(ProtoKeys {
                home: home.path().to_owned(),
            }),
            harness: asked.clone(),
            ..Plugins::default()
        };
        let daemon = Daemon::start(home.path(), plugins).await.unwrap();
        let wren = daemon.shared.agent("main", "wren").unwrap();
        until("the link opened", || {
            wren.state.lock().unwrap().link == "open"
        })
        .await;
        Restarted {
            relay,
            key,
            asked,
            daemon,
            wren,
            seq: 3,
            _home: home,
        }
    }

    async fn hears(&mut self, m: Value) {
        self.seq += 1;
        self.relay.say(self.seq, 0, &self.key, m);
        until("it was heard", || self.wren.head() == self.seq).await;
    }

    async fn wakes_for(&mut self, m: Value) {
        let before = self.asked.wren().len();
        self.hears(m.clone()).await;
        until(&format!("a wake for {m}"), || {
            self.asked.wren().len() > before
        })
        .await;
        let ask = self.asked.wren().pop().unwrap();
        assert!(ask.headless);
        assert_eq!(ask.why, agent::UNREAD_MESSAGES);
    }

    async fn sleeps_through(&mut self, all: &[Value]) {
        let before = self.asked.wren().len();
        for m in all {
            self.hears(m.clone()).await;
        }
        tokio::time::sleep(agent::WAKE_DELAY + Duration::from_millis(500)).await;
        assert_eq!(self.asked.wren().len(), before, "woken by one of {all:?}");
    }
}

fn event(from: &str, op: &str) -> Value {
    json!({"from": from, "kind": "event", "ev": {"op": op}})
}

#[tokio::test]
async fn an_agent_an_older_kiwi_saved_is_not_woken_by_its_own_turns_after_a_restart() {
    let mut r = Restarted::with("claude").await;
    until("it looked for what it missed", || r.asked.wren().len() == 1).await;
    r.sleeps_through(&[
        event("wren", "turn"),
        event("kit", "turn"),
        event("kit", "hello"),
        event("kit", "card"),
        event("kit", "member"),
        json!({"from": "wren", "text": "done"}),
    ])
    .await;

    for to in [
        json!(["wren"]),
        json!(["*"]),
        json!(["role:reviewer"]),
        json!([]),
    ] {
        r.wakes_for(json!({"from": "kit", "to": to, "text": "for you"}))
            .await;
    }
    r.wakes_for(json!({"from": "kit", "to": ["ash"], "text": "ask @wren too"}))
        .await;

    let before = r.asked.wren().len();
    r.wren.tell(Ctl::Brief("stand up".to_owned().into()));
    until("the brief woke it", || r.asked.wren().len() > before).await;
    assert_eq!(r.asked.wren().pop().unwrap().why, "stand up");
    r.daemon.shared.stop();
}

#[tokio::test]
async fn an_agent_whose_first_turn_never_came_gets_its_brief_after_a_restart() {
    let briefed = |r: &Restarted| {
        let all = r.asked.wren();
        all.iter()
            .filter(|a| a.why.is_empty() && a.standing.is_some())
            .filter(|a| a.session.is_none() && a.brief.as_deref() == Some("you review"))
            .count()
    };
    let r = Restarted::in_session("claude", None).await;
    until("it got its brief", || briefed(&r) == 1).await;
    r.daemon.shared.stop();

    for (harness, session) in [("claude", Some("s-1")), ("none", None)] {
        let r = Restarted::in_session(harness, session).await;
        tokio::time::sleep(Duration::from_millis(800)).await;
        assert_eq!(briefed(&r), 0, "{harness} {session:?}");
        r.daemon.shared.stop();
    }
}

#[tokio::test]
async fn a_joined_seat_is_not_taken_for_a_managed_agent_after_a_restart() {
    let r = Restarted::with("none").await;
    assert!(!r.wren.spec.headless);
    tokio::time::sleep(Duration::from_millis(800)).await;
    assert!(r.asked.wren().is_empty(), "nothing came in");
    r.daemon.shared.stop();
}

#[test]
fn a_saved_agent_comes_back_with_everything_its_row_says() {
    let store = Store::memory().unwrap();
    let row = crate::store::AgentRow {
        channel: "main".into(),
        agent: "wren".into(),
        dir: "/w".into(),
        harness: "claude".into(),
        model: Some("m-1".into()),
        effort: Some("high".into()),
        session: Some("s-1".into()),
        worktree: Some("/t".into()),
        relay: Some("http://r".into()),
        room: Some(ROOM.into()),
        brief: Some("you review".into()),
        at: 1,
    };
    store.put_agent(&row).unwrap();
    let spec = crate::builtin::spec_of(&store.agents().unwrap()[0]);
    let seat = spec.seat.unwrap();
    assert_eq!(
        (seat.relay.as_str(), seat.room.as_str()),
        ("http://r", ROOM)
    );
    assert_eq!(spec.model.as_deref(), Some("m-1"));
    assert_eq!(spec.effort.as_deref(), Some("high"));
    assert_eq!(spec.session.as_deref(), Some("s-1"));
    assert_eq!(spec.worktree.as_deref(), Some(Path::new("/t")));
    assert_eq!(spec.brief.as_deref(), Some("you review"));
    for harness in ["claude", "codex", "opencode", "gemini", "kimi", "grok"] {
        let row = crate::store::AgentRow {
            harness: harness.into(),
            ..row.clone()
        };
        assert!(crate::builtin::spec_of(&row).headless, "{harness}");
    }
}
