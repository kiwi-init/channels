use crate::keys::ProtoKeys;
use crate::rekey_tests::{FakeRelay, ROOM};
use crate::session::admit;
use crate::session::state::Reading;
use crate::store::{AgentRow, now_ms};
use crate::tests::{Client, Rec};
use crate::{Daemon, Plugins};
use kiwi_core::agent_state::Delivery;
use kiwi_core::finished::{End, is_ended};
use kiwi_proto::Identity;
use kiwi_proto::crypto::new_channel_key;
use serde_json::{Value, json};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

const ENDED_AT: i64 = 10_000_000;
const TICK: Duration = Duration::from_millis(50);

struct Woken {
    d: Daemon,
    wakes: Arc<Rec>,
}

impl std::ops::Deref for Woken {
    type Target = Daemon;
    fn deref(&self) -> &Daemon {
        &self.d
    }
}

impl Woken {
    fn wakes_of(&self, name: &str) -> Vec<String> {
        let asks = self.wakes.0.lock().unwrap();
        let mine = asks.iter().filter(|ask| ask.agent == name);
        mine.map(|ask| ask.why.clone()).collect()
    }
}

async fn daemon(home: &Path) -> Woken {
    let dialer = Arc::new(ProtoKeys {
        home: home.to_owned(),
    });
    let wakes = Arc::new(Rec(Mutex::default()));
    let plugins = Plugins {
        dialer,
        harness: wakes.clone(),
        ..Plugins::default()
    };
    let d = Daemon::start(home, plugins).await.unwrap();
    Woken { d, wakes }
}

async fn end(d: Woken) {
    d.shared.stop();
    d.d.wait().await;
}

fn signed(by: &Identity, seq: u64, ts: i64, kind: &str, body: &str, ev: Value) -> Value {
    let mut m = json!({
        "v": 1, "id": format!("m{seq}"), "from": by.name, "kind": kind, "body": body, "ts": ts,
    });
    if !ev.is_null() {
        m["ev"] = ev;
    }
    Value::Object(by.sign(m.as_object().unwrap()).unwrap())
}

struct Here {
    relay: Arc<FakeRelay>,
    key: String,
    home: tempfile::TempDir,
}

impl Here {
    async fn with(names: &[&str], ended: &[&str]) -> Here {
        Here::ended_at(ENDED_AT, names, ended).await
    }

    async fn ended_at(at: i64, names: &[&str], ended: &[&str]) -> Here {
        let key = new_channel_key();
        let relay = FakeRelay::start(names, &key).await;
        let home = relay.home(&key);
        let here = Here { relay, key, home };
        (4..).zip(ended).for_each(|(seq, name)| {
            let ev = json!({"op": "fact.set", "key": format!("ended.{name}"), "value": "done"});
            let m = signed(&here.relay.owner, seq, at, "event", "", ev);
            here.relay.say_at(at, seq, 0, &here.key, m);
        });
        here
    }

    fn text(&self, seq: u64, epoch: u64, key: &str, body: &str) {
        let m = signed(&self.relay.owner, seq, 9, "msg", body, Value::Null);
        self.relay.say(seq, epoch, key, m);
    }

    fn change_settings(&self, change: impl FnOnce(&mut Value)) {
        let file = self.home.path().join("config.json");
        let text = std::fs::read_to_string(&file).unwrap();
        let mut config: Value = serde_json::from_str(&text).unwrap();
        change(&mut config);
        std::fs::write(&file, config.to_string()).unwrap();
    }

    async fn lets_in(&self) {
        let (home, owner) = (self.home.path(), &self.relay.owner);
        let url = admit::tests::admitting(home, ROOM, owner, &self.key).await;
        self.relay.admits_through(&url);
    }

    fn times_asked(&self) -> u64 {
        crate::admitter::times_asked(self.home.path())
    }

    fn looks(&self) -> bool {
        self.times_asked() > 0
    }

    async fn is_let_in(&self) {
        let elsewhere = tempfile::tempdir().unwrap();
        let machine = |home: &Path| home.join("machine.json");
        std::fs::copy(machine(self.home.path()), machine(elsewhere.path())).unwrap();
        let (home, url, owner) = (elsewhere.path(), self.relay.url(), &self.relay.owner);
        let joined = admit::tests::asks_to_join(home, url, ROOM, owner, None).await;
        assert_eq!(joined.keys.get("0"), Some(&json!(self.key)));
    }

    async fn daemon(&self) -> Woken {
        daemon(self.home.path()).await
    }
}

fn open(d: &Daemon) -> Vec<String> {
    let agents = d.shared.agents.lock().unwrap();
    let seats = agents.iter().filter(|(_, h)| h.spec.seat.is_some());
    seats.map(|((_, name), _)| name.clone()).collect()
}

fn link(d: &Daemon, name: &str) -> &'static str {
    let h = d.shared.agent("main", name);
    h.map_or("closed", |h| h.state.lock().unwrap().link)
}

async fn until(what: &str, ok: impl Fn() -> bool) {
    let waited = tokio::time::timeout(Duration::from_secs(15), async {
        while !ok() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    });
    assert!(waited.await.is_ok(), "timed out waiting for {what}");
}

async fn is_open(d: &Daemon, name: &str) {
    until("the seat to open", || link(d, name) == "open").await;
}

async fn comes_to(d: &Daemon, want: &[&str]) {
    let waited = tokio::time::timeout(Duration::from_secs(20), async {
        while open(d) != want {
            d.shared.tend_soon();
            tokio::time::sleep(TICK).await;
        }
    });
    let there = waited.await.is_ok();
    assert!(there, "open: {:?}, wanted: {want:?}", open(d));
}

async fn stays(d: &Daemon, want: &[&str]) {
    let mut ticks = 8;
    while ticks > 0 {
        assert_eq!(open(d), want);
        d.shared.tend_soon();
        tokio::time::sleep(TICK).await;
        ticks -= 1;
    }
    assert_eq!(open(d), want);
}

fn has_ended(d: &Daemon, names: &[&str]) {
    let ends = names.iter();
    let ends = ends.map(|n| {
        let end = End {
            seq: 4,
            at: ENDED_AT,
            joined: 1,
        };
        (n.to_string(), end)
    });
    let reading = Reading {
        head: 4,
        ends: ends.collect(),
        began: Some(tokio::time::Instant::now()),
    };
    d.shared.ended.learn(&d.shared.store, ROOM, &reading);
}

fn joins_again(d: &Daemon, name: &str) {
    d.shared.ended.comes_back(&d.shared.store, ROOM, name);
    d.shared.sync_seats();
}

async fn bodies(d: &Daemon, name: &str) -> Vec<String> {
    let seat = d.shared.session("main", name).unwrap();
    let mut s = seat.lock().await;
    let view = s.state_to_read(&d.shared.store, now_ms()).await.unwrap();
    let said = view.messages.iter().map(|m| m.body.clone());
    said.filter(|b| !b.is_empty()).collect()
}

async fn takes_unread(d: &Daemon, name: &str) -> Vec<String> {
    let seat = d.shared.session("main", name).unwrap();
    let mut s = seat.lock().await;
    s.look_again();
    let store = &d.shared.store;
    let all = Delivery::default();
    let u = s.unread(store, now_ms(), &all).await.unwrap();
    s.commit(store, &u, None).await;
    let said = u.messages.iter().map(|m| m.body.clone());
    said.filter(|b| !b.is_empty()).collect()
}

#[tokio::test]
async fn ended_agents_lose_their_seat_and_the_next_start_opens_only_the_living() {
    let here = Here::with(&["ash", "kit", "wren"], &["ash", "wren"]).await;
    let d = here.daemon().await;
    assert_eq!(open(&d), ["ash", "kit", "wren"]);
    comes_to(&d, &["kit"]).await;
    end(d).await;
    let d = here.daemon().await;
    assert_eq!(open(&d), ["kit"]);
    let keys = ProtoKeys {
        home: here.home.path().to_owned(),
    };
    assert!(keys.identity(ROOM, "ash").is_some());
    end(d).await;
}

#[tokio::test]
async fn when_all_ended_the_same_one_stays_until_it_is_removed() {
    let all = ["ash", "kit", "wren"];
    let here = Here::with(&all, &all).await;
    let d = here.daemon().await;
    comes_to(&d, &["ash"]).await;
    end(d).await;
    let d = here.daemon().await;
    assert_eq!(open(&d), ["ash"]);
    is_open(&d, "ash").await;
    here.relay.remove("ash");
    is_open(&d, "kit").await;
    assert_eq!(link(&d, "ash"), "gone");
    stays(&d, &["ash", "kit"]).await;
    end(d).await;
}

#[tokio::test]
async fn who_asks_to_join_is_let_in_through_the_only_seat() {
    let all = ["ash", "wren"];
    let here = Here::with(&all, &all).await;
    here.lets_in().await;
    let d = here.daemon().await;
    comes_to(&d, &["ash"]).await;
    is_open(&d, "ash").await;
    until("the start's own look to end", || !here.looks()).await;
    here.is_let_in().await;
    end(d).await;
}

#[tokio::test]
async fn who_asks_to_join_while_the_only_seat_is_removed_is_let_in_through_the_next_one() {
    let all = ["ash", "kit"];
    let here = Here::with(&all, &all).await;
    here.lets_in().await;
    let d = here.daemon().await;
    comes_to(&d, &["ash"]).await;
    is_open(&d, "ash").await;
    until("the start's own look to end", || !here.looks()).await;
    here.relay.opens_no_seat(true);
    here.relay.remove("ash");
    until("the seat to be gone", || link(&d, "ash") == "gone").await;
    let nobody_heard = async {
        until("the request", || here.relay.asks() == 1).await;
        assert!(!here.looks() && link(&d, "kit") != "open");
        here.relay.opens_no_seat(false);
    };
    tokio::join!(here.is_let_in(), nobody_heard);
    assert_eq!(link(&d, "kit"), "open");
    end(d).await;
}

#[tokio::test]
async fn a_look_that_began_before_the_next_seat_asked_does_not_answer_for_it() {
    let all = ["ash", "kit"];
    let here = Here::with(&all, &all).await;
    here.lets_in().await;
    let d = here.daemon().await;
    comes_to(&d, &["ash"]).await;
    is_open(&d, "ash").await;
    until("the start's own look to end", || !here.looks()).await;
    here.relay.holds_the_machine(true);
    let next_seat_asks = async {
        until("the look to be held", || here.relay.machine_is_held()).await;
        let before = here.times_asked();
        here.relay.remove("ash");
        until("the next seat to ask", || here.times_asked() > before).await;
        assert_eq!(link(&d, "kit"), "open");
        here.relay.holds_the_machine(false);
    };
    tokio::join!(here.is_let_in(), next_seat_asks);
    end(d).await;
}

#[tokio::test]
async fn a_relay_that_is_away_closes_nothing_and_the_channel_is_read_once_it_is_back() {
    let here = Here::with(&["kit", "wren"], &["wren"]).await;
    here.relay.set_away(true);
    let d = here.daemon().await;
    stays(&d, &["kit", "wren"]).await;
    here.relay.set_away(false);
    comes_to(&d, &["kit"]).await;
    end(d).await;
}

#[tokio::test]
async fn a_reading_that_failed_is_tried_again() {
    let here = Here::with(&["kit", "wren"], &["wren"]).await;
    let d = here.daemon().await;
    is_open(&d, "kit").await;
    is_open(&d, "wren").await;
    here.relay.set_away(true);
    stays(&d, &["kit", "wren"]).await;
    assert!(!d.shared.seats_asked.lock().unwrap().is_empty());
    let [kit, wren] = ["kit", "wren"].map(|name| d.shared.session("main", name).unwrap());
    drop((kit.lock().await, wren.lock().await));
    here.relay.set_away(false);
    comes_to(&d, &["kit"]).await;
    end(d).await;
}

#[tokio::test]
async fn no_seat_closes_before_the_one_that_stays_is_connected() {
    let all = ["ash", "wren"];
    let here = Here::with(&all, &all).await;
    here.relay.set_away(true);
    let d = here.daemon().await;
    has_ended(&d, &all);
    stays(&d, &all).await;
    here.relay.set_away(false);
    comes_to(&d, &["ash"]).await;
    assert_eq!(link(&d, "ash"), "open");
    end(d).await;
}

#[tokio::test]
async fn in_the_middle_of_the_first_closing_a_message_a_wake_and_a_stop_lose_nothing() {
    let names: Vec<String> = (10..36).map(|n| format!("a{n}")).collect();
    let names: Vec<&str> = names.iter().map(String::as_str).collect();
    let here = Here::with(&names, &[]).await;
    let d = here.daemon().await;
    has_ended(&d, &names[1..]);
    is_open(&d, "a10").await;
    d.shared.tend_seats();
    assert_eq!(open(&d).len(), 16);
    assert_eq!(
        (link(&d, "a11"), link(&d, "a12"), link(&d, "a20")),
        ("closed", "closed", "closed")
    );

    here.text(9, 0, &here.key, "@a11 one last thing");
    let store = &d.shared.store;
    store
        .add_schedule("main", "a12", "look again", None, now_ms())
        .unwrap();
    d.shared.clock.notify_one();
    until("the wake", || !d.wakes_of("a12").is_empty()).await;
    assert!(d.wakes_of("a12").contains(&"look again".to_owned()));
    assert!(store.schedules().unwrap().is_empty());
    assert_eq!(bodies(&d, "a11").await, ["@a11 one last thing"]);
    assert_eq!(link(&d, "a11"), "closed");
    assert_eq!(open(&d).len(), 17);
    end(d).await;

    let d = here.daemon().await;
    assert_eq!(open(&d), ["a10"]);
    assert_eq!(takes_unread(&d, "a11").await, ["@a11 one last thing"]);
    end(d).await;
}

#[tokio::test]
async fn a_message_opens_no_seat_but_a_join_does() {
    let here = Here::with(&["kit", "wren"], &["wren"]).await;
    let d = here.daemon().await;
    comes_to(&d, &["kit"]).await;
    here.text(9, 0, &here.key, "@wren are you there?");
    assert_eq!(bodies(&d, "wren").await, ["@wren are you there?"]);
    stays(&d, &["kit"]).await;
    assert!(d.shared.rests("main", "wren"));
    joins_again(&d, "wren");
    stays(&d, &["kit", "wren"]).await;
    end(d).await;
}

#[tokio::test]
async fn whoever_can_still_be_woken_keeps_the_seat() {
    let all = ["ash", "fern", "hazel", "ivy", "kit", "wren"];
    let here = Here::with(&all, &all[..5]).await;
    here.change_settings(|config| {
        config["bindings"]["/ash"] = json!({"alias": "main", "as": "ash", "at": ENDED_AT + 1});
        config["bindings"]["/fern"] = json!({"alias": "main", "as": "fern", "at": 8});
    });
    let d = here.daemon().await;
    let store = &d.shared.store;
    let later = now_ms() + 3_600_000;
    store
        .add_schedule("main", "hazel", "look", None, later)
        .unwrap();
    let listener = json!({"channel": "main", "agent": "ivy"});
    d.shared.held.lock().unwrap().push((1, listener));
    let row = AgentRow {
        channel: "main".into(),
        agent: "kit".into(),
        dir: here.home.path().to_string_lossy().into_owned(),
        harness: "codex".into(),
        model: None,
        effort: None,
        session: None,
        worktree: None,
        relay: None,
        room: None,
        brief: None,
        at: 1,
    };
    store.put_agent(&row).unwrap();
    let kept = ["ash", "hazel", "ivy", "kit", "wren"];
    comes_to(&d, &kept).await;
    stays(&d, &kept).await;
    end(d).await;
}

#[tokio::test]
async fn who_joined_just_before_the_end_counts_as_ended_but_keeps_the_seat_for_an_hour() {
    let at = now_ms() - 600_000;
    let here = Here::ended_at(at, &["ash", "kit", "wren"], &["ash", "wren"]).await;
    here.relay.joined_at("ash", at - 60_000);
    here.relay.joined_at("wren", at - 3_600_000);
    let d = here.daemon().await;
    comes_to(&d, &["ash", "kit"]).await;
    stays(&d, &["ash", "kit"]).await;
    let seat = d.shared.session("main", "kit").unwrap();
    let mut s = seat.lock().await;
    let view = s.state_to_read(&d.shared.store, now_ms()).await.unwrap();
    assert!(is_ended(&view.state, "ash") && is_ended(&view.state, "wren"));
    drop(s);
    end(d).await;
}

fn short_lived(here: &Here, at: i64, names: &[&str]) {
    let joined = names.iter();
    joined.for_each(|name| here.relay.joined_at(name, at - 60_000));
    let pid = std::process::id();
    let started = crate::hooks::procs::start_now(pid);
    here.change_settings(|config| {
        config["bindings"] = json!({
            "/wren": {"alias": "main", "as": "wren", "at": at - 1_000},
            "/fern": {"alias": "main", "as": "fern", "at": at - 1_000, "pid": pid, "started": started},
        });
    });
}

#[tokio::test]
async fn a_short_lived_agent_loses_the_seat_an_hour_after_its_end_unless_it_still_needs_it() {
    let all = ["ash", "fern", "hazel", "kit", "wren"];
    let ended = ["ash", "fern", "hazel", "wren"];
    let at = now_ms() - 600_000;
    let here = Here::ended_at(at, &all, &ended).await;
    short_lived(&here, at, &ended);
    let d = here.daemon().await;
    joins_again(&d, "ash");
    let hold = d.shared.door.hold("main", "hazel");
    stays(&d, &all).await;
    let later = &d.shared.ended.later;
    later.store(
        kiwi_core::finished::DOUBT_LASTS_MS,
        std::sync::atomic::Ordering::SeqCst,
    );
    comes_to(&d, &["ash", "fern", "hazel", "kit"]).await;
    stays(&d, &["ash", "fern", "hazel", "kit"]).await;
    drop(hold);
    end(d).await;
}

#[tokio::test]
async fn a_short_lived_agent_that_ended_long_ago_gets_no_seat_at_the_next_start() {
    let at = now_ms() - 7_200_000;
    let here = Here::ended_at(at, &["fern", "kit", "wren"], &["fern", "wren"]).await;
    short_lived(&here, at, &["fern", "wren"]);
    let d = here.daemon().await;
    comes_to(&d, &["fern", "kit"]).await;
    end(d).await;
    let d = here.daemon().await;
    assert_eq!(open(&d), ["fern", "kit"]);
    stays(&d, &["fern", "kit"]).await;
    end(d).await;
}

#[tokio::test]
async fn any_folder_whose_session_still_runs_keeps_the_seat() {
    let here = Here::with(&["ash", "kit", "wren"], &["ash", "wren"]).await;
    let mut session = std::process::Command::new("sleep")
        .arg("60")
        .spawn()
        .unwrap();
    let pid = session.id();
    let started = crate::hooks::procs::start_now(pid);
    here.change_settings(|config| {
        config["bindings"] = json!({
            "/older": {"alias": "main", "as": "wren", "at": ENDED_AT - 2_000, "pid": pid, "started": started},
            "/later": {"alias": "main", "as": "wren", "at": ENDED_AT - 1_000, "pid": pid, "started": "earlier"},
        });
    });
    let d = here.daemon().await;
    comes_to(&d, &["kit", "wren"]).await;
    stays(&d, &["kit", "wren"]).await;
    session.kill().unwrap();
    session.wait().unwrap();
    comes_to(&d, &["kit"]).await;
    end(d).await;
}

#[tokio::test]
async fn a_listener_on_the_socket_keeps_the_seat_and_opens_a_closed_one() {
    let here = Here::with(&["fern", "kit", "wren"], &["fern", "wren"]).await;
    let d = here.daemon().await;
    let listen = |name: &str| json!({"channel": "main", "as": name, "cursor": 0});
    let mut wren = Client::new(here.home.path()).await;
    assert_eq!(wren.call("listen", listen("wren")).await["ok"], true);
    comes_to(&d, &["kit", "wren"]).await;
    d.shared.door.asked_long_ago();
    let seat = d.shared.agent("main", "wren").unwrap();
    stays(&d, &["kit", "wren"]).await;
    assert!(!*seat.done.borrow());
    let mut fern = Client::new(here.home.path()).await;
    assert_eq!(fern.call("listen", listen("fern")).await["ok"], true);
    assert_eq!(open(&d), ["fern", "kit", "wren"]);

    here.text(20, 0, &here.key, "still here");
    hears(&mut wren, "still here").await;
    hears(&mut fern, "still here").await;
    end(d).await;
}

async fn hears(client: &mut Client, body: &str) {
    while client.line().await["message"]["body"] != body {}
}

#[tokio::test]
async fn a_listener_goes_on_when_its_seat_is_opened_anew_and_is_told_when_it_is_gone() {
    let here = Here::with(&["kit", "wren"], &[]).await;
    let d = here.daemon().await;
    is_open(&d, "wren").await;
    let mut wren = Client::new(here.home.path()).await;
    let listen = json!({"channel": "main", "as": "wren", "cursor": 0});
    assert_eq!(wren.call("listen", listen).await["ok"], true);
    let row = AgentRow {
        channel: "main".into(),
        agent: "wren".into(),
        dir: here.home.path().to_string_lossy().into_owned(),
        harness: "none".into(),
        model: None,
        effort: None,
        session: None,
        worktree: None,
        relay: Some(here.relay.url().to_owned()),
        room: Some(ROOM.to_owned()),
        brief: None,
        at: 1,
    };
    d.shared.host(&row);
    here.text(20, 0, &here.key, "after the change");
    hears(&mut wren, "after the change").await;

    let gone = d.shared.agent("main", "wren").unwrap();
    d.shared.close_seat("main", "wren");
    let ids = here.home.path().join("identities").join(ROOM);
    std::fs::remove_file(ids.join("wren.json")).unwrap();
    gone.tell(crate::agent::Ctl::Stop);
    drop(gone);
    let why = crate::agent::no_seat("wren", "main");
    assert_eq!(wren.line().await["error"], why);
    end(d).await;
}

#[tokio::test]
async fn status_asked_by_a_closed_seat_shows_the_open_one() {
    let here = Here::with(&["kit", "wren"], &["wren"]).await;
    let d = here.daemon().await;
    comes_to(&d, &["kit"]).await;
    is_open(&d, "kit").await;
    let wait = Duration::from_millis(50);
    let who = crate::presence::who(&d.shared, "main", "wren", wait).await;
    let who: Vec<String> = who.ok().unwrap().into_keys().collect();
    assert_eq!(who, ["kit"]);
    end(d).await;
}

#[tokio::test]
async fn who_comes_back_after_two_key_changes_is_woken_by_the_backlog_and_reads_it_once() {
    let here = Here::with(&["ash", "wren"], &["ash", "wren"]).await;
    let d = here.daemon().await;
    comes_to(&d, &["ash"]).await;
    takes_unread(&d, "wren").await;
    end(d).await;
    let (k1, k2) = (new_channel_key(), new_channel_key());
    here.relay.rotate(1, &k1);
    here.text(9, 1, &k1, "@wren between");
    here.relay.rotate(2, &k2);
    here.text(10, 2, &k2, "@wren before");
    let (url, wakes) = crate::seat_wake::tests::webhook().await;
    let dialer = Arc::new(ProtoKeys {
        home: here.home.path().to_owned(),
    });
    let plugins = Plugins {
        dialer,
        supervise: true,
        ..Plugins::default()
    };
    let d = Daemon::start(here.home.path(), plugins).await.unwrap();
    assert_eq!(open(&d), ["ash"]);
    here.change_settings(|config| {
        let at = now_ms();
        config["bindings"] =
            json!({"/wren": {"alias": "main", "as": "wren", "harness": "grok-bot", "at": at}});
        config["wakeHooks"] = json!({"main/wren": {"url": url}});
    });
    joins_again(&d, "wren");
    let woken = || wakes.lock().unwrap().len();
    until("the wake", || woken() > 0).await;
    let wake = wakes.lock().unwrap()[0].clone();
    assert_eq!(
        (&wake["agent"], &wake["unread"]),
        (&json!("wren"), &json!(2))
    );
    assert_eq!(
        takes_unread(&d, "wren").await,
        ["@wren between", "@wren before"]
    );
    assert!(takes_unread(&d, "wren").await.is_empty());
    assert_eq!(woken(), 1);
    d.shared.stop();
    d.wait().await;
}

#[tokio::test]
async fn a_seat_is_found_by_its_room_whatever_the_channel_is_called() {
    let here = Here::with(&["kit", "wren"], &["wren"]).await;
    here.change_settings(|config| {
        config["channels"]["second"] = config["channels"]["main"].clone();
    });
    let d = here.daemon().await;
    comes_to(&d, &["kit"]).await;
    let mut wren = Client::new(here.home.path()).await;
    let listen = json!({"channel": "second", "as": "wren", "cursor": 0});
    assert_eq!(wren.call("listen", listen).await["ok"], true);
    here.text(20, 0, &here.key, "to both names");
    hears(&mut wren, "to both names").await;
    drop(wren);

    until("the listener to be gone", || {
        d.shared.door.asked_long_ago();
        !d.shared
            .door
            .wanted()
            .contains(&("second".into(), "wren".into()))
    })
    .await;
    comes_to(&d, &["kit"]).await;
    is_open(&d, "kit").await;
    let wait = Duration::from_millis(50);
    let who = crate::presence::who(&d.shared, "second", "wren", wait).await;
    assert!(who.ok().unwrap().contains_key("kit"));
    let store = &d.shared.store;
    store
        .add_schedule("second", "wren", "look again", None, now_ms())
        .unwrap();
    d.shared.clock.notify_one();
    until("the wake", || {
        d.wakes_of("wren").contains(&"look again".to_owned())
    })
    .await;
    assert!(store.schedules().unwrap().is_empty());
    end(d).await;
}

#[tokio::test]
async fn a_listener_is_told_at_once_that_its_agent_was_removed() {
    let here = Here::with(&["kit", "wren"], &[]).await;
    let d = here.daemon().await;
    is_open(&d, "wren").await;
    let mut wren = Client::new(here.home.path()).await;
    let listen = json!({"channel": "main", "as": "wren", "cursor": 20});
    assert_eq!(wren.call("listen", listen.clone()).await["ok"], true);
    here.relay.remove("wren");
    let told = tokio::time::timeout(Duration::from_secs(10), wren.line());
    let told = told.await.expect("the listener was told nothing");
    let why = crate::agent::no_seat("wren", "main");
    assert_eq!((&told["ok"], &told["error"]), (&json!(false), &json!(why)));
    let again = wren.call("listen", listen).await;
    assert_eq!(
        (&again["ok"], &again["error"]),
        (&json!(false), &json!(why))
    );
    end(d).await;
}

#[tokio::test]
async fn settings_that_cannot_be_read_close_nothing() {
    let here = Here::with(&["kit", "wren"], &["wren"]).await;
    let d = here.daemon().await;
    is_open(&d, "kit").await;
    has_ended(&d, &["wren"]);
    std::fs::write(here.home.path().join("config.json"), "{").unwrap();
    stays(&d, &["kit", "wren"]).await;
    end(d).await;
}
