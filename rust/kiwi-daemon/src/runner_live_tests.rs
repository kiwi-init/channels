use super::*;
use crate::agent::{DOC_LINE, Harness, UNREAD_MESSAGES, WakeAsk};
use crate::session::history::Access;
use crate::session::state::Session;
use crate::session::state::tests::{record, record_with, relay_counting, relay_with};
use crate::store::Store;
use crate::supervised::Supervised;
use kiwi_core::wire::Message;
use kiwi_proto::Identity;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const SAID: &str = "Stopped by the content policy, see https://help.example.com/policy";
const SHOWN: &str = "refused by the provider's content rules";
const NEXT_TRY: &str = " \u{b7} next try ";

#[test]
fn a_blocked_agent_is_tried_less_and_less_often_up_to_an_hour() {
    let minutes: Vec<u64> = (0..5)
        .map(|n| blocked_delay(n, RENUDGE_MS) / 60_000)
        .collect();
    assert_eq!(minutes, [10, 20, 40, 60, 60]);
}

fn message(seq: i64) -> Heard {
    Heard {
        message: seq,
        doc: 0,
    }
}

fn blocked(why: &str, fails: Option<u32>) -> Option<News> {
    let why = why.into();
    Some(News::Blocked { why, fails })
}

#[test]
fn three_failed_turns_in_a_row_block_and_one_good_turn_unblocks() {
    let mut l = Live::default();
    let no = Some("not signed in");
    assert_eq!(l.judge("wren", false, no), None);
    assert_eq!(l.judge("wren", false, no), None);
    assert_eq!(l.judge("wren", true, None), None);
    assert_eq!(l.judge("wren", false, no), None);
    assert_eq!(l.judge("wren", false, Some("interrupted")), None);
    assert_eq!(l.judge("wren", false, no), None);
    assert_eq!(
        l.judge("wren", false, no),
        blocked("not signed in", Some(3))
    );
    assert_eq!(l.judge("wren", false, Some("API Error: 529")), None);
    assert_eq!(
        l.blocked.as_deref(),
        Some("provider or network not reachable")
    );
    assert_eq!(l.judge("wren", false, Some("aborted")), None);
    assert!(l.blocked.is_some());
    assert_eq!(l.judge("wren", true, None), Some(News::Works { fails: 4 }));
    assert_eq!((l.blocked, l.fails), (None, 0));
}

#[test]
fn a_quota_blocks_at_once_even_when_the_turn_ended_well() {
    let mut l = Live {
        said: Some("Individual quota reached.".into()),
        ..Live::default()
    };
    let limit = "usage limit reached";
    assert_eq!(l.judge("wren", true, None), blocked(limit, None));
    assert_eq!(l.judge("wren", true, None), None);
    l.said = Some("The quota is fine now".into());
    assert_eq!(l.judge("wren", true, None), Some(News::Works { fails: 2 }));
    assert_eq!(l.judge("wren", true, None), None);

    let spent = Some("You've hit your usage limit.");
    assert_eq!(l.judge("wren", false, spent), blocked(limit, None));
}

#[test]
fn an_interrupted_turn_counts_neither_way_whatever_the_agent_said() {
    let mut l = Live {
        said: Some("Individual quota reached.".into()),
        ..Live::default()
    };
    for how in ["interrupted", "aborted", "cancelled"] {
        assert_eq!(l.judge("wren", false, Some(how)), None);
    }
    assert_eq!((l.blocked, l.fails, l.missed), (None, 0, false));
}

#[test]
fn a_recovery_waits_behind_the_blockage_nobody_heard_of_yet() {
    let blocked = blocked("no", None).unwrap();
    let works = News::Works { fails: 1 };
    let mut l = Live::default();
    assert!(l.queue(blocked.clone()));
    assert!(!l.queue(works.clone()));
    let news: Vec<News> = l.news.iter().map(|p| p.news.clone()).collect();
    assert_eq!(news, [blocked, works]);
}

#[test]
fn only_a_new_message_from_a_person_tries_a_blocked_agent_early_and_once_a_minute() {
    let start = Instant::now();
    let at = |secs: u64| start + Duration::from_secs(secs);
    let mut l = Live {
        blocked: Some("no".into()),
        retry_at: Some(at(600)),
        person_tried: message(5),
        ..Live::default()
    };
    let mut asks = |person, busy, secs| {
        l.busy = busy;
        let now = Wanted {
            person: message(person),
            ..Wanted::default()
        };
        l.start(&Start::Messages, Some(&now), RENUDGE_MS, at(secs))
    };
    assert_eq!(asks(5, false, 0), Try::Later);
    assert_eq!(asks(6, false, 0), Try::Now);
    assert_eq!(asks(6, false, 1), Try::Later);
    assert_eq!(asks(7, false, 20), Try::After(Duration::from_secs(40)));
    assert_eq!(asks(7, false, 60), Try::Now);
    assert_eq!(asks(7, false, 61), Try::Later);
    assert_eq!(asks(7, true, 700), Try::Later);
    let minute = Duration::from_secs(60);
    assert_eq!(asks(8, true, 700), Try::After(minute));
    assert_eq!(asks(8, false, 760), Try::Now);
    assert_eq!(asks(8, false, 761), Try::Now);
    assert_eq!((l.retries, l.busy), (1, true));
}

#[test]
fn a_message_from_the_lead_tries_a_blocked_agent_early_and_once_in_five_minutes() {
    let start = Instant::now();
    let at = |secs: u64| start + Duration::from_secs(secs);
    let mut l = Live {
        blocked: Some("no".into()),
        retry_at: Some(at(2_400)),
        planned_at: Some(at(2_400)),
        lead_tried: 5,
        ..Live::default()
    };
    let mut asks = |led, person, secs| {
        l.busy = false;
        let now = Wanted {
            led,
            person: message(person),
            ..Wanted::default()
        };
        l.start(&Start::Messages, Some(&now), RENUDGE_MS, at(secs))
    };
    let minute = Duration::from_secs(60);
    assert_eq!(asks(5, 0, 0), Try::Later);
    assert_eq!(asks(6, 0, 0), Try::Now);
    assert_eq!(asks(6, 0, 400), Try::Later);
    assert_eq!(asks(7, 0, 400), Try::Now);
    assert_eq!(asks(8, 0, 410), Try::After(minute));
    assert_eq!(asks(9, 0, 690), Try::After(Duration::from_secs(10)));
    assert_eq!(asks(9, 0, 700), Try::Now);
    assert_eq!(
        asks(9, 11, 710),
        Try::Now,
        "a person never waits for the lead"
    );
    assert_eq!(asks(10, 11, 770), Try::After(minute));
    assert_eq!(asks(10, 12, 770), Try::Now, "a person waits a minute");
    assert_eq!(l.retries, 0);
}

#[test]
fn the_end_of_a_limit_only_ever_brings_a_try_earlier() {
    let start = Instant::now();
    let at = |mins: u64| start + Duration::from_secs(mins * 60);
    let now = 1_798_841_520_000;
    let end = |mins: i64| now + mins * 60_000;
    let plan = |retries, ends: Vec<i64>| {
        let mut l = Live {
            blocked: Some("usage limit reached".into()),
            retries,
            limit_ends: ends,
            ..Live::default()
        };
        l.plan(RENUDGE_MS, start, now);
        l
    };
    let next = |retries, ends| plan(retries, ends).retry_at.unwrap();
    assert_eq!(next(2, vec![]), at(40));
    assert_eq!(next(2, vec![end(14)]), at(15));
    assert_eq!(next(2, vec![end(300), end(14)]), at(15));
    assert_eq!(next(2, vec![end(1)]), at(5), "never right after a refusal");
    assert_eq!(next(2, vec![end(60 * 24)]), at(40));
    assert_eq!(next(9, vec![end(60 * 24)]), at(60));

    let mut l = plan(2, vec![end(14)]);
    let wanted = Wanted::default();
    let retry = |l: &mut Live, mins| {
        let again = Start::Retry(l.generation);
        l.start(&again, Some(&wanted), RENUDGE_MS, at(mins))
    };
    assert_eq!(
        retry(&mut l, 5),
        Try::After(Duration::from_secs(10 * 60)),
        "it waits for the end"
    );
    assert_eq!(retry(&mut l, 15), Try::Now);
    l.busy = false;
    l.limit_ends.clear();
    l.plan(RENUDGE_MS, at(16), end(16));
    assert_eq!((l.retry_at, l.retries), (Some(at(40)), 2));
    assert_eq!(retry(&mut l, 40), Try::Now);
    l.busy = false;
    l.plan(RENUDGE_MS, at(41), end(41));
    assert_eq!((l.retry_at, l.retries), (Some(at(101)), 3));
}

#[test]
fn a_limit_keeps_its_end_and_a_good_turn_forgets_it() {
    let mut l = Live::default();
    let soon = jiff::Timestamp::now().as_second() + 600;
    let text = format!("Claude usage limit reached|{soon}");
    l.judge("wren", false, Some(&text));
    assert!(l.limited && l.limit_ends == [soon * 1_000]);
    l.judge("wren", false, Some("not signed in"));
    assert!(!l.limited && l.limit_ends.is_empty());
    l.judge("wren", false, Some(&text));
    l.judge("wren", true, None);
    assert!(!l.limited && l.limit_ends.is_empty() && l.planned_at.is_none());
    l.said = Some(text);
    l.judge("wren", true, None);
    assert!(l.limited && l.limit_ends == [soon * 1_000]);
}

#[test]
fn one_agent_that_works_again_brings_the_others_back_one_after_another() {
    let runners = Runners::default();
    let model = |name: &str| Some(name.to_string());
    let add = |id: &str, model: Option<String>, limited: bool, planned: u64| {
        let at = Instant::now() + Duration::from_secs(planned);
        let l = Live {
            provider: "claude".into(),
            seat_model: model,
            blocked: (planned > 0).then(|| "no".into()),
            limited,
            retry_at: (planned > 0).then_some(at),
            planned_at: (planned > 0).then_some(at),
            ..Live::default()
        };
        runners.live.lock().unwrap().insert(id.into(), l);
    };
    add("ch/wren", model("glm"), false, 0);
    add("ch/one", model("glm"), true, 1_000);
    add("ch/two", model("glm"), true, 2_000);
    add("ch/signed-out", model("glm"), false, 900);
    add("ch/other-model", model("kimi"), true, 900);
    let sooner = || {
        let all = runners.live.lock().unwrap();
        let soon = Instant::now() + Duration::from_secs(60);
        let mut ids: Vec<String> = all
            .iter()
            .filter(|(_, l)| l.retry_at.is_some_and(|at| at < soon))
            .map(|(id, _)| id.clone())
            .collect();
        ids.sort();
        ids
    };
    let ok = AgentEvent::turn_ok();
    let works = |id: &str| runners.works(id, &ok, RENUDGE_MS, Instant::now());
    works("ch/wren");
    works("ch/wren");
    assert_eq!(sooner(), ["ch/one"], "the others wait for the first");

    let set = |id: &str, change: &dyn Fn(&mut Live)| {
        change(runners.live.lock().unwrap().get_mut(id).unwrap())
    };
    let ago = Instant::now().checked_sub(Duration::from_secs(301));
    set("ch/one", &|l| {
        l.retry_at = l.planned_at;
        l.sign_at = ago;
    });
    works("ch/wren");
    assert_eq!(sooner(), ["ch/two"], "then it is the next one's turn");

    set("ch/two", &|l| {
        l.judge("two", true, None);
    });
    works("ch/two");
    assert_eq!(sooner(), ["ch/one"], "one that works brings the next");

    let two = runners.live.lock().unwrap().remove("ch/two");
    assert!(two.is_some_and(|l| l.sign_at.is_none()));
    add("ch/three", model("glm"), true, 3_000);
    set("ch/one", &|l| {
        l.limited = false;
        l.sign_at = Some(Instant::now());
    });
    works("ch/wren");
    assert!(!sooner().contains(&"ch/three".to_string()));

    set("ch/one", &|l| l.sign_at = None);
    works("ch/one");
    assert!(!sooner().contains(&"ch/three".to_string()));
}

#[test]
fn a_group_that_stays_blocked_is_tried_twelve_times_an_hour_and_no_more() {
    let tries = |blocked: usize| {
        let runners = Runners::default();
        let start = Instant::now();
        let at = |secs: u64| start + Duration::from_secs(secs);
        let names: Vec<String> = (0..blocked).map(|n| format!("ch/blocked-{n}")).collect();
        for id in &names {
            let l = Live {
                provider: "claude".into(),
                blocked: Some("usage limit reached".into()),
                limited: true,
                fails: 1,
                retry_at: Some(at(7_200)),
                planned_at: Some(at(7_200)),
                ..Live::default()
            };
            runners.live.lock().unwrap().insert(id.clone(), l);
        }
        let works = Live {
            provider: "claude".into(),
            ..Live::default()
        };
        runners.live.lock().unwrap().insert("ch/wren".into(), works);
        let tool = AgentEvent::Tool {
            id: "1".into(),
            name: "Bash".into(),
            summary: "ls".into(),
        };
        let mut tries = 0;
        for secs in (0..3_600).step_by(10) {
            runners.works("ch/wren", &tool, RENUDGE_MS, at(secs));
            for id in &names {
                let again = Start::Retry(runners.live.lock().unwrap()[id].generation);
                let wanted = Wanted::default();
                let when = {
                    let mut all = runners.live.lock().unwrap();
                    let l = all.get_mut(id).unwrap();
                    l.start(&again, Some(&wanted), RENUDGE_MS, at(secs))
                };
                if when != Try::Now {
                    continue;
                }
                tries += 1;
                runners.works(id, &tool, RENUDGE_MS, at(secs));
                let mut all = runners.live.lock().unwrap();
                let l = all.get_mut(id).unwrap();
                l.busy = false;
                l.judge("one", false, Some("Claude usage limit reached"));
                l.plan(RENUDGE_MS, at(secs), crate::store::now_ms());
            }
        }
        tries
    };
    assert_eq!((tries(1), tries(10)), (12, 12));
}

fn next_start(why: Option<&Start>) -> Option<Start> {
    match why {
        None => Some(Start::First),
        Some(Start::First) => Some(Start::Messages),
        Some(Start::Messages) => Some(Start::Said),
        Some(Start::Said) => Some(Start::Doc),
        Some(Start::Doc) => Some(Start::Due("stand up".into())),
        Some(Start::Due(_)) => Some(Start::Again(0)),
        Some(Start::Again(_)) => Some(Start::Retry(0)),
        Some(Start::Retry(_)) => None,
    }
}

#[test]
fn every_reason_a_turn_can_start_respects_the_hold_of_a_blocked_agent() {
    let start = Instant::now();
    let hold = Duration::from_secs(600);
    let try_it = |why: &Start, blocked: bool, person: Heard, secs: u64| {
        let mut l = Live {
            blocked: blocked.then(|| "no".into()),
            retry_at: blocked.then(|| start + hold),
            person_tried: message(5),
            key: Some((Some(6), 1)),
            ..Live::default()
        };
        let now = Wanted {
            unread: 1,
            latest: Some(6),
            person,
            ..Wanted::default()
        };
        let at = start + Duration::from_secs(secs);
        l.start(why, Some(&now), RENUDGE_MS, at)
    };
    let mut last = None;
    while let Some(why) = next_start(last.as_ref()) {
        let (held, over, person, working) = match &why {
            Start::First | Start::Said => (Try::Now, Try::Now, Try::Now, Try::Now),
            Start::Messages | Start::Doc | Start::Due(_) => {
                (Try::Later, Try::Now, Try::Now, Try::Now)
            }
            Start::Again(_) => (Try::Later, Try::Later, Try::Later, Try::Now),
            Start::Retry(_) => (Try::After(hold), Try::Now, Try::After(hold), Try::Later),
        };
        let doc = Heard { message: 5, doc: 1 };
        assert_eq!(try_it(&why, true, message(5), 0), held, "{why:?} held");
        assert_eq!(try_it(&why, true, message(5), 600), over, "{why:?} over");
        assert_eq!(try_it(&why, true, message(6), 0), person, "{why:?} person");
        assert_eq!(try_it(&why, true, doc, 0), person, "{why:?} person's doc");
        assert_eq!(try_it(&why, false, message(5), 0), working, "{why:?} works");
        last = Some(why);
    }
}

#[test]
fn a_held_schedule_is_given_until_a_turn_succeeds() {
    let runners = Runners::default();
    let l = Live {
        blocked: Some("no".into()),
        retry_at: Some(Instant::now() + Duration::from_secs(600)),
        ..Live::default()
    };
    runners.live.lock().unwrap().insert("ch/wren".into(), l);
    let due = Start::Due("stand up".into());
    let ends = |ok, error| {
        let mut all = runners.live.lock().unwrap();
        all.get_mut("ch/wren").unwrap().judge("wren", ok, error);
    };
    let carry = || {
        let carry = runners.carry("ch/wren");
        (carry.failed, carry.held.join(" "))
    };
    ends(false, None);
    assert_eq!(runners.start("ch/wren", &due, None, RENUDGE_MS), Try::Later);
    for error in [None, Some("cancelled"), Some("interrupted"), None] {
        assert_eq!(carry(), (true, "stand up".into()), "before {error:?}");
        assert_eq!(carry(), (true, String::new()), "given once a turn");
        ends(false, error);
    }
    assert_eq!(runners.live.lock().unwrap()["ch/wren"].fails, 3);
    assert_eq!(carry(), (true, "stand up".into()));
    ends(true, None);
    assert_eq!(carry(), (false, String::new()));
}

struct Channel {
    key: String,
    url: String,
    owner: Identity,
    sent: usize,
}

impl Channel {
    fn seal(&mut self, from: &Identity, mut payload: Value) -> Value {
        self.sent += 1;
        payload["v"] = json!(1);
        payload["id"] = json!(format!("test-{}", self.sent));
        payload["from"] = json!(from.name);
        payload["ts"] = json!(1);
        let signed = Value::Object(from.sign(payload.as_object().unwrap()).unwrap());
        let s = kiwi_proto::crypto::seal(&self.key, "ROOM", &signed, false).unwrap();
        json!({ "iv": s.iv, "ct": s.ct })
    }

    async fn send(&mut self, from: &Identity, payload: Value) {
        let body = self.seal(from, payload).to_string();
        self.asks("POST /v1/rooms/ROOM/messages", &body).await;
    }

    async fn asks(&self, what: &str, body: &str) {
        let host = self.url.strip_prefix("http://").unwrap();
        let mut s = tokio::net::TcpStream::connect(host).await.unwrap();
        let req = format!(
            "{what} HTTP/1.1\r\nhost: x\r\ncontent-length: {}\r\n\r\n{body}",
            body.len()
        );
        s.write_all(req.as_bytes()).await.unwrap();
        let mut answer = Vec::new();
        s.read_to_end(&mut answer).await.unwrap();
        assert!(answer.starts_with(b"HTTP/1.1 200"));
    }

    async fn tell_wren(&mut self, from: &Identity, body: &str) {
        self.send(from, json!({ "kind": "msg", "body": body, "to": ["wren"] }))
            .await;
    }

    async fn event(&mut self, from: &Identity, ev: Value) {
        self.send(from, json!({ "kind": "event", "body": "", "ev": ev }))
            .await;
    }

    fn session(&self, relay: &str, home: &Path, id: &Identity) -> Session {
        let access = Access {
            relay: relay.to_string(),
            room: "ROOM".into(),
            owner_pk: self.owner.pk.clone(),
            epoch: 0,
            keys: json!({ "0": self.key }).as_object().cloned().unwrap(),
            id: id.clone(),
        };
        Session::without_key_file("ch", home.to_path_buf(), access)
    }
}

struct Watcher {
    session: Session,
    store: Store,
}

impl Watcher {
    async fn by_wren(&mut self, words: &str) -> Vec<Message> {
        self.session.look_again();
        let log = self.session.sync(&self.store, 5_000).await.unwrap();
        log.into_iter()
            .filter(|m| m.from == "wren" && m.body.contains(words))
            .collect()
    }

    async fn letters(&mut self) -> Vec<Message> {
        let mut all = self.by_wren("can't work right now").await;
        all.extend(self.by_wren("works again.**").await);
        all
    }

    async fn until(&mut self, words: &str) -> Message {
        for _ in 0..1_200 {
            if let Some(m) = self.by_wren(words).await.pop() {
                return m;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let all = self.by_wren("").await;
        panic!(
            "wren never said {words:?}: {:?}",
            all.iter().map(|m| &m.body).collect::<Vec<_>>()
        );
    }
}

fn fake_agent(dir: &Path, said: &str) -> PathBuf {
    let bin = dir.join("claude");
    let script = r#"#!/bin/sh
while read -r line; do
  printf '%s\n' "$line" >> DIR/asked
  echo x >> DIR/turns
  echo '{"type":"system","subtype":"init","session_id":"s1"}'
  echo $$ > DIR/pid
  if [ -e DIR/dies ]; then rm DIR/dies; exit 3; fi
  if [ -e DIR/slow ]; then sleep 2; fi
  if [ -e DIR/bad ]; then
    echo '{"type":"result","subtype":"error","is_error":true,"errors":["SAID"]}'
  else
    echo '{"type":"assistant","message":{"content":[{"type":"text","text":"The quota is fine now"}]}}'
    echo '{"type":"result","subtype":"success","is_error":false,"result":"The quota is fine now"}'
  fi
done
"#;
    let script = script
        .replace("DIR", &dir.to_string_lossy())
        .replace("SAID", said);
    crate::test_program::put_program(&bin, &script);
    std::fs::write(dir.join("bad"), "").unwrap();
    bin
}

#[derive(Clone, Copy, PartialEq)]
enum Line {
    Open,
    NoPosts,
    Cut,
    NoAnswers,
    Slow,
    Silent,
}

async fn wire_to(relay: &str) -> (String, Arc<Mutex<Line>>, tokio::task::JoinHandle<()>) {
    let host = relay.strip_prefix("http://").unwrap().to_string();
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    let line = Arc::new(Mutex::new(Line::Open));
    let now = line.clone();
    let h = tokio::spawn(async move {
        while let Ok((mut near, _)) = l.accept().await {
            let (host, now) = (host.clone(), now.clone());
            tokio::spawn(async move {
                let mut first = vec![0u8; 65_536];
                let n = near.read(&mut first).await.unwrap_or(0);
                let how = *now.lock().unwrap();
                let post = first.starts_with(b"POST");
                if n == 0 || how == Line::Cut || (how == Line::NoPosts && post) {
                    return;
                }
                if how == Line::Silent {
                    return std::future::pending().await;
                }
                if how == Line::Slow {
                    tokio::time::sleep(SLOW).await;
                }
                let mut far = tokio::net::TcpStream::connect(host).await.unwrap();
                far.write_all(&first[..n]).await.unwrap();
                if how == Line::NoAnswers && post {
                    let (mut from, mut to) = far.split();
                    let mut answer = Vec::new();
                    let (mut rest, _) = near.split();
                    tokio::select! {
                        _ = from.read_to_end(&mut answer) => {}
                        _ = tokio::io::copy(&mut rest, &mut to) => {}
                    }
                    return;
                }
                let _ = tokio::io::copy_bidirectional(&mut near, &mut far).await;
            });
        }
    });
    (url, line, h)
}

#[tokio::test]
async fn an_ended_agents_session_rests_though_it_never_looks_again() {
    let [ash, wren, bee] = ["ash", "wren", "bee"].map(Identity::generate);
    let key = kiwi_proto::crypto::new_channel_key();
    let members = json!([
        record(&ash, &key, &ash),
        record(&ash, &key, &wren),
        record(&ash, &key, &bee)
    ]);
    let (url, server) = relay_with(vec![], members).await;
    let mut ch = Channel {
        key,
        url: url.clone(),
        owner: ash.clone(),
        sent: 0,
    };
    ch.tell_wren(&ash, "please look").await;
    let home = tempfile::tempdir().unwrap();
    let daemon = crate::Daemon::start(home.path(), crate::Plugins::default())
        .await
        .unwrap();
    let store = &daemon.shared.store;
    let seats = [&wren, &bee].map(|id| {
        let seat = Arc::new(tokio::sync::Mutex::new(ch.session(&url, home.path(), id)));
        let at = ("ch".to_string(), id.name.clone());
        let mut all = daemon.shared.sessions.lock().unwrap();
        all.insert(at, seat.clone());
        seat
    });
    let [ended, stays] = &seats;
    for seat in &seats {
        seat.lock().await.state(store, 5_000).await.unwrap();
    }
    let rest = async || {
        for seat in &seats {
            seat.lock().await.unused_for(61);
        }
        daemon.shared.rest_sessions();
        [ended.lock().await.has_read(), stays.lock().await.has_read()]
    };
    assert_eq!(rest().await, [true, true]);
    let end = json!({ "op": "fact.set", "key": "ended.wren", "value": "done" });
    ch.event(&ash, end).await;
    let mut s = stays.lock().await;
    s.look_again();
    s.state(store, 5_000).await.unwrap();
    drop(s);
    assert_eq!(rest().await, [false, true]);
    let back = ended.lock().await.state(store, 5_000).await.unwrap();
    assert_eq!(back.messages.len(), 2);
    server.abort();
}

const SLOW: Duration = Duration::from_millis(400);

struct Cold {
    runners: Runners,
    daemon: crate::Daemon,
    seat: Arc<tokio::sync::Mutex<Session>>,
    asked: Arc<Mutex<Vec<String>>>,
    line: Arc<Mutex<Line>>,
    _home: tempfile::TempDir,
}

async fn cold_seat() -> Cold {
    let [ash, wren] = ["ash", "wren"].map(Identity::generate);
    let key = kiwi_proto::crypto::new_channel_key();
    let members = json!([record(&ash, &key, &ash), record(&ash, &key, &wren)]);
    let asked = Arc::new(Mutex::new(Vec::new()));
    let (url, _) = relay_counting(vec![], members, asked.clone()).await;
    let (wire, line, _) = wire_to(&url).await;
    let mut ch = Channel {
        key,
        url,
        owner: ash.clone(),
        sent: 0,
    };
    ch.tell_wren(&ash, "please look").await;
    let home = tempfile::tempdir().unwrap();
    let daemon = crate::Daemon::start(home.path(), crate::Plugins::default())
        .await
        .unwrap();
    let seat = ch.session(&wire, home.path(), &wren);
    let seat = Arc::new(tokio::sync::Mutex::new(seat));
    let at = ("ch".into(), "wren".into());
    let mut sessions = daemon.shared.sessions.lock().unwrap();
    sessions.insert(at, seat.clone());
    drop(sessions);
    let store = &daemon.shared.store;
    store.cursor_write(home.path(), "ch", "wren", 0).unwrap();
    let runners = Runners::default();
    let _ = runners.shared.set(Arc::downgrade(&daemon.shared));
    Cold {
        runners,
        daemon,
        seat,
        asked,
        line,
        _home: home,
    }
}

#[tokio::test]
async fn a_command_waits_for_one_silent_request_of_a_look_and_no_more() {
    let cold = cold_seat().await;
    *cold.line.lock().unwrap() = Line::Silent;
    tokio::time::pause();
    let from = tokio::time::Instant::now();
    let patience = Duration::from_secs(10);
    let left = cold.runners.wanted_within("ch", "wren", patience).await;
    assert!(left.is_none() && cold.seat.try_lock().is_err());
    drop(cold.seat.lock().await);
    let waited = from.elapsed();
    assert!(waited < Duration::from_secs(32), "waited {waited:?}");
}

#[tokio::test(start_paused = true)]
async fn a_look_nobody_waits_for_ends_by_itself() {
    let from = tokio::time::Instant::now();
    let never = std::future::pending::<Option<()>>();
    assert!(with_an_end(never).await.is_none());
    assert_eq!(from.elapsed().as_secs(), LOOK_ENDS.as_secs());
}

#[tokio::test]
async fn a_look_nobody_waits_for_any_more_still_saves_what_it_loads() {
    let cold = cold_seat().await;
    let (runners, store) = (&cold.runners, &cold.daemon.shared.store);
    *cold.line.lock().unwrap() = Line::Slow;
    for _ in 0..3 {
        let short = runners.wanted_within("ch", "wren", SLOW / 4);
        assert!(short.await.is_none());
    }
    let saved = async {
        while store.log_last("ROOM").unwrap() < 1 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    let saved = tokio::time::timeout(Duration::from_secs(20), saved).await;
    assert!(saved.is_ok(), "the look ended without saving anything");
    let long = Duration::from_secs(60);
    let found = runners.wanted_within("ch", "wren", long).await.unwrap();
    assert_eq!((found.unread, found.latest), (1, Some(1)));
    let loads = |a: &String| a.contains("/messages?");
    let asked = cold.asked.lock().unwrap();
    assert_eq!(asked.iter().filter(|a| loads(a)).count(), 1);
}

struct Scene {
    ch: Channel,
    ash: Identity,
    bee: Identity,
    owl: Identity,
    daemon: crate::Daemon,
    sup: Supervised,
    runners: Runners,
    hosted: crate::agent::AgentHandle,
    watcher: Watcher,
    ask: WakeAsk,
    line: Arc<Mutex<Line>>,
    servers: [tokio::task::JoinHandle<()>; 2],
    home: tempfile::TempDir,
    work: tempfile::TempDir,
    _watching: tempfile::TempDir,
}

impl Scene {
    async fn start(said: &str, first_ms: u64) -> Scene {
        Scene::start_with(said, first_ms, kiwi_harness::Knobs::default()).await
    }

    async fn start_with(said: &str, first_ms: u64, knobs: kiwi_harness::Knobs) -> Scene {
        Scene::start_as(said, first_ms, knobs, json!({})).await
    }

    async fn start_as(
        said: &str,
        first_ms: u64,
        knobs: kiwi_harness::Knobs,
        wrens_record: Value,
    ) -> Scene {
        let [ash, wren, bee, owl] = ["ash", "wren", "bee", "owl"].map(Identity::generate);
        let key = kiwi_proto::crypto::new_channel_key();
        let members = json!([
            record(&ash, &key, &ash),
            record_with(&ash, &key, &wren, wrens_record),
            record(&ash, &key, &bee),
            record(&ash, &key, &owl)
        ]);
        let (url, server) = relay_with(vec![], members).await;
        let (wire, line, wires) = wire_to(&url).await;
        let mut ch = Channel {
            key,
            url: url.clone(),
            owner: ash.clone(),
            sent: 0,
        };
        for ev in [
            json!({ "op": "role.set", "member": "bee", "role": "lead" }),
            json!({ "op": "task.add", "title": "Fix the tray", "owner": "wren" }),
            json!({ "op": "task.update", "task": 2, "state": "doing" }),
        ] {
            ch.event(&ash, ev).await;
        }
        ch.tell_wren(&bee, "please look").await;

        let home = tempfile::tempdir().unwrap();
        let work = tempfile::tempdir().unwrap();
        let bin = fake_agent(work.path(), said);
        let daemon = crate::Daemon::start(home.path(), crate::Plugins::default())
            .await
            .unwrap();
        daemon.shared.sessions.lock().unwrap().insert(
            ("ch".into(), "wren".into()),
            Arc::new(tokio::sync::Mutex::new(ch.session(
                &wire,
                home.path(),
                &wren,
            ))),
        );
        let hosted = daemon.shared.host(
            &serde_json::from_value(json!({
                "channel": "ch", "agent": "wren", "dir": work.path(), "harness": "claude", "at": 1
            }))
            .unwrap(),
        );
        let runners = Runners::default();
        let _ = runners.shared.set(Arc::downgrade(&daemon.shared));
        let sup = Supervised::start_with(
            home.path().to_path_buf(),
            daemon.shared.store.clone(),
            runners.clone(),
            first_ms,
            knobs,
        );
        let watching = tempfile::tempdir().unwrap();
        let watcher = Watcher {
            session: ch.session(&url, watching.path(), &bee),
            store: Store::open(&watching.path().join("kiwi.db")).unwrap(),
        };
        let ask = WakeAsk {
            channel: "ch".into(),
            agent: "wren".into(),
            harness: "claude".into(),
            dir: work.path().to_path_buf(),
            unread: 1,
            why: UNREAD_MESSAGES.into(),
            bin: Some(bin),
            headless: true,
            ..WakeAsk::default()
        };
        let scene = Scene {
            ch,
            ash,
            bee,
            owl,
            daemon,
            sup,
            runners,
            hosted,
            watcher,
            ask,
            line,
            servers: [server, wires],
            home,
            work,
            _watching: watching,
        };
        scene.read_up_to(0);
        scene
    }

    fn read_up_to(&self, seq: i64) {
        let store = &self.daemon.shared.store;
        store
            .cursor_write(self.home.path(), "ch", "wren", seq)
            .unwrap();
    }

    async fn read_all(&mut self) {
        self.watcher.session.look_again();
        let log = self.watcher.session.sync(&self.watcher.store, 5_000).await;
        self.read_up_to(log.unwrap().iter().map(|m| m.seq).max().unwrap());
        let w = self.runners.wanted("ch", "wren").await.unwrap();
        assert_eq!(w.unread, 0);
    }

    fn wake(&self) {
        self.sup.wake(self.ask.clone()).unwrap();
    }

    fn brief(&self) {
        let ask = WakeAsk {
            why: "You're wren in \"ch\".".into(),
            unread: 0,
            standing: Some("wren works here".into()),
            ..self.ask.clone()
        };
        self.sup.wake(ask).unwrap();
    }

    fn turns(&self) -> usize {
        std::fs::read_to_string(self.work.path().join("turns"))
            .unwrap_or_default()
            .lines()
            .count()
    }

    async fn wake_for(&mut self, why: &str) {
        self.ask.why = why.into();
        self.ask.unread = 0;
        self.wake();
        pause(300).await;
    }

    async fn doc_line(&mut self, author: &str, at: i64) {
        let line = kiwi_core::hook_text::docs::DocWakeItem {
            key: "main".into(),
            th: "th".into(),
            block: format!("block-{at}"),
            author: author.into(),
            text: "@wren look here".into(),
            context: String::new(),
            selection: None,
            at,
            clock: None,
        };
        let docs = crate::doc_wakes::DocWakes::new(self.home.path(), "ch", "wren");
        assert!(docs.add(&line).unwrap());
        self.wake_for(DOC_LINE).await;
    }

    fn last_ask(&self) -> String {
        self.asks().pop().unwrap_or_default()
    }

    fn doing(&self) -> Value {
        let s = self.hosted.state.lock().unwrap();
        let a = s.activity.clone().unwrap_or_default();
        json!([a["state"], a["tool"]])
    }

    async fn until_doing(&self, what: &Value) {
        for _ in 0..1_000 {
            if self.doing() == *what {
                return;
            }
            pause(10).await;
        }
        panic!("{} never became {what}", self.doing());
    }

    fn limit(&self) -> Option<Value> {
        let s = self.hosted.state.lock().unwrap();
        let limit = s.activity.as_ref()?.get("limit")?.as_str()?;
        let (why, _) = limit.split_once(NEXT_TRY).unwrap_or((limit, ""));
        Some(json!(why))
    }

    fn next_try(&self) -> Option<String> {
        let s = self.hosted.state.lock().unwrap();
        let limit = s.activity.as_ref()?.get("limit")?.as_str()?;
        Some(limit.split_once(NEXT_TRY)?.1.to_string())
    }

    fn command(&self) -> Option<Value> {
        let s = self.hosted.state.lock().unwrap();
        s.activity.as_ref().and_then(|a| a.get("command").cloned())
    }

    fn runs(&mut self, harness: &str, script: &str) {
        let script = script.replace("DIR", &self.work.path().to_string_lossy());
        crate::test_program::put_program(self.ask.bin.as_ref().unwrap(), &script);
        self.ask.harness = harness.into();
    }

    fn agent_log(&self) -> String {
        let log = self.home.path().join("agents/logs/wren.log");
        std::fs::read_to_string(log).unwrap_or_default()
    }

    fn asks(&self) -> Vec<String> {
        let asked = std::fs::read_to_string(self.work.path().join("asked")).unwrap_or_default();
        let whole = |line: &str| line.strip_suffix('\n').map(str::to_string);
        asked.split_inclusive('\n').filter_map(whole).collect()
    }

    fn last_told(&self) -> String {
        let row: Value = serde_json::from_str(&self.last_ask()).unwrap();
        row["message"]["content"].as_str().unwrap().to_string()
    }

    async fn until_last_told(&self, at_least: usize, fits: impl Fn(&str) -> bool) -> String {
        for _ in 0..600 {
            if self.asks().len() >= at_least {
                let last = self.last_told();
                if fits(&last) {
                    return last;
                }
            }
            pause(25).await;
        }
        panic!("{:#?}", self.asks());
    }

    fn mark(&self, what: &str) {
        std::fs::write(self.work.path().join(what), "").unwrap();
    }

    fn kill_agent(&self) {
        let pid = std::fs::read_to_string(self.work.path().join("pid")).unwrap();
        let killed = std::process::Command::new("kill")
            .args(["-9", pid.trim()])
            .status();
        assert!(killed.unwrap().success());
    }

    async fn until_asked(&self, times: usize) {
        for _ in 0..600 {
            if self.asks().len() >= times {
                return;
            }
            pause(25).await;
        }
        panic!("asked {} times, not {times}", self.asks().len());
    }

    async fn until_turn_over(&self, nth: usize) {
        for _ in 0..600 {
            if self.turns() >= nth && !self.runners.busy("ch/wren") {
                return;
            }
            pause(25).await;
        }
        panic!("{} turns, turn {nth} isn't over", self.turns());
    }

    fn mend(&self) {
        std::fs::remove_file(self.work.path().join("bad")).unwrap();
    }

    fn line(&self, how: Line) {
        *self.line.lock().unwrap() = how;
    }

    fn stop(self) {
        self.daemon.shared.stop();
        self.servers.iter().for_each(|s| s.abort());
    }
}

async fn pause(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

#[tokio::test]
async fn an_agent_whose_turns_all_fail_is_blocked_told_once_and_back_after_a_good_turn() {
    let mut s = Scene::start(SAID, 300).await;
    s.wake();
    let blocked = s.watcher.until("can't work right now").await;
    assert_eq!(blocked.to, Some(vec!["bee".to_string()]));
    assert!(blocked.body.contains("3 turns in a row failed"));
    assert!(blocked.body.contains(SHOWN) && !blocked.body.contains("example.com"));
    assert!(blocked.body.contains("Waiting for it: T2."));
    assert_eq!(s.limit(), Some(json!(SHOWN)));
    assert_eq!(s.turns(), 3);

    assert!(s.next_try().unwrap().ends_with(" UTC"));

    let (ash, owl) = (s.ash.clone(), s.owl.clone());
    s.ch.tell_wren(&owl, "and this").await;
    s.wake();
    pause(200).await;
    assert_eq!(s.turns(), 3, "an agent's message waits for the next try");

    let mention = json!({ "kind": "msg", "body": "@wren I signed it in" });
    s.ch.send(&ash, mention).await;
    s.wake();
    s.until_turn_over(4).await;
    assert_eq!(s.turns(), 4, "a person's message tries it at once");
    s.wake();
    pause(200).await;
    assert_eq!(s.turns(), 4, "the same message tries it only once");

    s.ch.tell_wren(&ash, "and now?").await;
    s.wake();
    s.ch.tell_wren(&ash, "is it back?").await;
    s.wake();
    s.until_turn_over(5).await;
    pause(900).await;
    assert_eq!(s.turns(), 5, "two quick messages try it once more");

    s.mend();
    let back = s.watcher.until("works again.**").await;
    assert_eq!(back.to, Some(vec!["bee".to_string()]));
    assert_eq!(s.limit(), None);
    assert_eq!(s.watcher.letters().await.len(), 2);
    let failed = s.watcher.by_wren("had a turn fail").await;
    assert_eq!(failed.len(), 5);
    assert_eq!(
        kiwi_core::format::describe_event(&failed[0], None).as_deref(),
        Some("had a turn fail in session s1")
    );
    s.watcher.until("finished a turn").await;
    s.stop();
}

#[tokio::test]
async fn a_blocked_agent_gets_back_to_work_when_the_lead_writes_to_it() {
    let mut s = Scene::start("Claude usage limit reached", 1_000).await;
    s.wake();
    s.watcher.until("can't work right now").await;
    assert_eq!(s.turns(), 1);
    s.mend();
    let bee = s.bee.clone();
    s.ch.tell_wren(&bee, "your limit is over").await;
    let from = Instant::now();
    s.wake();
    s.watcher.until("works again.**").await;
    assert!(from.elapsed() < Duration::from_secs(10), "20 s without it");
    assert_eq!((s.turns(), s.limit(), s.next_try()), (2, None, None));
    s.stop();
}

#[tokio::test]
async fn a_persons_message_is_tried_at_once_while_one_from_the_lead_still_waits() {
    let mut s = Scene::start("Claude usage limit reached", 3_000).await;
    s.wake();
    s.watcher.until("can't work right now").await;
    let (ash, bee) = (s.ash.clone(), s.bee.clone());
    s.ch.tell_wren(&bee, "your limit is over").await;
    s.wake();
    s.until_turn_over(2).await;
    s.ch.tell_wren(&bee, "and now?").await;
    s.wake();
    pause(500).await;
    assert_eq!(s.turns(), 2, "the lead's second one waits");

    s.ch.tell_wren(&ash, "I raised the limit").await;
    let from = Instant::now();
    s.wake();
    s.until_turn_over(3).await;
    assert!(from.elapsed() < Duration::from_secs(4), "6 s without it");
    s.stop();
}

#[tokio::test]
async fn a_person_who_names_nobody_wakes_a_blocked_lead_and_no_other_agent() {
    let mut s = Scene::start("Claude usage limit reached", 1_000).await;
    s.wake();
    s.watcher.until("can't work right now").await;
    let ash = s.ash.clone();
    let words = json!({ "kind": "msg", "body": "I raised the limit" });
    s.ch.send(&ash, words).await;
    s.wake();
    pause(500).await;
    assert_eq!(s.turns(), 1, "not meant for an ordinary agent");

    let lead = json!({ "op": "role.set", "member": "wren", "role": "lead" });
    s.ch.event(&ash, lead).await;
    let from = Instant::now();
    s.wake();
    s.until_turn_over(2).await;
    assert!(from.elapsed() < Duration::from_secs(10), "20 s without it");
    s.stop();
}

#[tokio::test]
async fn another_agents_work_wakes_a_blocked_one_that_sleeps() {
    let mut s = Scene::start("Claude usage limit reached", 400).await;
    s.wake();
    s.watcher.until("can't work right now").await;
    s.until_turn_over(1).await;
    s.mend();
    let like = {
        let all = s.runners.live.lock().unwrap();
        let wren = &all["ch/wren"];
        (wren.provider.clone(), wren.seat_model.clone())
    };
    let other = Live {
        provider: like.0,
        seat_model: like.1,
        ..Live::default()
    };
    let owl = "ch/owl".to_string();
    s.runners.live.lock().unwrap().insert(owl.clone(), other);
    let from = Instant::now();
    s.runners
        .works(&owl, &AgentEvent::turn_ok(), 400, Instant::now());
    s.watcher.until("works again.**").await;
    assert!(from.elapsed() < Duration::from_secs(5), "8 s without it");
    assert_eq!(s.turns(), 2);
    s.stop();
}

#[tokio::test]
async fn an_agent_that_read_its_work_before_failing_is_still_held_and_tried_again() {
    let ends = crate::store::now_ms() / 1000 + 86_400;
    let mut s = Scene::start(&format!("Claude usage limit reached|{ends}"), 250).await;
    s.read_up_to(4);
    s.brief();
    let blocked = s.watcher.until("can't work right now").await;
    assert!(blocked.body.contains("usage limit reached until 20"));
    assert_eq!(s.turns(), 1);

    let owl = s.owl.clone();
    s.ch.tell_wren(&owl, "and this").await;
    s.wake();
    pause(300).await;
    assert_eq!(s.turns(), 1, "the hold outlives the work it read");
    s.read_all().await;

    s.mend();
    s.watcher.until("works again.**").await;
    assert_eq!(s.turns(), 2, "tried again with nothing unread");
    assert_eq!(s.limit(), None);
    s.stop();
}

#[tokio::test]
async fn a_persons_message_the_first_turn_already_had_gives_no_early_try() {
    let mut s = Scene::start("Claude usage limit reached", 1_000).await;
    let (ash, owl) = (s.ash.clone(), s.owl.clone());
    s.ch.tell_wren(&ash, "start with the tray").await;
    s.wake();
    s.watcher.until("can't work right now").await;
    assert_eq!(s.turns(), 1);

    s.ch.tell_wren(&owl, "and this").await;
    s.wake();
    pause(500).await;
    assert_eq!(s.turns(), 1, "only the agent's message is new, so it waits");

    s.ch.tell_wren(&ash, "I raised the limit").await;
    s.wake();
    s.until_turn_over(2).await;
    assert_eq!(s.turns(), 2, "a new one from a person tries it");
    s.stop();
}

#[tokio::test]
async fn the_lead_hears_it_once_and_alone_when_posts_and_answers_get_lost() {
    let mut s = Scene::start("Claude usage limit reached", 60_000).await;
    s.line(Line::NoPosts);
    s.wake();
    pause(1_500).await;
    assert_eq!(s.limit(), Some(json!("usage limit reached")));
    s.line(Line::Cut);
    pause(4_000).await;
    assert!(s.watcher.letters().await.is_empty());
    s.wake();
    pause(200).await;
    assert_eq!(
        s.turns(),
        1,
        "a wake on an unreadable channel keeps the hold"
    );
    s.line(Line::NoAnswers);
    let blocked = s.watcher.until("can't work right now").await;
    assert_eq!(blocked.to, Some(vec!["bee".to_string()]));
    assert_eq!(blocked.dm, Some(true));
    s.line(Line::Open);
    pause(8_000).await;
    assert_eq!(s.watcher.letters().await.len(), 1);
    assert_eq!(s.turns(), 1);
    s.stop();
}

#[tokio::test]
async fn a_blockage_that_ended_before_any_post_got_through_is_still_told_in_order() {
    let mut s = Scene::start("Claude usage limit reached", 50).await;
    s.read_up_to(4);
    s.line(Line::NoPosts);
    s.brief();
    for _ in 0..200 {
        if s.limit().is_some() {
            break;
        }
        pause(5).await;
    }
    assert!(s.limit().is_some());
    s.mend();
    for _ in 0..600 {
        if s.limit().is_none() {
            break;
        }
        pause(50).await;
    }
    assert_eq!(s.limit(), None);
    assert!(s.watcher.letters().await.is_empty());
    s.line(Line::Open);
    s.watcher.until("works again.**").await;
    let letters = s.watcher.letters().await;
    assert_eq!(letters.len(), 2);
    assert!(letters[0].seq < letters[1].seq);
    s.stop();
}

#[tokio::test]
async fn schedules_and_an_agents_doc_line_wait_for_the_next_try_and_a_persons_does_not() {
    let mut s = Scene::start("Claude usage limit reached", 250).await;
    s.read_up_to(4);
    s.brief();
    s.watcher.until("can't work right now").await;
    s.doc_line("bee", 1).await;
    s.doc_line("bee", 2).await;
    s.wake_for("Time to stand up").await;
    assert_eq!(s.turns(), 1, "an agent's doc lines and a schedule wait");
    s.doc_line("ash", 3).await;
    assert_eq!(s.turns(), 2, "a person's doc line tries it at once");
    s.read_all().await;
    s.mend();
    s.watcher.until("works again.**").await;
    assert_eq!(s.turns(), 3);
    assert!(s.last_ask().contains("last turn failed"));
    assert!(s.last_ask().contains(DOC_LINE));
    assert!(s.last_ask().contains("Time to stand up"));
    s.doc_line("bee", 4).await;
    assert_eq!(s.turns(), 4, "a working agent gets it at once");
    s.wake_for("Time to stand up").await;
    assert_eq!(s.turns(), 5, "and a schedule too");
    s.stop();
}

#[tokio::test]
async fn work_the_supervisor_gives_again_counts_as_failed_but_is_not_held_as_well() {
    let runners = Runners::default();
    let l = Live {
        blocked: Some("no".into()),
        held: vec!["stand up".into()],
        busy: true,
        ..Live::default()
    };
    runners.live.lock().unwrap().insert("ch/wren".into(), l);
    let live = |look: fn(&Live) -> bool| look(&runners.live.lock().unwrap()["ch/wren"]);
    assert_eq!(runners.carry("ch/wren").held, ["stand up"]);
    runners.unanswered("ch/wren", "not signed in");
    assert!(live(|l| !l.busy && l.fails == 1 && !l.missed));
    assert!(live(|l| l.held.is_empty() && l.given == ["stand up"]));

    let before = runners.live.lock().unwrap()["ch/wren"].generation;
    runners.began("ch/wren");
    assert!(live(|l| l.busy));
    let old = Start::Retry(before);
    let now = Wanted::default();
    assert_eq!(runners.start("ch/wren", &old, Some(&now), 0), Try::Later);
    let agents = Start::Messages;
    assert_eq!(runners.start("ch/wren", &agents, Some(&now), 0), Try::Later);

    runners.event("ch/wren", &AgentEvent::turn_failed("not signed in"));
    assert!(live(|l| l.fails == 2 && l.missed && l.held == ["stand up"]));
    assert_eq!(runners.carry("ch/wren").held, ["stand up"]);
    runners.event("ch/wren", &AgentEvent::turn_ok());
    assert!(live(|l| l.held.is_empty()
        && l.given.is_empty()
        && l.blocked.is_none()));
}

#[tokio::test]
async fn a_blocked_agent_that_is_killed_stays_blocked_and_is_tried_once_for_it() {
    let mut s = Scene::start("Claude usage limit reached", 1_000).await;
    s.read_up_to(4);
    s.brief();
    s.watcher.until("can't work right now").await;
    s.mark("slow");
    s.kill_agent();
    s.until_asked(2).await;
    let owl = s.owl.clone();
    s.ch.tell_wren(&owl, "and this").await;
    s.wake();
    pause(3_500).await;
    assert_eq!(s.turns(), 2, "an agent's message still waits");
    assert_eq!(s.limit(), Some(json!("usage limit reached")));
    assert_eq!(s.watcher.letters().await.len(), 1);

    s.mend();
    let ash = s.ash.clone();
    s.ch.tell_wren(&ash, "I raised the limit").await;
    s.wake();
    s.watcher.until("works again.**").await;
    assert_eq!(s.turns(), 3);
    s.stop();
}

#[tokio::test]
async fn a_blocked_lead_that_is_killed_gets_its_board_back_and_the_owner_hears_it_once() {
    let mut s = Scene::start("Claude usage limit reached", 60_000).await;
    let ash = s.ash.clone();
    s.ch.event(
        &ash,
        json!({ "op": "role.set", "member": "wren", "role": "lead" }),
    )
    .await;
    s.ch.event(
        &ash,
        json!({ "op": "task.add", "title": "Paint it", "owner": "bee" }),
    )
    .await;
    s.ask.unread = 0;
    s.ask.why = "INSTRUCTIONS\n\nOLD BOARD".into();
    s.ask.standing = Some("OLD BOARD".into());
    s.mark("dies");
    s.wake();
    let blocked = s.watcher.until("can't work right now").await;
    assert_eq!(blocked.to, Some(vec!["ash".to_string()]));
    let count = |text: &str, what: &str| text.matches(what).count();
    let board = "The board you keep as lead";
    let again = s.last_ask();
    assert_eq!(s.turns(), 2);
    assert_eq!(count(&again, "INSTRUCTIONS"), 1, "{again}");
    assert_eq!((count(&again, "OLD BOARD"), count(&again, board)), (0, 1));

    s.mend();
    s.kill_agent();
    s.watcher.until("works again.**").await;
    let last = s.last_ask();
    assert_eq!(s.turns(), 3);
    assert_eq!((count(&last, "OLD BOARD"), count(&last, board)), (0, 1));
    assert_eq!(count(&last, "INSTRUCTIONS"), 1, "{last}");
    assert_eq!(s.watcher.letters().await.len(), 2);
    s.stop();
}

#[tokio::test]
async fn work_given_again_after_an_exit_brings_no_nudge_of_its_own() {
    let mut s = Scene::start("", 300).await;
    let script = r#"#!/bin/sh
read -r line
echo '{"type":"response","id":"k1","success":true,"data":{"sessionId":"s1"}}'
read -r line
printf '%s\n' "$line" >> DIR/asked
if [ -e DIR/dies ]; then rm DIR/dies; exit 3; fi
echo '{"type":"response","id":"k2","success":true,"data":{"disposition":"handled"}}'
read -r line
printf '%s\n' "$line" >> DIR/asked
"#;
    let bin = s.ask.bin.clone().unwrap();
    let script = script.replace("DIR", &s.work.path().to_string_lossy());
    crate::test_program::put_program(&bin, &script);
    s.ask.harness = "pi".into();
    s.read_all().await;
    s.mark("dies");
    s.wake_for("Time to stand up").await;
    s.until_asked(2).await;
    pause(1_500).await;
    let asks = s.asks();
    assert_eq!(asks.len(), 2, "{asks:#?}");
    assert_eq!(asks[1].matches("Time to stand up").count(), 1, "{asks:#?}");
    assert!(!asks[1].contains("last turn failed"), "{asks:#?}");
    s.stop();
}

#[tokio::test]
async fn a_restarted_lead_reads_the_board_as_it_is_when_the_wait_ends() {
    let mut s = Scene::start("", 60_000).await;
    s.mend();
    let ash = s.ash.clone();
    let lead = json!({ "op": "role.set", "member": "wren", "role": "lead" });
    s.ch.event(&ash, lead).await;
    let add = |title: &str| json!({ "op": "task.add", "title": title, "owner": "bee" });
    s.ch.event(&ash, add("Paint it")).await;
    s.wake();
    s.watcher.until("finished a turn").await;
    s.kill_agent();
    pause(1_000).await;
    s.ch.event(&ash, add("Added while it was down")).await;
    s.until_asked(2).await;
    let again = s.last_ask();
    assert!(again.contains("The board you keep as lead"), "{again}");
    assert!(again.contains("Added while it was down"), "{again}");
    pause(500).await;
    assert_eq!(
        s.turns(),
        2,
        "the board comes with the restart, not after it"
    );
    s.stop();
}

const ROLE: &str = "You were started for the security role. People said it's for: \"finds holes in payments\" It takes the work in src/auth, src/payments.";

async fn has_role(s: &mut Scene) {
    crate::cmds::spawn::note_spawned(s.home.path(), "ch", "wren", "bee", Some("security"));
    let ash = s.ash.clone();
    for (key, value) in [
        ("brief.security", "finds holes in payments"),
        ("areas.security", "src/auth src/payments"),
    ] {
        let ev = json!({ "op": "fact.set", "key": key, "value": value });
        s.ch.event(&ash, ev).await;
    }
}

#[tokio::test]
async fn a_fresh_session_is_told_the_role_the_agent_was_started_for() {
    let knobs = kiwi_harness::Knobs {
        fresh_after: 1,
        ..quick()
    };
    let mut s = Scene::start_with("", 60_000, knobs).await;
    s.mend();
    s.wake();
    s.watcher.until("finished a turn").await;
    has_role(&mut s).await;
    s.kill_agent();
    s.until_asked(2).await;
    s.watcher.until("finished a turn").await;
    let told: Vec<String> = s
        .asks()
        .split_off(1)
        .iter()
        .map(|line| {
            let row: Value = serde_json::from_str(line).unwrap();
            row["message"]["content"].as_str().unwrap().to_string()
        })
        .collect();
    let told = told.join("\n");
    assert!(told.contains("You're wren in the Kiwi Channels"), "{told}");
    assert_eq!(told.matches(ROLE).count(), 1, "{told}");
    s.stop();
}

#[tokio::test]
async fn a_role_is_told_as_it_is_now_and_not_at_all_once_it_is_removed() {
    let mut s = Scene::start("", 60_000).await;
    let fresh = |r: &Runners| {
        let r = r.clone();
        async move { r.instructions("ch", "wren").await.unwrap() }
    };
    let line = "You were started for";
    assert!(!fresh(&s.runners).await.text.contains(line));
    has_role(&mut s).await;
    assert!(fresh(&s.runners).await.text.contains(ROLE));

    let ash = s.ash.clone();
    let edit = json!({ "op": "fact.set", "key": "brief.security", "value": "reads every login" });
    s.ch.event(&ash, edit).await;
    let told = fresh(&s.runners).await.text;
    assert!(told.contains("\"reads every login\""), "{told}");
    assert!(!told.contains("finds holes"), "{told}");

    for key in ["brief.security", "areas.security"] {
        let gone = json!({ "op": "fact.del", "key": key });
        s.ch.event(&ash, gone).await;
    }
    let told = fresh(&s.runners).await.text;
    assert!(told.contains("You're wren in the Kiwi Channels"), "{told}");
    assert!(!told.contains(line), "{told}");
    s.stop();
}

#[tokio::test]
async fn a_first_brief_that_is_never_answered_is_given_again_with_the_role_as_it_is_now() {
    for says in ["", INIT] {
        let mut s = Scene::start_with("", 60_000, quick()).await;
        let script = format!(
            "#!/bin/sh\nread -r line\n{says}printf '%s\\n' \"$line\" >> DIR/asked\nsleep 0.1\nexit 3\n"
        );
        s.runs("claude", &script);
        has_role(&mut s).await;
        let now = crate::store::now_ms();
        s.watcher.session.look_again();
        let view = s.watcher.session.state(&s.watcher.store, now).await;
        let state = view.unwrap().state;
        let given = kiwi_core::brief::Given {
            first: Some("THE WORK"),
            role: Some("security"),
            ..Default::default()
        };
        let brief = kiwi_core::brief::briefing(&state, "wren", "ch", 1, "kiwi", given);
        assert_eq!(brief.text.matches(ROLE).count(), 1);
        s.ask.why = brief.text;
        s.ask.standing = Some(brief.standing);
        s.ask.unread = 0;
        s.wake();
        let ash = s.ash.clone();
        let line = "You were started for";
        let last = s.until_last_told(3, |t| t.matches(ROLE).count() == 1).await;
        assert_eq!(last.matches("THE WORK").count(), 1, "{last}");

        let edit = json!({ "op": "fact.set", "key": "brief.security", "value": "reads logins" });
        s.ch.event(&ash, edit).await;
        let last = s.until_last_told(4, |t| t.contains("reads logins")).await;
        assert_eq!(last.matches(line).count(), 1, "{last}");
        assert_eq!(last.matches("You're wren in the Kiwi").count(), 1, "{last}");

        for key in ["brief.security", "areas.security"] {
            s.ch.event(&ash, json!({ "op": "fact.del", "key": key }))
                .await;
        }
        let last = s.until_last_told(5, |t| !t.contains(line)).await;
        assert_eq!(last.matches("THE WORK").count(), 1, "{last}");
        assert_eq!(last.matches("You're wren in the Kiwi").count(), 1, "{last}");
        s.stop();
    }
}

const INIT: &str = r#"echo '{"type":"system","subtype":"init","session_id":"s1"}'
"#;

#[tokio::test]
async fn an_agent_without_a_session_is_told_its_instructions_when_a_message_wakes_it() {
    for told in [false, true] {
        let mut s = Scene::start("", 60_000).await;
        s.mend();
        has_role(&mut s).await;
        if told {
            s.was_told_in("s1");
        }
        s.wake();
        s.until_asked(1).await;
        let first = s.last_told();
        let times = usize::from(!told);
        assert_eq!(first.matches("You're wren in the Kiwi").count(), times);
        assert_eq!(first.matches(ROLE).count(), times, "{first}");
        assert!(first.contains("A message waits for you"), "{first}");
        s.watcher.until("finished a turn").await;

        s.read_all().await;
        let bee = s.bee.clone();
        s.ch.tell_wren(&bee, "and this").await;
        s.wake();
        s.until_asked(2).await;
        assert!(!s.last_told().contains("You're wren in the Kiwi"));
        s.stop();
    }
}

const TOLD: &str = "You're wren in the Kiwi Channels project";

async fn unbriefed(first_ms: u64) -> Scene {
    let mut s = Scene::start("", first_ms).await;
    s.mend();
    has_role(&mut s).await;
    s.ask.brief = Some("the instructions as they were saved".into());
    s
}

#[tokio::test]
async fn whatever_wakes_an_agent_first_it_is_told_its_instructions_once() {
    for (way, heard) in [
        ("message", "A message waits for you"),
        ("doc line", DOC_LINE),
        ("schedule", "stand up"),
    ] {
        for (session, told) in [(None, false), (Some("s1"), false), (Some("s1"), true)] {
            let times = usize::from(!told);
            let mut s = unbriefed(60_000).await;
            s.ask.session = session.map(str::to_string);
            if told {
                s.was_told_in("s1");
            }
            match way {
                "message" => s.wake(),
                "doc line" => {
                    s.read_all().await;
                    s.doc_line("ash", 1).await;
                }
                _ => {
                    s.read_all().await;
                    s.wake_for("stand up").await;
                }
            }
            s.until_asked(1).await;
            let first = s.last_told();
            assert_eq!(first.matches(TOLD).count(), times, "{way}: {first}");
            assert_eq!(first.matches(ROLE).count(), times, "{way}: {first}");
            assert!(first.contains(heard), "{way}: {first}");
            assert!(!first.contains("as they were saved"), "{way}: {first}");
            s.watcher.until("finished a turn").await;

            s.wake_for("sit down").await;
            s.until_asked(2).await;
            assert!(s.last_told().contains("sit down"));
            assert!(!s.last_told().contains(TOLD), "{way}: {}", s.last_told());
            s.stop();
        }
    }
}

#[tokio::test]
async fn an_agent_that_was_given_its_brief_is_not_told_it_again() {
    for unread in [0, 1] {
        let mut s = unbriefed(60_000).await;
        s.ask.why = format!("{TOLD}, and this is the brief.");
        s.ask.standing = Some("and this is the brief".into());
        s.ask.unread = unread;
        s.wake();
        s.until_asked(1).await;
        assert_eq!(s.last_told().matches(TOLD).count(), 1);
        s.watcher.until("finished a turn").await;
        s.ask.standing = None;
        s.wake_for("stand up").await;
        s.until_asked(2).await;
        assert!(!s.last_told().contains(TOLD), "{}", s.last_told());
        s.stop();
    }
}

#[tokio::test]
async fn after_a_first_start_that_failed_the_next_one_brings_the_instructions() {
    for briefed in [false, true] {
        let mut s = unbriefed(60_000).await;
        let bin = s.ask.bin.clone().unwrap();
        let away = bin.with_extension("away");
        std::fs::rename(&bin, &away).unwrap();
        if briefed {
            s.brief();
        } else {
            s.wake();
        }
        let failed = async {
            while s.runners.busy("ch/wren") || s.doing()[0] != "unknown" {
                pause(10).await;
            }
        };
        let failed = tokio::time::timeout(Duration::from_secs(20), failed).await;
        assert!(failed.is_ok(), "{}", s.doing());
        std::fs::rename(&away, &bin).unwrap();
        s.wake_for("stand up").await;
        s.until_asked(1).await;
        let first = s.last_told();
        assert_eq!(first.matches(TOLD).count(), 1, "{briefed}: {first}");
        s.watcher.until("finished a turn").await;
        s.wake_for("sit down").await;
        s.until_asked(2).await;
        assert!(!s.last_told().contains(TOLD), "{}", s.last_told());
        s.stop();
    }
}

#[tokio::test]
async fn a_first_turn_that_began_and_failed_did_not_give_the_instructions() {
    for briefed in [false, true] {
        let mut s = unbriefed(60_000).await;
        let row = json!({
            "channel": "ch", "agent": "wren", "dir": s.work.path(), "harness": "claude", "at": 1
        });
        let store = s.daemon.shared.store.clone();
        let row = serde_json::from_value(row).unwrap();
        store.put_agent(&row).unwrap();
        let saved = || {
            let session = store.agents().unwrap()[0].session.clone();
            (session.unwrap(), store.told("ch", "wren").unwrap().unwrap())
        };
        s.mark("bad");
        match briefed {
            true => s.brief(),
            false => s.wake(),
        }
        s.until_turn_over(1).await;
        s.watcher.until("had a turn fail").await;
        assert_eq!(s.runners.session("ch/wren").as_deref(), Some("s1"));
        assert_eq!(saved(), ("s1".into(), String::new()), "{briefed}");

        s.mend();
        s.wake_for("stand up").await;
        s.until_asked(2).await;
        let next = s.last_told();
        assert_eq!(next.matches(TOLD).count(), 1, "{briefed}: {next}");
        s.watcher.until("finished a turn").await;
        assert_eq!(saved(), ("s1".into(), "s1".into()), "{briefed}");

        s.mark("bad");
        s.wake_for("sit down").await;
        s.until_turn_over(3).await;
        s.wake_for("walk").await;
        s.until_asked(4).await;
        let told: Vec<String> = s.asks().split_off(2);
        assert!(
            !told.iter().any(|t| t.contains(TOLD)),
            "{briefed}: {told:?}"
        );
        s.stop();
    }
}

const OPENCODE: &str = r#"#!/bin/sh
while read -r line; do
  id=$(printf '%s' "$line" | grep -o '"id":[^,}]*' | head -n 1)
  case "$line" in
    *'"method":"initialize"'*)
      echo "{$id,\"result\":{\"agentCapabilities\":{\"sessionCapabilities\":{\"resume\":{}}}}}" ;;
    *'"method":"session/resume"'*)
      echo "{$id,\"error\":{\"code\":-32002,\"message\":\"session not found\"}}" ;;
    *'"method":"session/new"'*) echo "{$id,\"result\":{\"sessionId\":\"a-2\"}}" ;;
    *'"method":"session/prompt"'*)
      printf '%s\n' "$line" >> DIR/asked
      echo x >> DIR/turns
      if [ -e DIR/bad ]; then
        echo "{$id,\"error\":{\"code\":-32600,\"message\":\"no answer\"}}"
      else
        echo "{$id,\"result\":{\"stopReason\":\"end_turn\"}}"
      fi ;;
  esac
done
"#;

#[tokio::test]
async fn what_kiwi_says_about_a_session_at_its_start_is_not_the_agent_writing() {
    let mut s = unbriefed(60_000).await;
    s.runs("opencode", OPENCODE);
    s.ask.model = Some("gpt-9".into());
    s.ask.effort = Some("max".into());
    s.mark("bad");
    s.wake();
    s.until_turn_over(1).await;
    assert!(s.asks()[0].contains(TOLD), "{:?}", s.asks());

    s.mend();
    for (nth, told) in [(2, true), (3, false)] {
        s.wake_for(&format!("wake {nth}")).await;
        s.until_turn_over(nth).await;
        let last = s.last_ask();
        assert!(last.contains(&format!("wake {nth}")), "{last}");
        assert_eq!(last.contains(TOLD), told, "{nth}: {last}");
    }
    s.stop();
}

#[tokio::test]
async fn a_session_that_replaces_one_that_cant_be_resumed_gets_the_instructions_at_once() {
    let mut s = unbriefed(60_000).await;
    s.runs("opencode", OPENCODE);
    let row = json!({
        "channel": "ch", "agent": "wren", "dir": s.work.path(), "harness": "opencode",
        "at": 1, "session": "a-1"
    });
    let store = s.daemon.shared.store.clone();
    let row = serde_json::from_value(row).unwrap();
    store.put_agent(&row).unwrap();
    let saved = || store.agents().unwrap()[0].session.clone();
    s.was_told_in("a-1");
    for (nth, told) in [(1, true), (2, false), (3, false)] {
        s.wake_for(&format!("wake {nth}")).await;
        s.until_turn_over(nth).await;
        let last = s.last_ask();
        assert!(last.contains(&format!("wake {nth}")), "{last}");
        assert_eq!(last.contains(TOLD), told, "{nth}: {last}");
        assert_eq!(s.runners.session("ch/wren").as_deref(), Some("a-2"));
        pause(200).await;
        assert_eq!(saved().as_deref(), Some("a-2"), "{nth}");
    }
    s.stop();
}

#[tokio::test]
async fn a_new_session_whose_first_turn_fails_still_gets_the_instructions() {
    let knobs = kiwi_harness::Knobs {
        fresh_after: 1,
        ..quick()
    };
    let mut s = Scene::start_with("", 60_000, knobs).await;
    s.mend();
    has_role(&mut s).await;
    s.wake();
    s.until_turn_over(1).await;
    assert!(s.last_told().contains(TOLD), "{}", s.last_told());

    s.mark("bad");
    s.kill_agent();
    s.until_turn_over(2).await;
    assert!(s.last_told().contains(TOLD), "{}", s.last_told());
    assert!(!s.runners.is_told("ch/wren"));

    s.mend();
    for (nth, told) in [(3, true), (4, false)] {
        s.wake_for(&format!("wake {nth}")).await;
        s.until_turn_over(nth).await;
        let last = s.last_told();
        assert!(last.contains(&format!("wake {nth}")), "{last}");
        assert_eq!(last.contains(TOLD), told, "{nth}: {last}");
    }
    s.stop();
}

#[tokio::test]
async fn a_first_start_names_its_message_once_when_another_wake_comes_meanwhile() {
    let mut s = unbriefed(60_000).await;
    s.mark("slow");
    s.brief();
    s.until_asked(1).await;
    assert!(s.last_told().contains("A message waits for you"));
    let (ash, bee) = (s.ash.clone(), s.bee.name.clone());
    let to_bee = json!({ "op": "task.add", "title": "Not for wren", "owner": bee });
    s.ch.event(&ash, to_bee).await;
    s.wake();
    pause(1_000).await;
    assert_eq!(s.asks().len(), 1, "{:?}", s.asks());
    s.stop();
}

#[tokio::test]
async fn a_wake_says_how_many_messages_wait_as_looked_up_or_not_at_all() {
    for reads in [true, false] {
        let mut s = Scene::start("", 60_000).await;
        s.mend();
        if !reads {
            s.daemon.shared.sessions.lock().unwrap().clear();
        }
        s.ask.unread = 7;
        for (n, why, standing) in [
            (
                1,
                "You're wren in \"ch\".",
                Some("wren works here".to_string()),
            ),
            (2, DOC_LINE, None),
        ] {
            s.ask.why = why.into();
            s.ask.standing = standing;
            s.wake();
            s.until_asked(n).await;
            let told = s.last_told();
            assert!(told.contains(why), "{told}");
            assert!(!told.contains("7 messages"), "{told}");
            assert_eq!(told.contains("A message waits for you"), reads, "{told}");
            for _ in 0..400 {
                if !s.runners.busy("ch/wren") {
                    break;
                }
                pause(10).await;
            }
        }
        s.stop();
    }
}

#[tokio::test]
async fn one_turn_is_told_of_the_same_waiting_messages_once() {
    let mut s = Scene::start("", 60_000).await;
    s.mend();
    s.mark("slow");
    s.wake();
    s.until_asked(1).await;
    assert!(s.last_told().contains("A message waits for you"));
    s.doc_line("ash", 1).await;
    s.until_asked(2).await;
    assert!(s.last_told().contains(DOC_LINE), "{}", s.last_told());
    assert!(!s.last_told().contains("for you"), "{}", s.last_told());

    let bee = s.bee.clone();
    s.ch.tell_wren(&bee, "and one more").await;
    s.wake_for("stand up").await;
    s.until_asked(3).await;
    assert!(
        s.last_told().contains("2 messages wait for you"),
        "{}",
        s.last_told()
    );
    s.stop();
}

#[tokio::test]
async fn a_look_that_finds_nothing_does_not_use_up_the_instructions() {
    let mut s = unbriefed(60_000).await;
    s.read_all().await;
    s.wake();
    pause(300).await;
    assert!(s.asks().is_empty(), "nothing was unread");
    let bee = s.bee.clone();
    s.ch.tell_wren(&bee, "now there is").await;
    s.wake();
    s.until_asked(1).await;
    assert_eq!(s.last_told().matches(TOLD).count(), 1, "{}", s.last_told());
    s.stop();
}

#[tokio::test]
async fn two_first_wakes_at_once_tell_the_instructions_once_and_first() {
    let mut s = unbriefed(60_000).await;
    s.read_all().await;
    s.ask.unread = 0;
    for why in ["stand up", "sit down"] {
        s.ask.why = why.into();
        s.wake();
    }
    for _ in 0..200 {
        if s.asks().join("").contains("sit down") && s.asks().join("").contains("stand up") {
            break;
        }
        pause(25).await;
    }
    let asks = s.asks();
    assert!(asks.join("\n").contains("stand up"), "{asks:#?}");
    assert!(asks.join("\n").contains("sit down"), "{asks:#?}");
    assert_eq!(asks.join("\n").matches(TOLD).count(), 1, "{asks:#?}");
    assert!(asks[0].contains(TOLD), "{asks:#?}");
    s.stop();
}

#[tokio::test]
async fn a_restored_agent_gets_its_instructions_as_they_are_now_or_the_saved_ones_offline() {
    for offline in [false, true] {
        let mut s = unbriefed(500).await;
        s.read_all().await;
        s.ask.why = String::new();
        s.ask.standing = Some(String::new());
        s.ask.unread = 0;
        if offline {
            s.line(Line::Cut);
        }
        s.wake();
        s.until_asked(1).await;
        let first = s.last_told();
        assert_eq!(
            first.matches(ROLE).count(),
            usize::from(!offline),
            "{first}"
        );
        assert_eq!(first.contains("as they were saved"), offline, "{first}");
        s.stop();
    }
}

#[tokio::test]
async fn an_agent_started_again_by_kiwi_run_is_told_its_role() {
    let mut s = Scene::start("", 60_000).await;
    has_role(&mut s).await;
    let home = s.home.path();
    let ids = home.join("identities").join(crate::keys::safe("ROOM"));
    std::fs::create_dir_all(&ids).unwrap();
    let id = json!({ "name": "wren", "pk": "aa", "sk": "bb" });
    std::fs::write(ids.join("wren.json"), id.to_string()).unwrap();
    let cfg =
        json!({ "channels": { "ch": { "roomId": "ROOM", "relay": s.ch.url, "as": "wren" } } });
    std::fs::write(home.join("config.json"), cfg.to_string()).unwrap();
    let runners =
        json!([{ "alias": "ch", "as": "wren", "dir": s.work.path(), "harness": "claude" }]);
    std::fs::create_dir_all(home.join("agents")).unwrap();
    std::fs::write(home.join("agents/runners.json"), runners.to_string()).unwrap();
    let ask = kiwi_ipc::CmdParams {
        path: vec!["run".into()],
        args: json!({ "revive": true }).as_object().cloned().unwrap(),
        cwd: s.work.path().to_path_buf(),
        env: json!({ "PATH": s.work.path(), "HOME": s.work.path() })
            .as_object()
            .cloned()
            .unwrap(),
        json: false,
        stream: false,
    };
    let ran = crate::cmds::run::cmd(&s.daemon.shared, &ask).await.unwrap();
    assert_eq!(ran["data"]["started"], json!(["ch/wren"]), "{ran}");
    let rows = s.daemon.shared.store.agents().unwrap();
    let brief = rows[0].brief.as_deref().unwrap();
    assert_eq!(brief.matches(ROLE).count(), 1, "{brief}");
    s.stop();
}

fn quick() -> kiwi_harness::Knobs {
    kiwi_harness::Knobs {
        stall: Duration::from_millis(400),
        grace: Duration::from_millis(200),
        backoff: Duration::from_millis(200),
        backoff_max: Duration::from_millis(400),
        fresh_after: 100,
        ..kiwi_harness::Knobs::default()
    }
}

const CODEX: &str = r#"#!/bin/sh
echo $$ > DIR/pid
while read -r line; do
  if [ -e DIR/silent ]; then continue; fi
  id=$(printf '%s' "$line" | grep -o '"id":[^,}]*' | head -n 1)
  case "$line" in
    *'"method":"initialize"'*) echo "{$id,\"result\":{}}" ;;
    *'"method":"thread/'*) echo "{$id,\"result\":{\"thread\":{\"id\":\"th-1\"}}}" ;;
    *'"method":"turn/start"'*)
      echo x >> DIR/turns
      echo "{$id,\"result\":{\"turn\":{\"id\":\"tu\"}}}"
      how='"status":"completed"'
      if [ -e DIR/bad ]; then how='"status":"failed","error":{"message":"Claude usage limit reached"}'; fi
      echo "{\"method\":\"turn/completed\",\"params\":{\"threadId\":\"th-1\",\"turn\":{\"id\":\"tu\",$how}}}" ;;
  esac
done
"#;

#[tokio::test]
async fn a_blocked_agent_whose_restarts_hang_until_it_is_stuck_can_still_be_woken() {
    let mut s = Scene::start_with("", 60_000, quick()).await;
    s.runs("codex", CODEX);
    s.wake();
    s.watcher.until("can't work right now").await;
    assert_eq!(s.turns(), 1);
    s.mark("silent");
    s.kill_agent();
    s.watcher.until("is stuck.**").await;
    assert!(!s.runners.busy("ch/wren"));
    assert!(s.limit().is_some(), "a hang is no success");

    std::fs::remove_file(s.work.path().join("silent")).unwrap();
    s.mend();
    let ash = s.ash.clone();
    s.ch.tell_wren(&ash, "I raised the limit").await;
    s.wake();
    s.watcher.until("works again.**").await;
    pause(500).await;
    assert_eq!(s.turns(), 2);
    assert_eq!(s.limit(), None);
    assert_eq!(s.watcher.letters().await.len(), 2);
    s.stop();
}

const KIMI: &str = r#"#!/bin/sh
while read -r line; do
  id=$(printf '%s' "$line" | grep -o '"id":[^,}]*' | head -n 1)
  case "$line" in
    *'"method":"initialize"'*) echo "{$id,\"result\":{}}" ;;
    *'"method":"session/new"'*) echo "{$id,\"result\":{\"sessionId\":\"a-1\"}}" ;;
    *'"method":"session/prompt"'*)
      printf '%s\n' "$line" >> DIR/asked
      if [ -e DIR/bad ]; then
        echo "{$id,\"error\":{\"code\":-32600,\"message\":\"Invalid request: another turn is already in progress\"}}"
        if [ -e DIR/dies ]; then sleep 0.1; exit 3; fi
      else
        echo x >> DIR/turns
        echo "{$id,\"result\":{\"stopReason\":\"end_turn\"}}"
      fi ;;
  esac
done
"#;

#[tokio::test]
async fn a_message_kimi_refuses_while_busy_is_given_again_after_a_restart_of_kiwi() {
    let mut s = Scene::start_with("", 60_000, quick_ends()).await;
    s.runs("kimi", KIMI);
    s.wake();
    s.until_asked(1).await;
    pause(300).await;
    assert!(s.runners.busy("ch/wren"), "the message waits");
    assert_eq!((s.asks().len(), s.limit()), (1, None));
    assert!(s.watcher.letters().await.is_empty());
    assert_eq!(s.runners.wanted("ch", "wren").await.unwrap().unread, 1);

    let runners = Runners::default();
    let _ = runners.shared.set(Arc::downgrade(&s.daemon.shared));
    let home = s.home.path().to_path_buf();
    let store = s.daemon.shared.store.clone();
    s.sup = Supervised::start_with(home, store, runners.clone(), 60_000, quick_ends());
    s.runners = runners;
    s.mend();
    s.wake();
    s.until_asked(2).await;
    for _ in 0..200 {
        if s.turns() == 1 && !s.runners.busy("ch/wren") {
            break;
        }
        pause(25).await;
    }
    assert_eq!(s.turns(), 1);
    assert!(s.watcher.letters().await.is_empty());
    s.stop();
}

#[tokio::test]
async fn a_kimi_that_refuses_and_exits_again_and_again_is_told_to_the_lead() {
    let mut s = Scene::start_with("", 60_000, quick()).await;
    s.runs("kimi", KIMI);
    s.mark("dies");
    s.wake();
    let blocked = s.watcher.until("can't work right now").await;
    assert!(
        blocked.body.contains("3 turns in a row failed"),
        "{}",
        blocked.body
    );
    s.mend();
    s.watcher.until("works again.**").await;
    assert_eq!(s.turns(), 1);
    s.stop();
}

fn quick_ends() -> kiwi_harness::Knobs {
    kiwi_harness::Knobs {
        grace: Duration::from_millis(200),
        ..kiwi_harness::Knobs::default()
    }
}

#[test]
fn a_turn_of_its_own_that_never_ends_is_told_at_once_and_in_plain_words() {
    let mut l = Live::default();
    let busy = kiwi_harness::acp::BUSY_TOO_LONG;
    let news = l.judge("wren", false, Some(busy)).unwrap();
    assert_eq!(
        news.text("wren", &["T2".into()]),
        "**wren can't work right now.** The reason: busy for a long time with work it started itself, and it takes no messages meanwhile. Waiting for it: T2. Kiwi keeps trying it, less and less often, and says when it works again."
    );
    assert_eq!(l.judge("wren", false, Some(busy)), None, "told once");
    assert!(matches!(
        l.judge("wren", true, None),
        Some(News::Works { .. })
    ));
}

const SERVES: &str = r#"#!/bin/sh
while read -r line; do
  printf '%s\n' "$line" >> DIR/asked
  echo '{"type":"system","subtype":"init","session_id":"s1"}'
  if [ ! -e DIR/served ]; then
    touch DIR/served
    echo '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"npm run dev -- --token x","description":"Start the site"}}]}}'
    echo '{"type":"system","subtype":"background_tasks_changed","tasks":[{"task_id":"b1","description":"Start the site"}]}'
    echo '{"type":"system","subtype":"task_started","task_id":"b1","tool_use_id":"t1","description":"Start the site"}'
  fi
  echo '{"type":"result","subtype":"success","is_error":false,"result":"done"}'
  if [ -e DIR/own ]; then
    rm DIR/own
    sleep 0.3
    echo '{"type":"system","subtype":"init","session_id":"s1"}'
    sleep 0.5
    echo '{"type":"result","subtype":"success","is_error":false,"result":"by itself"}'
  fi
done
"#;

#[tokio::test]
async fn status_says_what_an_idle_agent_waits_for_and_that_it_was_ended_until_the_next_turn() {
    let knobs = kiwi_harness::Knobs {
        park_after: Some(Duration::from_millis(200)),
        stall: Duration::from_secs(5),
        background_limit: Duration::from_millis(1_500),
        ..quick()
    };
    let mut s = Scene::start_with("", 60_000, knobs).await;
    s.runs("claude", SERVES);
    s.read_up_to(4);
    s.mark("own");
    s.brief();
    let waits = json!(["idle", "waits for its command: Start the site"]);
    s.until_doing(&waits).await;
    let what = json!({"kind": "waits", "what": "Start the site"});
    assert_eq!(s.command(), Some(what));
    s.until_doing(&json!(["working", null])).await;
    assert_eq!(s.command(), None);
    assert!(s.runners.busy("ch/wren"), "a turn it started by itself");
    s.until_doing(&waits).await;
    let ended = json!(["idle", "its command was ended after 0 minutes"]);
    s.until_doing(&ended).await;
    pause(300).await;
    assert_eq!(s.doing(), ended);
    let cut = json!({"kind": "ended", "after": 1_500});
    assert_eq!(s.command(), Some(cut));

    s.wake_for("Time to stand up").await;
    s.until_asked(2).await;
    s.until_doing(&json!(["idle", null])).await;
    assert_eq!(s.command(), None);
    let told = s.last_ask();
    assert!(told.contains("“Start the site”"), "{told}");
    assert!(!told.contains("token"), "{told}");
    s.stop();
}

#[test]
fn a_limit_is_said_in_whole_hours_or_minutes() {
    let said = [60, 90 * 60, 60 * 60, 2 * 60 * 60].map(|s| long(Duration::from_secs(s)));
    assert_eq!(said, ["1 minute", "90 minutes", "1 hour", "2 hours"]);
}

const PI: &str = r#"#!/bin/sh
while read -r line; do
  id=$(printf '%s' "$line" | grep -o '"id":[^,}]*' | head -n 1)
  case "$line" in
    *'"type":"get_state"'*) echo "{\"type\":\"response\",$id,\"success\":true,\"data\":{\"sessionId\":\"s1\"}}" ;;
    *'"type":"prompt"'*)
      printf '%s\n' "$line" >> DIR/asked
      if [ -e DIR/vanishes ]; then rm DIR/vanishes; mv "$0" DIR/gone; exit 3; fi
      echo "{\"type\":\"response\",$id,\"success\":true,\"data\":{}}"
      if [ -e DIR/bad ]; then echo '{"type":"message_update","assistantMessageEvent":{"type":"error","reason":"Claude usage limit reached"}}'; fi
      echo '{"type":"agent_settled"}' ;;
  esac
done
"#;

#[tokio::test]
async fn a_schedule_survives_an_exit_and_a_restart_that_finds_no_program() {
    let mut s = Scene::start_with("", 100, quick()).await;
    s.runs("pi", PI);
    s.read_up_to(4);
    s.brief();
    s.watcher.until("can't work right now").await;
    s.read_all().await;
    s.mark("vanishes");
    s.wake_for("Time to stand up").await;
    s.until_asked(2).await;
    for _ in 0..200 {
        if s.agent_log().matches("harness didn't start").count() > 1 {
            break;
        }
        pause(25).await;
    }
    assert!(s.agent_log().contains("harness didn't start"));

    s.mend();
    let bin = s.ask.bin.clone().unwrap();
    std::fs::rename(s.work.path().join("gone"), bin).unwrap();
    let ash = s.ash.clone();
    s.ch.tell_wren(&ash, "it is installed again").await;
    s.ask.why = UNREAD_MESSAGES.into();
    s.ask.unread = 1;
    s.wake();
    s.watcher.until("works again.**").await;
    s.read_all().await;
    pause(800).await;
    let after = s.asks().split_off(2).join("\n");
    assert_eq!(after.matches("Time to stand up").count(), 1, "{after}");
    assert_eq!(s.watcher.letters().await.len(), 2);
    s.stop();
}

#[test]
fn what_is_held_during_a_try_is_owed_a_turn_after_it() {
    let now = Wanted {
        docs: 1,
        ..Wanted::default()
    };
    for why in [Start::Doc, Start::Due("stand up".into())] {
        let mut l = Live {
            blocked: Some("no".into()),
            busy: true,
            ..Live::default()
        };
        let when = l.start(&why, Some(&now), RENUDGE_MS, Instant::now());
        assert_eq!(when, Try::Later);
        l.judge("wren", true, None);
        assert!(l.wants_a_turn(&now), "{why:?}");
    }
    assert!(!Live::default().wants_a_turn(&now));
}

#[tokio::test]
async fn a_look_that_finds_nothing_starts_no_turn_and_one_with_a_message_starts_it_cold() {
    let mut s = Scene::start("", 60_000).await;
    s.mend();
    s.read_all().await;
    s.ask.unread = 8_228;
    s.wake();
    pause(400).await;
    assert_eq!(s.turns(), 0, "nothing waits for it");
    assert!(!s.sup.is_live("ch", "wren"));

    let ash = s.ash.clone();
    s.ch.tell_wren(&ash, "one more").await;
    s.wake();
    s.until_asked(1).await;
    assert!(s.last_ask().contains("A message waits for you"));
    assert!(s.last_ask().contains("--for-me"));
    assert!(s.sup.is_live("ch", "wren"));
    s.stop();
}

#[tokio::test]
async fn who_a_message_is_for_is_decided_by_the_one_rule_for_an_agent_and_for_the_lead() {
    let mut s = Scene::start("", 60_000).await;
    s.mend();
    let ash = s.ash.clone();
    let role =
        |member: &str, role: &str| json!({ "op": "role.set", "member": member, "role": role });
    s.ch.event(&ash, role("wren", "reviewer")).await;
    let mut asked = 0;
    for (lead, to, body, wakes) in [
        (false, json!(["*"]), "everyone", true),
        (false, json!(["role:reviewer"]), "all reviewers", true),
        (false, json!(["bee"]), "ask @wren too", true),
        (false, json!(["bee"]), "only you", false),
        (false, json!([]), "in general", false),
        (true, json!([]), "in general", true),
        (true, json!(["bee"]), "only you", false),
    ] {
        if lead {
            s.ch.event(&ash, role("wren", "lead")).await;
        }
        s.read_all().await;
        s.ch.send(&ash, json!({ "kind": "msg", "body": body, "to": to }))
            .await;
        s.wake();
        if wakes {
            asked += 1;
            s.until_asked(asked).await;
            assert_eq!(s.last_ask().contains("--for-me"), !lead, "{to} {body}");
        }
        pause(300).await;
        assert_eq!(s.asks().len(), asked, "lead: {lead}, to {to}: {body}");
    }
    s.read_all().await;
    let bee = s.bee.clone();
    s.ch.tell_wren(&bee, "from an agent").await;
    s.wake();
    s.until_asked(asked + 1).await;
    assert!(s.last_told().contains("A message waits for you"));
    s.stop();
}

#[tokio::test]
async fn a_look_that_fails_starts_no_turn_and_is_tried_again_until_it_can_tell() {
    let mut s = Scene::start("", 600).await;
    s.mend();
    s.read_all().await;
    s.line(Line::Cut);
    s.wake();
    pause(700).await;
    assert_eq!(s.turns(), 0, "it can't know whether something waits");
    s.line(Line::Open);
    pause(1_500).await;
    assert_eq!(s.turns(), 0, "nothing waits");

    s.line(Line::Cut);
    let ash = s.ash.clone();
    s.wake();
    pause(200).await;
    let lead = json!({ "op": "role.set", "member": "wren", "role": "lead" });
    s.ch.event(&ash, lead).await;
    s.ch.send(&ash, json!({ "kind": "msg", "body": "for the lead" }))
        .await;
    s.wake_for("Time to stand up").await;
    s.until_asked(1).await;
    assert!(s.last_ask().contains("Time to stand up"));
    pause(400).await;
    assert_eq!(s.turns(), 1, "a schedule needs no relay, a message does");
    s.line(Line::Open);
    s.until_asked(2).await;
    pause(400).await;
    assert_eq!(s.turns(), 2, "the person's words, once it can tell");
    assert!(s.last_told().ends_with("): for the lead"));
    s.stop();
}

#[tokio::test]
async fn what_a_turn_left_unread_is_told_again_once_the_relay_is_back() {
    let mut s = Scene::start("", 600).await;
    s.mend();
    s.mark("slow");
    s.wake();
    s.until_asked(1).await;
    s.line(Line::Cut);
    pause(3_500).await;
    assert_eq!(s.asks().len(), 1);
    assert!(!s.runners.busy("ch/wren"), "the turn is over");
    s.line(Line::Open);
    s.until_asked(2).await;
    assert!(s.last_ask().contains("A message waits for you"));
    s.read_all().await;
    s.stop();
}

#[tokio::test]
async fn two_looks_at_the_same_message_start_one_turn() {
    let mut s = Scene::start("", 60_000).await;
    s.mend();
    s.mark("slow");
    s.wake();
    s.wake();
    s.until_asked(1).await;
    s.wake();
    s.wake();
    pause(400).await;
    assert_eq!(s.asks().len(), 1);

    let ash = s.ash.clone();
    s.ch.tell_wren(&ash, "one more").await;
    s.wake();
    s.wake();
    pause(5_000).await;
    assert_eq!(s.asks().len(), 2, "a new message is told once");
    s.stop();
}

#[tokio::test]
async fn a_doc_line_written_during_a_turn_reaches_that_turn() {
    for message_after in [false, true] {
        let mut s = Scene::start("", 60_000).await;
        s.mend();
        s.mark("slow");
        s.wake();
        s.until_asked(1).await;
        s.doc_line("ash", 1).await;
        assert!(s.runners.busy("ch/wren"), "the first turn still runs");
        if message_after {
            let ash = s.ash.clone();
            s.ch.tell_wren(&ash, "one more").await;
            s.ask.why = UNREAD_MESSAGES.into();
            s.ask.unread = 1;
            s.wake();
        }
        s.until_asked(2 + usize::from(message_after)).await;
        let asks = s.asks();
        assert!(asks[1].contains(DOC_LINE), "{asks:#?}");
        assert_eq!(asks.join("").matches(DOC_LINE).count(), 1, "{asks:#?}");
        s.stop();
    }
}

#[test]
fn a_failed_look_always_pauses_before_the_next() {
    for first_ms in [1, 5, 6] {
        assert_eq!(first_pause(first_ms), Duration::from_millis(1));
    }
    assert_eq!(first_pause(30_000), Duration::from_secs(5));
}

#[tokio::test]
async fn a_schedule_keeps_its_words_when_messages_wait_and_counts_only_the_agents_own() {
    let mut s = Scene::start("", 60_000).await;
    s.mend();
    s.read_up_to(3);
    s.ask.why = "Time to stand up".into();
    s.ask.unread = 8_228;
    s.wake();
    s.until_asked(1).await;
    let told = s.last_ask();
    assert!(told.contains("Time to stand up"), "{told}");
    assert!(told.contains("A message waits for you"), "{told}");

    s.read_all().await;
    s.wake();
    s.until_asked(2).await;
    let told = s.last_ask();
    assert!(told.contains("Time to stand up"), "{told}");
    assert!(!told.contains("for you"), "{told}");
    s.stop();
}

const PI_WORKS: &str = r#"#!/bin/sh
while read -r line; do
  id=$(printf '%s' "$line" | grep -o '"id":[^,}]*' | head -n 1)
  case "$line" in
    *'"type":"get_state"'*) echo "{\"type\":\"response\",$id,\"success\":true,\"data\":{\"sessionId\":\"s1\"}}" ;;
    *'"type":"prompt"'*)
      printf '%s\n' "$line" >> DIR/asked
      echo "{\"type\":\"response\",$id,\"success\":true,\"data\":{}}"
      echo '{"type":"tool_execution_start","toolCallId":"c1","toolName":"bash","args":{"command":"bun test"}}'
      while [ ! -e DIR/go ]; do sleep 0.05; done
      echo '{"type":"tool_execution_end","toolCallId":"c1","toolName":"bash","result":{"content":[{"type":"text","text":"12 pass"}]},"isError":false}'
      echo '{"type":"agent_settled"}' ;;
  esac
done
"#;

#[tokio::test]
async fn the_session_of_an_agent_kiwi_started_as_it_works() {
    let knobs = kiwi_harness::Knobs {
        stall: Duration::from_secs(30),
        ..quick()
    };
    let mut s = Scene::start_with("", 60_000, knobs).await;
    s.runs("pi", PI_WORKS);
    s.read_up_to(4);
    s.brief();
    s.until_asked(1).await;
    s.until_doing(&json!(["working", "Bash"])).await;

    let env = std::env::vars().collect();
    let seat = crate::agent_session::Seat {
        id: "ch/wren".into(),
        harness: "pi".into(),
        session: s.runners.session("ch/wren"),
        dir: s.work.path().to_string_lossy().into_owned(),
    };
    assert_eq!(seat.session.as_deref(), Some("s1"));
    let step = crate::agent_session::step(s.home.path(), &env, &seat).unwrap();
    assert_eq!(step["state"], "running", "{step}");
    assert_eq!(step["about"], "bun test", "{step}");

    s.mark("go");
    s.until_doing(&json!(["idle", null])).await;
    let read = crate::agent_session::read(s.home.path(), &env, &seat, 50, None, &[]);
    let rows = read["rows"].as_array().unwrap();
    let tool = rows.iter().find(|r| r["kind"] == "tool").unwrap();
    assert_eq!(tool["state"], "done", "{read}");
    let id = tool["id"].as_str().unwrap();
    let body = crate::agent_session::body(s.home.path(), &env, &seat, id).unwrap();
    assert!(body.to_string().contains("12 pass"), "{body}");
    s.stop();
}

const STEPS: &str = r#"#!/bin/sh
while read -r line; do
  id=$(printf '%s' "$line" | grep -o '"id":[^,}]*' | head -n 1)
  case "$line" in
    *'"method":"initialize"'*)
      echo "{$id,\"result\":{\"agentCapabilities\":{\"sessionCapabilities\":{\"resume\":{}}}}}" ;;
    *'"method":"session/resume"'*)
      if [ -e DIR/keeps ]; then echo "{$id,\"result\":{}}"
      else echo "{$id,\"error\":{\"code\":-32002,\"message\":\"session not found\"}}"; fi ;;
    *'"method":"session/new"'*) touch DIR/keeps; echo "{$id,\"result\":{\"sessionId\":\"a-2\"}}" ;;
    *'"method":"session/prompt"'*)
      printf '%s\n' "$line" >> DIR/asked
      n=$(grep -c '' DIR/asked)
      while [ ! -e "DIR/say-$n" ] && [ ! -e DIR/free ]; do sleep 0.02; done
      why=$(cat "DIR/say-$n" 2>/dev/null)
      if [ -n "$why" ]; then
        echo "{$id,\"error\":{\"code\":-32600,\"message\":\"$why\"}}"
      else
        printf '%s\n' "$line" >> DIR/answered
        echo "{$id,\"result\":{\"stopReason\":\"end_turn\"}}"
      fi
      echo x >> DIR/turns ;;
  esac
done
"#;

impl Scene {
    async fn in_steps(first_ms: u64) -> Scene {
        let mut s = unbriefed(first_ms).await;
        s.runs("opencode", STEPS);
        s.is_saved();
        s
    }

    fn is_saved(&self) {
        let row = json!({
            "channel": "ch", "agent": "wren", "dir": self.work.path(),
            "harness": self.ask.harness, "at": 1
        });
        let row = serde_json::from_value(row).unwrap();
        self.daemon.shared.store.put_agent(&row).unwrap();
    }

    fn was_told_in(&mut self, session: &str) {
        self.was_saved_in(session);
        let store = &self.daemon.shared.store;
        let part = Part::Role(ROLE.into()).saved();
        store.set_told("ch", "wren", session, Some(&part)).unwrap();
    }

    fn was_saved_in(&mut self, session: &str) {
        let store = &self.daemon.shared.store;
        let (dir, harness) = (self.work.path(), &self.ask.harness);
        let row = json!({
            "channel": "ch", "agent": "wren", "dir": dir, "harness": harness,
            "at": 1, "session": session
        });
        store
            .put_agent(&serde_json::from_value(row).unwrap())
            .unwrap();
        self.ask.session = Some(session.into());
    }

    fn says(&self, nth: usize, error: &str) {
        let part = self.work.path().join("part");
        std::fs::write(&part, error).unwrap();
        std::fs::rename(part, self.work.path().join(format!("say-{nth}"))).unwrap();
    }

    fn answered(&self) -> Vec<String> {
        let answered = std::fs::read_to_string(self.work.path().join("answered"));
        let answered = answered.unwrap_or_default();
        answered.lines().map(str::to_string).collect()
    }

    async fn until_answered(&self, times: usize) {
        for _ in 0..600 {
            if self.answered().len() >= times {
                return;
            }
            pause(25).await;
        }
        panic!("answered {}, not {times}", self.answered().len());
    }

    fn kiwi_restarts(&mut self, first_ms: u64) {
        let runners = Runners::default();
        let _ = runners.shared.set(Arc::downgrade(&self.daemon.shared));
        let home = self.home.path().to_path_buf();
        let store = self.daemon.shared.store.clone();
        self.ask.session = store.agents().unwrap()[0].session.clone();
        self.sup = Supervised::start_with(home, store, runners.clone(), first_ms, quick_ends());
        self.runners = runners;
    }

    fn knew_its_instructions_from_the_first_answer_on(&self) {
        let answered = self.answered();
        let told = answered.iter().filter(|a| a.contains(TOLD)).count();
        assert!(answered[0].contains(TOLD), "{answered:#?}");
        assert_eq!(told, 1, "{answered:#?}");
    }
}

#[tokio::test]
async fn a_replaced_session_whose_first_turn_fails_gets_its_instructions_on_kiwis_own_nudge() {
    let mut s = Scene::in_steps(150).await;
    s.ask.session = Some("a-1".into());
    s.says(1, "no answer");
    s.mark("free");
    s.wake();
    s.until_answered(1).await;
    s.read_all().await;
    s.wake_for("stand up").await;
    s.until_answered(2).await;
    s.knew_its_instructions_from_the_first_answer_on();
    s.stop();
}

#[tokio::test]
async fn an_earlier_turn_that_ends_well_does_not_prove_instructions_that_were_refused() {
    let mut s = Scene::in_steps(60_000).await;
    s.read_all().await;
    s.ask.session = Some("a-1".into());
    s.wake_for("stand up").await;
    s.until_asked(1).await;
    s.wake_for("sit down").await;
    s.says(1, "");
    s.says(2, "no answer");
    s.until_turn_over(2).await;
    s.mark("free");
    s.kiwi_restarts(60_000);
    s.wake_for("walk").await;
    s.until_answered(2).await;
    s.knew_its_instructions_from_the_first_answer_on();
    s.stop();
}

#[tokio::test]
async fn words_queued_behind_refused_instructions_bring_them_along() {
    let mut s = Scene::in_steps(60_000).await;
    s.read_all().await;
    let ash = s.ash.clone();
    s.ch.tell_wren(&ash, "paint the door").await;
    s.ask.why = UNREAD_MESSAGES.into();
    s.ask.unread = 1;
    s.wake();
    s.until_asked(1).await;
    s.ch.tell_wren(&ash, "and the gate").await;
    s.wake();
    pause(500).await;
    s.says(1, "no answer");
    s.mark("free");
    s.until_answered(1).await;
    s.knew_its_instructions_from_the_first_answer_on();
    s.stop();
}

#[tokio::test]
async fn after_any_number_of_refused_tries_the_first_answer_had_the_instructions() {
    let s = Scene::in_steps(40).await;
    for nth in 1..=4 {
        s.says(nth, "Claude usage limit reached");
    }
    s.mark("free");
    s.wake();
    s.until_answered(1).await;
    s.knew_its_instructions_from_the_first_answer_on();
    s.stop();
}

#[tokio::test]
async fn a_session_that_went_on_without_readable_instructions_gets_them_after_a_restart() {
    let mut s = Scene::in_steps(100).await;
    s.read_all().await;
    s.ask.brief = None;
    s.mark("free");
    s.line(Line::Cut);
    s.wake_for("stand up").await;
    s.until_answered(1).await;
    assert!(!s.answered()[0].contains(TOLD));
    s.until_turn_over(1).await;
    pause(200).await;
    s.line(Line::Open);
    s.kiwi_restarts(100);
    assert_eq!(s.ask.session.as_deref(), Some("a-2"));
    for (nth, told) in [(2, true), (3, false)] {
        s.wake_for(&format!("wake {nth}")).await;
        s.until_answered(nth).await;
        assert_eq!(s.answered()[nth - 1].contains(TOLD), told, "{nth}");
    }
    s.stop();
}

#[tokio::test]
async fn an_agent_that_is_stopped_while_it_waits_for_its_instructions_is_told_nothing_more() {
    let mut s = Scene::in_steps(2_000).await;
    s.read_all().await;
    s.line(Line::Cut);
    s.wake_for("stand up").await;
    let waits = || s.agent_log().contains("waits for its instructions");
    for _ in 0..200 {
        if waits() {
            break;
        }
        pause(25).await;
    }
    assert!(waits(), "{}", s.agent_log());
    s.sup.park("ch", "wren");
    pause(7_500).await;
    assert_eq!(s.runners.needs("ch/wren", None), Needs::Instructions);

    s.line(Line::Open);
    s.mark("free");
    s.wake_for("sit down").await;
    s.until_answered(1).await;
    s.knew_its_instructions_from_the_first_answer_on();
    assert!(!s.answered()[0].contains("as they were saved"));
    s.stop();
}

#[tokio::test]
async fn an_agent_started_again_gets_nothing_that_waited_for_the_one_before() {
    let mut s = Scene::in_steps(1_500).await;
    s.read_all().await;
    s.line(Line::Cut);
    s.wake_for("stand up").await;
    for _ in 0..200 {
        if s.agent_log().contains("waits for its instructions") {
            break;
        }
        pause(25).await;
    }
    s.sup.park("ch", "wren");
    for _ in 0..200 {
        if !s.sup.is_live("ch", "wren") {
            break;
        }
        pause(5).await;
    }
    assert!(!s.sup.is_live("ch", "wren"));
    s.wake_for("sit down").await;
    s.line(Line::Open);
    s.mark("free");
    s.until_answered(1).await;
    pause(3_000).await;
    let asked = s.asks().into_iter();
    let prompts: Vec<String> = asked.filter(|a| a.contains("session/prompt")).collect();
    assert_eq!(prompts.len(), 1, "{prompts:#?}");
    assert!(prompts[0].contains("sit down"), "{prompts:#?}");
    s.stop();
}

#[tokio::test]
async fn a_session_opened_in_place_of_a_told_one_gets_the_saved_instructions() {
    let mut s = Scene::in_steps(60_000).await;
    s.read_all().await;
    s.was_told_in("a-1");
    s.line(Line::Cut);
    s.mark("free");
    s.wake_for("stand up").await;
    s.until_answered(1).await;
    let first = &s.answered()[0];
    assert!(first.contains("a-2") && first.contains("as they were saved"));
    s.stop();
}

const WORKS: &str = r#"#!/bin/sh
while read -r line; do
  printf '%s\n' "$line" >> DIR/asked
  echo '{"type":"system","subtype":"init","session_id":"s-1"}'
  echo '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Bash","input":{}}]}}'
done
"#;

#[tokio::test]
async fn instructions_of_a_turn_that_kiwi_did_not_see_end_are_given_again() {
    let mut s = unbriefed(60_000).await;
    s.read_all().await;
    s.runs("claude", WORKS);
    s.is_saved();
    s.wake_for("stand up").await;
    s.until_asked(1).await;
    assert!(s.last_told().contains(TOLD));
    s.until_doing(&json!(["working", "Bash"])).await;
    let told = s.daemon.shared.store.told("ch", "wren").unwrap();
    assert_eq!(told.unwrap_or_default(), "");
    s.kiwi_restarts(60_000);
    s.wake_for("sit down").await;
    s.until_asked(2).await;
    assert!(s.last_told().contains(TOLD), "{}", s.last_told());
    s.stop();
}

const COMPACTS: &str = r#"#!/bin/sh
while read -r line; do
  printf '%s\n' "$line" >> DIR/asked
  echo '{"type":"system","subtype":"init","session_id":"s-1"}'
  while [ ! -e DIR/go ]; do sleep 0.02; done
  echo '{"type":"system","subtype":"compact_boundary"}'
  echo '{"type":"result","subtype":"success","is_error":false,"result":"ok"}'
  echo x >> DIR/turns
done
"#;

#[tokio::test]
async fn a_late_read_for_an_agent_that_left_does_not_cost_the_next_start_its_instructions() {
    let mut s = unbriefed(1_000).await;
    s.read_all().await;
    s.runs("claude", COMPACTS);
    s.is_saved();
    s.wake_for("stand up").await;
    s.until_asked(1).await;
    assert!(s.runners.was_handed("ch/wren"));
    let at = ("ch".to_string(), "wren".to_string());
    let seat = s.daemon.shared.sessions.lock().unwrap()[&at].clone();
    let reading = seat.lock().await;
    s.mark("go");
    s.until_turn_over(1).await;
    pause(200).await;
    s.sup.park("ch", "wren");
    for _ in 0..200 {
        if !s.runners.was_handed("ch/wren") {
            break;
        }
        pause(25).await;
    }
    assert!(!s.sup.is_live("ch", "wren"));
    drop(reading);
    pause(1_000).await;
    s.line(Line::Cut);
    s.wake_for("sit down").await;
    s.until_asked(2).await;
    let told = s.last_told();
    assert!(told.contains("as they were saved"), "{told}");
    s.stop();
}

#[tokio::test]
async fn a_session_that_an_older_kiwi_saved_beside_an_older_note_is_told() {
    let mut s = unbriefed(60_000).await;
    s.read_all().await;
    s.was_told_in("s0");
    s.was_saved_in("s1");
    let store = &s.daemon.shared.store;
    assert_eq!(store.told("ch", "wren").unwrap().as_deref(), Some("s0"));
    s.wake_for("stand up").await;
    s.until_asked(1).await;
    assert_eq!(s.last_told().matches(TOLD).count(), 1, "{}", s.last_told());
    s.stop();
}

const KEEPS: &str = r#"#!/bin/sh
mkdir -p DIR/config/projects/w
id=11111111-2222-4333-8444-555555555555
while read -r line; do
  printf '%s\n' "$line" >> DIR/asked
  at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  if [ -e DIR/keeps ]; then
    printf '%s\n' "$line" | sed "s/^{/{\"timestamp\":\"$at\",/" >> DIR/config/projects/w/$id.jsonl
  fi
  echo "{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"$id\"}"
  echo '{"type":"result","subtype":"error","is_error":true,"errors":["no answer"]}'
  echo x >> DIR/turns
done
"#;

#[tokio::test]
async fn instructions_that_claude_kept_from_a_refused_prompt_are_not_repeated() {
    for keeps in [true, false] {
        let mut s = unbriefed(60_000).await;
        s.runs("claude", KEEPS);
        let claude = s.work.path().join("config").to_string_lossy().into_owned();
        let env = [("CLAUDE_CONFIG_DIR".to_string(), claude)];
        s.runners.env.set(env.into()).unwrap();
        if keeps {
            s.mark("keeps");
        }
        for nth in 1..=3 {
            s.wake_for(&format!("wake {nth}")).await;
            s.until_turn_over(nth).await;
            pause(300).await;
            let told = nth == 1 || !keeps;
            assert_eq!(s.last_told().contains(TOLD), told, "{keeps}, {nth}");
        }
        assert_eq!(s.runners.is_told("ch/wren"), keeps);
        s.stop();
    }
}

const CHANGED: &str = "about your role has changed. This replaces";

impl Scene {
    async fn in_a_role(harness: &str, script: Option<&str>) -> Scene {
        let mut s = unbriefed(60_000).await;
        if let Some(script) = script {
            let asked = "printf '%s\\n' \"$line\" >> DIR/asked";
            let script = match script.contains("DIR/asked") {
                true => script.to_owned(),
                false => script.replace(
                    "echo x >> DIR/turns",
                    &format!("{asked}; echo x >> DIR/turns"),
                ),
            };
            s.runs(harness, &script);
        }
        s.is_saved();
        s.read_all().await;
        s
    }

    async fn says_of_roles(&mut self, facts: &[(&str, Option<&str>)]) {
        let ash = self.ash.clone();
        for (key, value) in facts {
            let ev = match value {
                Some(value) => json!({ "op": "fact.set", "key": key, "value": value }),
                None => json!({ "op": "fact.del", "key": key }),
            };
            self.ch.event(&ash, ev).await;
        }
    }

    async fn leads(&mut self, name: &str) {
        let ash = self.ash.clone();
        let lead = json!({ "op": "role.set", "member": name, "role": "lead" });
        self.ch.event(&ash, lead).await;
    }

    async fn signs_wren_as_the_lead(&mut self) {
        let (ash, key) = (self.ash.clone(), self.ch.key.clone());
        let seat = self.daemon.shared.session("ch", "wren").unwrap();
        let wren = seat.lock().await.access.id.clone();
        let named = json!({
            "op": "scope.set", "member": "wren", "pk": wren.pk, "scopes": null,
            "lead": true, "wasLead": false,
        });
        self.ch.event(&ash, named).await;
        let members = json!([
            record(&ash, &key, &ash),
            record_with(&ash, &key, &wren, signed_lead()),
            record(&ash, &key, &self.bee),
        ]);
        let what = "PUT /v1/rooms/ROOM/members";
        self.ch.asks(what, &members.to_string()).await;
        let here = json!([{ "name": "ash", "pk": ash.pk }]);
        let moved = json!({ "op": "room.members", "id": "r1", "name": "ops", "members": here });
        self.ch.event(&ash, moved).await;
    }

    /// The whole prompt its next wake brought.
    async fn reads_next(&mut self) -> String {
        let nth = self.asks().len() + 1;
        self.wake_for(&format!("step {nth}")).await;
        self.until_asked(nth).await;
        self.until_turn_over(nth).await;
        let asked = self.last_ask();
        assert!(asked.contains(&format!("step {nth}")), "{asked}");
        asked
    }

    async fn reads_nothing_new(&mut self) {
        let asked = self.reads_next().await;
        for word in [TOLD, "This replaces", "security", "orchestrator"] {
            assert!(!asked.contains(word), "{word}: {asked}");
        }
    }
}

async fn a_changed_role_reaches(harness: &str, script: Option<&str>) {
    let mut s = Scene::in_a_role(harness, script).await;
    let first = s.reads_next().await;
    assert!(first.contains(TOLD) && first.contains("finds holes in payments"));
    s.reads_nothing_new().await;

    s.says_of_roles(&[("brief.security", Some("reads every login"))])
        .await;
    let asked = s.reads_next().await;
    assert!(asked.contains(CHANGED) && asked.contains("reads every login"));
    assert!(asked.contains("src/auth"), "{asked}");
    assert!(!asked.contains(TOLD) && !asked.contains("finds holes"));
    s.reads_nothing_new().await;

    s.says_of_roles(&[
        ("areas.security", Some("src/keys")),
        ("areas.security", Some("src/auth src/payments")),
    ])
    .await;
    s.reads_nothing_new().await;

    s.says_of_roles(&[
        ("areas.security", Some("src/keys")),
        ("brief.security", Some("counts the keys")),
    ])
    .await;
    s.kiwi_restarts(60_000);
    let asked = s.reads_next().await;
    assert!(asked.contains("counts the keys") && asked.contains("src/keys"));
    assert_eq!(asked.matches("This replaces").count(), 1, "{asked}");
    assert!(!asked.contains(TOLD) && !asked.contains("reads every login"));
    s.kiwi_restarts(60_000);
    s.reads_nothing_new().await;

    s.says_of_roles(&[
        ("brief.security", None),
        ("areas.security", None),
        ("brief.guard", Some("counts the keys")),
    ])
    .await;
    let asked = s.reads_next().await;
    assert!(asked.contains("said about your role is gone"), "{asked}");
    assert!(!asked.contains("counts the keys"), "{asked}");
    s.reads_nothing_new().await;
    s.stop();
}

#[tokio::test]
async fn a_changed_role_reaches_a_running_claude_once() {
    a_changed_role_reaches("claude", None).await;
}

#[tokio::test]
async fn a_changed_role_reaches_a_running_codex_once() {
    a_changed_role_reaches("codex", Some(CODEX)).await;
}

#[tokio::test]
async fn a_changed_role_reaches_a_running_acp_program_once() {
    a_changed_role_reaches("kimi", Some(KIMI)).await;
}

async fn a_new_lead_reaches(harness: &str, script: Option<&str>) {
    let mut s = Scene::in_a_role(harness, script).await;
    s.reads_next().await;
    s.leads("wren").await;
    let asked = s.reads_next().await;
    assert!(asked.contains("You're this project's orchestrator now. This replaces"));
    assert!(asked.contains("kiwi spawn --role coder"), "{asked}");
    assert!(!asked.contains(TOLD), "{asked}");
    s.says_of_roles(&[("brief.security", Some("reads every login"))])
        .await;
    s.reads_nothing_new().await;

    s.leads("bee").await;
    let asked = s.reads_next().await;
    let gone = "You're not this project's orchestrator: @bee is. This replaces";
    assert!(asked.contains(gone) && asked.contains("reads every login"));
    assert!(!asked.contains("kiwi spawn --role coder"), "{asked}");
    s.reads_nothing_new().await;
    s.stop();
}

const COMPUTERS: &str = "This person's other computers: Studio, Mini.";

fn signed_lead() -> Value {
    json!({ "at": 2, "persona": {
        "name": "Wren", "instructions": "", "role": "lead", "capabilities": [], "areas": [],
    } })
}

async fn with_computers(wrens_record: Value, labels: &[&str]) -> Scene {
    let knobs = kiwi_harness::Knobs::default();
    let mut s = Scene::start_as("", 60_000, knobs, wrens_record).await;
    s.mend();
    s.is_saved();
    s.read_all().await;
    crate::remote_ask::tests::knows_computers(s.home.path(), labels);
    s
}

#[tokio::test]
async fn a_lead_by_its_signed_record_reads_once_which_other_computers_there_are() {
    for restarts in [false, true] {
        let mut s = with_computers(json!({}), &["Studio", "Mini"]).await;
        let first = s.reads_next().await;
        assert!(!first.contains("other computers"), "{first}");
        s.signs_wren_as_the_lead().await;
        if restarts {
            s.kiwi_restarts(60_000);
        }
        let asked = s.reads_next().await;
        assert!(asked.contains("You're this project's orchestrator now."));
        assert_eq!(asked.matches(COMPUTERS).count(), 1, "{asked}");
        assert!(asked.contains("kiwi spawn --role coder --on NAME"));
        assert!(!s.reads_next().await.contains("other computers"));
        s.stop();
    }
    let mut s = with_computers(signed_lead(), &["Studio", "Mini"]).await;
    assert_eq!(s.reads_next().await.matches(COMPUTERS).count(), 1);
    assert!(!s.reads_next().await.contains("other computers"));
    s.stop();
}

#[tokio::test]
async fn a_lead_without_a_signed_record_or_without_other_computers_reads_nothing_of_them() {
    for (record, labels) in [(json!({}), vec!["Studio"]), (signed_lead(), vec![])] {
        let mut s = with_computers(record, &labels).await;
        s.leads("wren").await;
        let asked = s.reads_next().await;
        assert!(asked.contains("kiwi spawn --role coder"), "{asked}");
        assert!(!asked.contains("other computers"), "{asked}");
        s.stop();
    }
}

#[tokio::test]
async fn a_claude_that_becomes_the_lead_and_stops_being_it_is_told_both_once() {
    a_new_lead_reaches("claude", None).await;
}

#[tokio::test]
async fn a_codex_that_becomes_the_lead_and_stops_being_it_is_told_both_once() {
    a_new_lead_reaches("codex", Some(CODEX)).await;
}

#[tokio::test]
async fn an_acp_program_that_becomes_the_lead_and_stops_being_it_is_told_both_once() {
    a_new_lead_reaches("kimi", Some(KIMI)).await;
}

#[tokio::test]
async fn a_role_that_changes_during_the_first_turn_or_in_a_failed_one_is_told_with_the_next() {
    let mut s = Scene::in_steps(60_000).await;
    s.read_all().await;
    s.wake_for("step 1").await;
    s.until_asked(1).await;
    s.says_of_roles(&[("brief.security", Some("reads every login"))])
        .await;
    s.says(1, "");
    s.until_turn_over(1).await;
    s.says(2, "no answer");
    s.wake_for("step 2").await;
    s.until_turn_over(2).await;
    s.mark("free");
    s.wake_for("step 3").await;
    s.until_answered(2).await;
    let asks = s.asks();
    let changed = |n: usize| asks[n].contains(CHANGED) && asks[n].contains("reads every login");
    assert!(asks[0].contains("finds holes") && !changed(0));
    assert!(changed(1) && changed(2), "{asks:#?}");
    s.stop();
}

#[tokio::test]
async fn a_change_that_cant_be_read_holds_nothing_up_and_comes_with_a_later_prompt() {
    let mut s = Scene::in_a_role("claude", None).await;
    s.reads_next().await;
    s.says_of_roles(&[("brief.security", Some("reads every login"))])
        .await;
    s.line(Line::Cut);
    s.reads_nothing_new().await;
    s.line(Line::Open);
    assert!(s.reads_next().await.contains("reads every login"));
    s.reads_nothing_new().await;
    s.stop();
}

#[tokio::test]
async fn a_first_brief_counts_as_what_it_said_when_it_was_written() {
    let mut s = Scene::in_a_role("claude", None).await;
    let now = crate::store::now_ms();
    s.watcher.session.look_again();
    let view = s.watcher.session.state(&s.watcher.store, now).await;
    let given = kiwi_core::brief::Given {
        role: Some("security"),
        ..Default::default()
    };
    let brief = kiwi_core::brief::hosted_briefing(&view.unwrap().state, "wren", "ch", 1, given);
    s.says_of_roles(&[("brief.security", Some("reads every login"))])
        .await;
    let ask = WakeAsk {
        why: brief.text,
        unread: 0,
        standing: Some(brief.standing),
        purpose: brief.purpose,
        ..s.ask.clone()
    };
    s.sup.wake(ask).unwrap();
    s.until_asked(1).await;
    s.until_turn_over(1).await;
    assert!(s.last_ask().contains("finds holes in payments"));
    let asked = s.reads_next().await;
    assert!(asked.contains(CHANGED) && asked.contains("reads every login"));
    s.reads_nothing_new().await;
    s.stop();
}

#[test]
fn a_part_handed_over_and_taken_back_is_looked_up_again_before_the_next_prompt() {
    let runners = Runners::default();
    let id = "ch/wren";
    let [a, b] = ["a", "b"].map(|words| Part::Role(words.into()));
    runners.in_session(id, Some("s1"), Told::Yes(Some(a.clone())));
    runners.live.lock().unwrap().get_mut(id).unwrap().runs = true;
    runners.handed(id, Handed::Read, Some(a.clone()));
    assert_eq!(runners.needs(id, Some(&a)), Needs::Nothing);
    assert_eq!(runners.needs(id, None), Needs::Nothing);
    assert_eq!(runners.needs(id, Some(&b)), Needs::ALook);
    runners.handed(id, Handed::Read, Some(b.clone()));
    assert_eq!(runners.needs(id, Some(&a)), Needs::ALook);
    assert_eq!(runners.needs(id, Some(&b)), Needs::ALook);
}

#[tokio::test]
async fn a_told_session_nobody_noted_a_part_for_reads_what_it_is_here_for_once_more() {
    let mut s = Scene::in_a_role("claude", None).await;
    s.was_told_in("s1");
    let store = &s.daemon.shared.store;
    store.set_told("ch", "wren", "s1", None).unwrap();
    let asked = s.reads_next().await;
    assert!(asked.contains("@bee is. This replaces") && asked.contains("finds holes"));
    assert!(!asked.contains(TOLD), "{asked}");
    s.reads_nothing_new().await;
    s.stop();
}
