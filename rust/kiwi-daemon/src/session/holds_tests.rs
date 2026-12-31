use super::*;
use crate::session::state::tests::{record, relay_counting};
use crate::store::now_ms;
use std::sync::{Arc, Mutex};

fn session(id: &str) -> Who {
    Who::Session {
        id: id.into(),
        serves: true,
    }
}

#[test]
fn only_the_session_that_holds_the_task_speaks_with_its_number() {
    assert!(speaks(Some("new"), &session("new")));
    assert!(!speaks(Some("new"), &session("old")), "a replaced session");
    assert!(!speaks(Some("new"), &Who::Unknown));
    assert!(!speaks(Some("new"), &Who::Loop));
    assert!(speaks(None, &Who::Loop));
    assert!(!speaks(None, &session("new")));
}

const HEAD: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const NEXT: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

struct World {
    url: String,
    key: String,
    ids: Vec<kiwi_proto::Identity>,
    dir: tempfile::TempDir,
    store: Store,
    asked: Arc<Mutex<Vec<String>>>,
}

struct Seat<'a> {
    world: &'a World,
    session: Session,
    name: String,
    states: Option<String>,
    question: Option<kiwi_ipc::Question>,
    in_an_agent: bool,
}

impl World {
    async fn new() -> World {
        World::with(true).await
    }

    async fn with(numbered: bool) -> World {
        let ids: Vec<_> = ["jon", "ann", "bob", "rev"]
            .iter()
            .map(|n| kiwi_proto::Identity::generate(n))
            .collect();
        let key = kiwi_proto::crypto::new_channel_key();
        let members: Vec<Value> = ids.iter().map(|id| record(&ids[0], &key, id)).collect();
        let on = json!({
            "v": 1, "id": "on", "from": "jon", "kind": "event", "body": "", "ts": 1,
            "ops": 38, "ev": { "op": "numbered.set", "on": numbered },
        });
        let signed = ids[0].sign(on.as_object().unwrap()).unwrap();
        let sealed = kiwi_proto::crypto::seal(&key, "ROOM", &Value::Object(signed), false).unwrap();
        let first = json!({ "seq": 1, "ts": 1001, "iv": sealed.iv, "ct": sealed.ct });
        let asked: Arc<Mutex<Vec<String>>> = Arc::default();
        let (url, _) = Box::pin(relay_counting(vec![first], json!(members), asked.clone())).await;
        let dir = tempfile::tempdir().unwrap();
        let binds: Vec<Value> = ["ann", "bob", "rev"]
            .iter()
            .flat_map(|n| (1..=3).map(move |i| (n, i)))
            .map(|(n, i)| json!({ "alias": "ch", "as": n, "session": format!("{n}{i}") }))
            .collect();
        std::fs::write(
            dir.path().join("config.json"),
            json!({ "channels": {}, "bindings": { "/w": binds } }).to_string(),
        )
        .unwrap();
        let store = Store::open(&dir.path().join("kiwi.db")).unwrap();
        World {
            url,
            key,
            ids,
            dir,
            store,
            asked,
        }
    }

    fn folder(&self) -> PathBuf {
        self.dir.path().join("work")
    }

    fn git(&self, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
            .args([
                "-c",
                "commit.gpgsign=false",
                "-c",
                "init.defaultBranch=main",
            ])
            .args(args)
            .current_dir(self.folder())
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {out:?}");
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    }

    fn commits(&self, text: &str) -> String {
        std::fs::write(self.folder().join("file"), text).unwrap();
        self.git(&["add", "file"]);
        self.git(&["commit", "-q", "-m", text]);
        self.git(&["rev-parse", "HEAD"])
    }

    fn elsewhere(&self) -> World {
        let dir = tempfile::tempdir().unwrap();
        std::fs::copy(
            self.dir.path().join("config.json"),
            dir.path().join("config.json"),
        )
        .unwrap();
        let store = Store::open(&dir.path().join("kiwi.db")).unwrap();
        World {
            url: self.url.clone(),
            key: self.key.clone(),
            ids: self.ids.clone(),
            dir,
            store,
            asked: self.asked.clone(),
        }
    }

    fn reads(&self) -> Option<String> {
        Some(kiwi_ipc::reads_at(self.dir.path()))
    }

    fn restarted(self) -> World {
        let store = Store::open(&self.dir.path().join("kiwi.db")).unwrap();
        World { store, ..self }
    }

    fn seat(&self, session: &str) -> Seat<'_> {
        let who = session.trim_end_matches(char::is_numeric);
        let id = self.ids.iter().find(|i| i.name == who).unwrap().clone();
        let access = crate::session::history::Access {
            relay: self.url.clone(),
            room: "ROOM".into(),
            owner_pk: self.ids[0].pk.clone(),
            epoch: 0,
            keys: json!({ "0": self.key }).as_object().cloned().unwrap(),
            id,
        };
        Seat {
            world: self,
            session: Session::without_key_file("ch", self.dir.path().to_path_buf(), access),
            name: session.into(),
            states: None,
            question: None,
            in_an_agent: who != "jon",
        }
    }

    async fn task(&self, id: i64) -> Task {
        let mut s = self.seat("jon").session;
        let view = s.state(&self.store, now_ms()).await.unwrap();
        view.state.tasks.get(&id).unwrap().clone()
    }

    async fn head(&self) -> i64 {
        let mut s = self.seat("jon").session;
        s.state(&self.store, now_ms()).await.unwrap().state.head
    }

    async fn add(&self, owner: &str) -> i64 {
        let ev = json!({ "op": "task.add", "title": "Work", "owner": owner, "review": "rev" });
        self.seat("jon").sends(ev).await.unwrap()
    }

    async fn give(&self, task: i64, to: Option<&str>) -> i64 {
        let ev = json!({ "op": "task.update", "task": task, "owner": to });
        self.seat("jon").sends(ev).await.unwrap()
    }

    async fn finish(&self, task: i64) {
        let mut jon = self.seat("jon");
        jon.reads(task).await;
        jon.sends(done(task)).await.unwrap();
    }
}

impl Seat<'_> {
    fn caller(&self, reads: Option<String>) -> Caller {
        let mut env = json!({ "CHANNELS_TERMINAL": self.name });
        if self.in_an_agent {
            env["CLAUDECODE"] = json!("1");
            env["CLAUDE_CODE_SESSION_ID"] = json!(self.name);
        }
        Caller::Command {
            env: env.as_object().cloned().unwrap(),
            cwd: self.world.folder(),
            reads,
            stated: self.states.clone(),
            asked: Asked::default(),
            looked: Looked::default(),
        }
    }

    fn printed(&self, caller: &Caller) {
        let reads = &self.world.store.reads;
        if let Some(token) = reads.hand_out(caller.looked().unwrap()) {
            reads.printed(&token);
        }
    }

    async fn sends(&mut self, ev: Value) -> Result<i64, String> {
        Box::pin(self.sends_issued(ev, self.world.reads())).await
    }

    async fn sends_issued(&mut self, ev: Value, reads: Option<String>) -> Result<i64, String> {
        let caller = self.caller(reads);
        self.session.look_again();
        let store = &self.world.store;
        let post = Post::default();
        let sent = called_by(
            caller.clone(),
            self.session.event(store, ev, "event", &[], None, &post),
        )
        .await;
        self.question = caller.question();
        let sent = sent.map_err(|e| e.text())?;
        self.session.look_again();
        self.session
            .confirm(store, sent)
            .await
            .map(|_| sent)
            .map_err(|e| e.text())
    }

    async fn asks_to_hold(&mut self, task: i64) -> Result<i64, String> {
        let mut record = Record::default();
        let who = Who::Session {
            id: self.name.clone(),
            serves: true,
        };
        let hold = record.ask(&who, None, Some(task));
        self.session
            .keep_hold(&self.world.store, task, &record)
            .unwrap();
        self.sends(json!({ "op": "task.hold", "task": task, "on": task, "hold": hold }))
            .await
    }

    async fn says(&mut self, task: i64, body: &str) -> i64 {
        let caller = self.caller(self.world.reads());
        self.session.look_again();
        let opts = kiwi_core::send::SendOptions {
            task: Some(task),
            ..Default::default()
        };
        called_by(caller, self.session.post_msg(&self.world.store, body, opts))
            .await
            .unwrap()
    }

    async fn reads(&mut self, task: i64) {
        let caller = self.loads(task).await;
        self.printed(&caller);
    }

    async fn loads(&mut self, task: i64) -> Caller {
        self.session.look_again();
        let state = self
            .session
            .state(&self.world.store, now_ms())
            .await
            .unwrap()
            .state;
        let read = self
            .session
            .read_task(&self.world.store, &state, &state.tasks[&task]);
        let caller = self.caller(self.world.reads());
        called_by(caller.clone(), read).await;
        caller
    }

    async fn reads_the_steps(&mut self, task: i64) {
        self.session.look_again();
        let store = &self.world.store;
        let state = self.session.state(store, now_ms()).await.unwrap().state;
        let read = self.session.read_steps(store, &state, &state.tasks[&task]);
        let caller = self.caller(self.world.reads());
        called_by(caller.clone(), read).await;
        self.printed(&caller);
    }

    async fn sees_the_board(&mut self, task: i64) {
        self.session.look_again();
        let store = &self.world.store;
        let state = self.session.state(store, now_ms()).await.unwrap().state;
        let row = format!("T{task} doing @ann: Work");
        let caller = self.caller(self.world.reads());
        let read = self.session.read_board(store, &state, &row);
        called_by(caller.clone(), read).await;
        self.printed(&caller);
    }

    async fn starts(&mut self, task: i64) {
        self.reads(task).await;
        self.sends(doing(task)).await.unwrap();
    }

    async fn is_woken(&mut self) {
        self.session.look_again();
        let d = kiwi_core::agent_state::Delivery::default();
        let store = &self.world.store;
        let u = self.session.unread(store, now_ms(), &d).await.unwrap();
        self.session.commit(store, &u, None).await;
    }
}

fn doing(task: i64) -> Value {
    json!({ "op": "task.update", "task": task, "state": "doing" })
}

fn review(task: i64, at: &str) -> Value {
    json!({ "op": "task.update", "task": task, "state": "review", "at": at })
}

fn done(task: i64) -> Value {
    json!({ "op": "task.update", "task": task, "state": "done" })
}

fn approve(task: i64, round: i64, at: &str) -> Value {
    json!({ "op": "task.update", "task": task, "state": "done", "verdict": "approved", "round": round, "at": at })
}

#[tokio::test]
async fn a_replaced_session_changes_nothing_and_can_not_take_its_task_back() {
    let w = World::new().await;
    let t = w.add("ann").await;
    let (mut first, mut bob, mut third) = (w.seat("ann1"), w.seat("bob1"), w.seat("ann2"));
    first.starts(t).await;
    w.give(t, Some("bob")).await;
    bob.starts(t).await;
    assert!(
        first
            .sends(review(t, HEAD))
            .await
            .unwrap_err()
            .contains("is with bob")
    );
    w.give(t, Some("ann")).await;
    third.starts(t).await;
    let before = w.head().await;
    first.reads(t).await;
    let why = first.sends(review(t, HEAD)).await.unwrap_err();
    assert!(why.contains("this session held it before"), "{why}");
    assert_eq!(w.head().await, before, "nothing was sent");
    third.sends(review(t, NEXT)).await.unwrap();
    assert_eq!(
        round_of(&w.task(t).await).unwrap().at.as_deref(),
        Some(NEXT)
    );
}

#[tokio::test]
async fn a_replaced_session_stays_out_after_a_restart() {
    let w = World::new().await;
    let t = w.add("ann").await;
    w.seat("ann1").starts(t).await;
    w.give(t, Some("bob")).await;
    w.give(t, Some("ann")).await;
    let w = w.restarted();
    let mut first = w.seat("ann1");
    first.reads(t).await;
    let why = first.sends(doing(t)).await.unwrap_err();
    assert!(why.contains("this session held it before"), "{why}");
    w.seat("ann2").starts(t).await;
}

#[tokio::test]
async fn a_message_counts_for_the_session_that_holds_the_task_only() {
    let w = World::new().await;
    let t = w.add("ann").await;
    let (mut old, mut new) = (w.seat("ann1"), w.seat("ann2"));
    old.starts(t).await;
    w.give(t, Some("bob")).await;
    w.give(t, Some("ann")).await;
    new.starts(t).await;
    let wait = json!({ "op": "task.wait", "task": t, "reason": "a build" });
    new.sends(wait.clone()).await.unwrap();
    old.says(t, "still on it").await;
    assert!(w.task(t).await.wait.is_some(), "an old session's message");
    new.says(t, "the build is done").await;
    assert!(w.task(t).await.wait.is_none(), "the holder's message");
    let said = new.says(t, "going on").await;
    assert_eq!(w.task(t).await.clock.unwrap().seq, said);
    old.says(t, "me too").await;
    assert_eq!(w.task(t).await.clock.unwrap().seq, said);
}

#[tokio::test]
async fn commands_queued_from_an_old_view_fail_until_the_session_reads_again() {
    let w = World::new().await;
    let t = w.add("ann").await;
    let mut ann = w.seat("ann1");
    ann.reads(t).await;
    ann.sends(review(t, HEAD)).await.unwrap();
    let mut rev = w.seat("rev1");
    rev.reads(t).await;
    let queued = w.reads();
    w.give(t, Some("bob")).await;
    let mut bob = w.seat("bob1");
    bob.reads(t).await;
    bob.sends(review(t, NEXT)).await.unwrap();
    let before = w.head().await;

    let why = rev
        .sends_issued(approve(t, 2, NEXT), queued.clone())
        .await
        .unwrap_err();
    assert!(why.contains("is with bob since"), "{why}");
    assert!(why.contains(&format!("kiwi task show T{t}")), "{why}");
    rev.is_woken().await;
    let why = rev.sends_issued(done(t), queued.clone()).await.unwrap_err();
    assert!(why.contains("is with bob since"), "{why}");
    rev.sends(done(t)).await.unwrap_err();
    assert_eq!(w.head().await, before, "nothing was sent");

    let w = w.restarted();
    let mut rev = w.seat("rev1");
    for reads in [queued.clone(), w.reads()] {
        let why = rev.sends_issued(done(t), reads).await.unwrap_err();
        assert!(
            why.contains(&format!("Kiwi restarted since this session read T{t}")),
            "{why}"
        );
    }
    rev.reads(t).await;
    rev.sends_issued(done(t), queued.clone()).await.unwrap_err();
    rev.sends_issued(approve(t, 2, NEXT), queued.clone())
        .await
        .unwrap_err();
    w.seat("rev2").sends(done(t)).await.unwrap_err();
    assert_eq!(w.head().await, before, "nothing was sent");
    w.seat("rev1").sends(done(t)).await.unwrap();
    assert_eq!(w.task(t).await.state, TaskState::Done);
}

#[tokio::test]
async fn a_plain_done_finishes_the_round_the_reviewer_read_and_no_other() {
    let w = World::new().await;
    let t = w.add("ann").await;
    let (mut ann, mut rev) = (w.seat("ann1"), w.seat("rev1"));
    ann.reads(t).await;
    ann.sends(review(t, HEAD)).await.unwrap();
    rev.reads(t).await;
    let queued = w.reads();
    ann.sends(review(t, NEXT)).await.unwrap();
    let why = rev.sends(done(t)).await.unwrap_err();
    assert!(why.contains(NEXT), "{why}");
    rev.reads(t).await;
    rev.sends_issued(done(t), queued.clone()).await.unwrap_err();
    rev.sends(done(t)).await.unwrap();
    assert_eq!(w.task(t).await.state, TaskState::Done);
}

#[tokio::test]
async fn the_board_shows_who_has_a_task_but_not_which_commit_is_in_review() {
    let w = World::new().await;
    let t = w.add("ann").await;
    let mut ann = w.seat("ann1");
    ann.reads(t).await;
    ann.sends(review(t, HEAD)).await.unwrap();
    let mut rev = w.seat("rev1");
    rev.sees_the_board(t).await;
    rev.sends(done(t)).await.unwrap_err();
    rev.sends(approve(t, 1, HEAD)).await.unwrap();
}

#[tokio::test]
async fn an_old_claim_does_not_take_a_task_that_came_free_again() {
    let w = World::new().await;
    let t = w.add("bob").await;
    w.give(t, None).await;
    let mut ann = w.seat("ann1");
    ann.reads(t).await;
    let queued = w.reads();
    w.give(t, Some("bob")).await;
    w.give(t, None).await;
    let claim = json!({ "op": "task.claim", "task": t });
    ann.sends_issued(claim.clone(), queued.clone())
        .await
        .unwrap_err();
    ann.reads(t).await;
    ann.sends(claim).await.unwrap();
    assert_eq!(w.task(t).await.owner.as_deref(), Some("ann"));
    ann.sends(review(t, HEAD)).await.unwrap();
}

#[tokio::test]
async fn a_hold_the_channel_took_before_a_crash_is_not_taken_twice() {
    let w = World::new().await;
    let t = w.add("ann").await;
    let taken = w.seat("ann1").asks_to_hold(t).await.unwrap();
    let w = w.restarted();
    w.seat("ann1").starts(t).await;
    let assigned = w.task(t).await.assigned.unwrap();
    assert_eq!(assigned.seq, taken, "one hold, not two");
    w.seat("ann2").starts(t).await;
    w.seat("ann1").sends(doing(t)).await.unwrap_err();
}

async fn two_first_holds(first: &World, second: &World, t: i64) {
    let taken = first.seat("ann1").asks_to_hold(t).await.unwrap();
    second.seat("ann2").asks_to_hold(t).await.unwrap_err();
    second.seat("ann2").reads(t).await;
    for _ in 0..3 {
        second.seat("ann2").sends(doing(t)).await.unwrap_err();
    }
    first.seat("ann1").starts(t).await;
    assert_eq!(first.task(t).await.assigned.unwrap().seq, taken);
}

#[tokio::test]
async fn of_two_first_holds_from_two_computers_the_first_one_stays() {
    let here = World::new().await;
    let there = here.elsewhere();
    two_first_holds(&here, &there, here.add("ann").await).await;
    two_first_holds(&there, &here, here.add("ann").await).await;
}

#[derive(Clone, Copy, PartialEq)]
enum Loses {
    Request,
    Answer,
}

async fn losing(relay: &str, loses: Loses) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    let far = relay.trim_start_matches("http://").to_string();
    tokio::spawn(async move {
        while let Ok((mut near, _)) = l.accept().await {
            let mut far = tokio::net::TcpStream::connect(&far).await.unwrap();
            let mut first = vec![0u8; 65_536];
            let n = near.read(&mut first).await.unwrap_or(0);
            let sends = first.starts_with(b"POST /v1/rooms/ROOM/messages");
            if n == 0 || (sends && loses == Loses::Request) {
                continue;
            }
            far.write_all(&first[..n]).await.unwrap();
            if !sends {
                let _ = tokio::io::copy_bidirectional(&mut near, &mut far).await;
                continue;
            }
            let (mut from, _) = near.split();
            let (mut answer, mut to) = far.split();
            let mut lost = Vec::new();
            tokio::select! {
                _ = tokio::io::copy(&mut from, &mut to) => {}
                _ = answer.read_to_end(&mut lost) => {}
            }
        }
    });
    url
}

async fn fails_to_take(w: &World, name: &str, t: i64, loses: Option<Loses>) -> String {
    let mut second = w.seat(name);
    second.reads(t).await;
    match loses {
        Some(loses) => {
            second.session.access.relay = losing(&w.url, loses).await;
            second.sends(doing(t)).await.unwrap_err();
        }
        None => {
            let mut record = second.session.hold_record(&w.store, t).unwrap();
            let on = w.task(t).await.assigned.unwrap().seq;
            record.ask(&session(name), None, Some(on));
            second.session.keep_hold(&w.store, t, &record).unwrap();
        }
    }
    let record = second.session.hold_record(&w.store, t).unwrap();
    assert_eq!(record.holder.unwrap().session.as_deref(), Some("ann1"));
    record.asked.last().unwrap().hold.clone()
}

#[tokio::test]
async fn a_replacement_the_channel_never_got_leaves_the_task_with_its_holder() {
    for loses in [Some(Loses::Request), None] {
        for restart in [false, true] {
            let w = World::new().await;
            let t = w.add("ann").await;
            w.seat("ann1").starts(t).await;
            let number = w.task(t).await.assigned.unwrap().seq;
            let hold = fails_to_take(&w, "ann2", t, loses).await;
            let w = if restart { w.restarted() } else { w };
            w.seat("ann1").starts(t).await;
            assert_eq!(w.task(t).await.assigned.unwrap().seq, number);
            w.seat("ann2").starts(t).await;
            let now = w.task(t).await.assigned.unwrap();
            assert_eq!(now.hold, Some(hold), "the same attempt again");
            let mut first = w.seat("ann1");
            first.reads(t).await;
            let why = first.sends(doing(t)).await.unwrap_err();
            assert!(why.contains("this session held it before"), "{why}");
        }
    }
}

#[tokio::test]
async fn a_replacement_whose_answer_is_lost_counts_once_the_channel_shows_it() {
    for restart in [false, true] {
        let w = World::new().await;
        let t = w.add("ann").await;
        w.seat("ann1").starts(t).await;
        let hold = fails_to_take(&w, "ann2", t, Some(Loses::Answer)).await;
        let taken = w.task(t).await.assigned.unwrap();
        assert_eq!(taken.hold, Some(hold));
        let w = if restart { w.restarted() } else { w };
        let mut first = w.seat("ann1");
        first.reads(t).await;
        let why = first.sends(doing(t)).await.unwrap_err();
        assert!(why.contains("this session held it before"), "{why}");
        w.seat("ann2").starts(t).await;
        assert_eq!(w.task(t).await.assigned.unwrap().seq, taken.seq);
    }
}

async fn takes_with_a_late_answer(w: &World, t: i64, won: (&str, &str), lost: (&str, &str)) {
    let on = w.task(t).await.assigned.unwrap().seq;
    for (name, hold) in [won, lost] {
        let ev = json!({ "op": "task.hold", "task": t, "on": on, "hold": hold });
        Box::pin(posts(w, name, ev)).await;
    }
    let taken = w.task(t).await.assigned.unwrap();
    assert_eq!(taken.hold.as_deref(), Some(won.1));
    let said = Box::pin(w.seat(won.0).says(t, "going")).await;
    assert_eq!(w.task(t).await.clock.unwrap().seq, said);
    Box::pin(w.seat(won.0).starts(t)).await;
    assert_eq!(w.task(t).await.assigned.unwrap().seq, taken.seq);
    let mut first = w.seat("ann1");
    first.reads(t).await;
    let why = first.sends(doing(t)).await.unwrap_err();
    assert!(why.contains("this session held it before"), "{why}");
}

#[tokio::test]
async fn of_two_open_attempts_the_one_the_channel_shows_later_counts_and_nobody_stays_locked_out() {
    for second_wins in [true, false] {
        for restart in [false, true] {
            let w = Box::pin(World::new()).await;
            let t = w.add("ann").await;
            Box::pin(w.seat("ann1").starts(t)).await;
            let asks =
                |name: &'static str| Box::pin(fails_to_take(&w, name, t, Some(Loses::Request)));
            let (second, third) = (asks("ann2").await, asks("ann3").await);
            let w = if restart { w.restarted() } else { w };
            let (second, third) = (("ann2", second.as_str()), ("ann3", third.as_str()));
            let (won, lost) = match second_wins {
                true => (second, third),
                false => (third, second),
            };
            Box::pin(takes_with_a_late_answer(&w, t, won, lost)).await;
            let mut other = w.seat(lost.0);
            other.reads(t).await;
            other.sends(doing(t)).await.unwrap();
        }
    }
}

#[tokio::test]
async fn a_second_send_of_the_same_attempt_that_is_refused_does_not_undo_the_first() {
    for restart in [false, true] {
        let w = Box::pin(World::new()).await;
        let t = w.add("ann").await;
        Box::pin(w.seat("ann1").starts(t)).await;
        let on = w.task(t).await.assigned.unwrap().seq;
        let hold = Box::pin(fails_to_take(&w, "ann2", t, Some(Loses::Request))).await;
        let mut second = w.seat("ann2");
        let before = second.session.hold_record(&w.store, t).unwrap();
        let ev = json!({ "op": "task.hold", "task": t, "on": on, "hold": hold });
        Box::pin(posts(&w, "ann2", ev)).await;
        let first = w.head().await;
        second.session.look_again();
        let again = second
            .session
            .take_hold(&w.store, t, before, &hold, on, None);
        let number = Box::pin(again).await.map_err(|e| e.text()).unwrap();
        assert_eq!(number, first, "the first send holds");
        assert_eq!(w.head().await, first + 1, "the second one was sent too");
        let w = if restart { w.restarted() } else { w };
        let said = Box::pin(w.seat("ann2").says(t, "going")).await;
        assert_eq!(w.task(t).await.clock.unwrap().seq, said);
        Box::pin(w.seat("ann2").starts(t)).await;
        Box::pin(w.seat("ann2").sends(review(t, HEAD)))
            .await
            .unwrap();
        assert_eq!(w.task(t).await.assigned.unwrap().seq, first);
        let mut old = w.seat("ann1");
        old.reads(t).await;
        old.sends(doing(t)).await.unwrap_err();
    }
}

async fn claims_ready(w: &World, name: &str, t: i64) -> Value {
    let mut seat = w.seat(name);
    seat.reads(t).await;
    let caller = seat.caller(w.reads());
    let claim = json!({ "op": "task.claim", "task": t });
    called_by(caller, seat.session.numbered(&w.store, claim))
        .await
        .map_err(|e| e.text())
        .unwrap()
}

async fn posts(w: &World, name: &str, ev: Value) {
    let mut seat = w.seat(name);
    let payload = event_payload("ann", ev, "", &[], None, now_ms());
    let post = Post::default();
    seat.session.send(&w.store, payload, &post).await.unwrap();
}

#[tokio::test]
async fn of_two_claims_from_two_computers_the_lost_one_stays_out_also_after_a_restart() {
    for here_first in [true, false] {
        for restart in [false, true] {
            let here = World::new().await;
            let there = here.elsewhere();
            let t = here.add("bob").await;
            here.give(t, None).await;
            let ours = claims_ready(&here, "ann1", t).await;
            let theirs = claims_ready(&there, "ann2", t).await;
            let ((won, name, ev), (lost, other, late)) = match here_first {
                true => ((here, "ann1", ours), (there, "ann2", theirs)),
                false => ((there, "ann2", theirs), (here, "ann1", ours)),
            };
            posts(&won, name, ev).await;
            posts(&lost, other, late).await;
            let lost = if restart { lost.restarted() } else { lost };
            for _ in 0..2 {
                let mut seat = lost.seat(other);
                seat.reads(t).await;
                let why = seat.sends(doing(t)).await.unwrap_err();
                assert!(why.contains(&format!("kiwi task drop T{t}")), "{why}");
            }
            won.seat(name).starts(t).await;
        }
    }
}

#[tokio::test]
async fn a_claim_that_was_never_sent_does_not_stand_in_the_way_of_the_task_when_it_is_given() {
    let w = World::new().await;
    let t = w.add("bob").await;
    w.give(t, None).await;
    claims_ready(&w, "ann1", t).await;
    w.give(t, Some("ann")).await;
    w.seat("ann1").starts(t).await;
}

#[tokio::test]
async fn a_session_knows_the_moves_it_made_and_its_older_commands_do_not() {
    let w = World::new().await;
    let mut jon = w.seat("jon").session;
    jon.standby_lead(&w.store, "rev", true).await.unwrap();
    jon.look_again();
    jon.hand_lead(&w.store, "rev", None).await.unwrap();
    let t = w.add("ann").await;
    let mut rev = w.seat("rev1");
    rev.reads(t).await;
    let queued = w.reads();
    let to_bob = json!({ "op": "task.update", "task": t, "owner": "bob" });
    let title = json!({ "op": "task.update", "task": t, "title": "Better work" });
    rev.sends(to_bob).await.unwrap();
    rev.sends_issued(title.clone(), queued.clone())
        .await
        .unwrap_err();
    rev.sends(title).await.unwrap();
}

async fn left_on_a_detached_commit(w: &World, finish: bool) {
    std::fs::create_dir(w.folder()).unwrap();
    w.git(&["init", "-q"]);
    w.commits("start");
    let t = w.add("ann").await;
    let mut ann = w.seat("ann1");
    ann.starts(t).await;
    let number = w.task(t).await.assigned.unwrap().seq;
    w.git(&["checkout", "-q", "--detach"]);
    let left = w.commits("work nobody pushed");
    w.give(t, Some("bob")).await;
    let mut bob = w.seat("bob1");
    bob.reads(t).await;
    bob.sends(review(t, HEAD)).await.unwrap();
    let facts = crate::hooks::snapshot::facts_at(&w.folder().to_string_lossy())
        .await
        .unwrap();
    bob.sends(crate::hooks::snapshot::event_of(t, &facts))
        .await
        .unwrap();
    if finish {
        w.finish(t).await;
    }
    let file = w.folder().join("file");
    std::fs::write(&file, "edits of the next session").unwrap();
    let before = w.task(t).await;
    let head = w.head().await;

    ann.session.look_again();
    ann.session.save_left_work(&w.store).await;

    let after = w.task(t).await;
    assert_eq!(after.snapshot, before.snapshot, "bob's snapshot");
    assert_eq!(after.owner.as_deref(), Some("bob"));
    let past = after.past.unwrap();
    assert_eq!(past[0].late.is_some(), !finish);
    assert_eq!(w.head().await > head, !finish);
    assert_eq!(
        std::fs::read_to_string(&file).unwrap(),
        "edits of the next session"
    );
    std::fs::write(&file, "work nobody pushed").unwrap();
    w.git(&["checkout", "-q", "main"]);
    w.git(&["reflog", "expire", "--expire=now", "--all"]);
    w.git(&["gc", "-q", "--prune=now"]);
    let name = format!("refs/kiwi/left/ch-ROOM/T{t}-{number}");
    assert_eq!(w.git(&["rev-parse", &name]), left);
    assert_eq!(
        w.git(&["show", &format!("{name}:file")]),
        "work nobody pushed"
    );
}

#[tokio::test]
async fn work_left_on_a_detached_commit_stays_recoverable() {
    left_on_a_detached_commit(&World::new().await, false).await;
}

#[tokio::test]
async fn work_left_behind_stays_recoverable_when_the_task_is_finished_by_then() {
    left_on_a_detached_commit(&World::new().await, true).await;
}

#[tokio::test]
async fn a_session_goes_on_with_its_finished_task_when_it_is_opened_again() {
    let w = World::new().await;
    let t = w.add("ann").await;
    let mut ann = w.seat("ann1");
    ann.reads(t).await;
    ann.sends(review(t, HEAD)).await.unwrap();
    w.finish(t).await;
    ann.session.look_again();
    ann.session.save_left_work(&w.store).await;
    w.seat("jon").sends(doing(t)).await.unwrap();
    ann.sends(review(t, NEXT)).await.unwrap();
}

#[tokio::test]
async fn a_command_that_does_not_say_what_was_read_is_refused_until_it_does() {
    let w = World::new().await;
    let t = w.add("ann").await;
    let (mut ann, mut rev) = (w.seat("ann1"), w.seat("rev1"));
    ann.reads(t).await;
    let why = ann.sends_issued(review(t, HEAD), None).await.unwrap_err();
    assert!(why.contains("update the `kiwi` command"), "{why}");
    ann.sends(review(t, HEAD)).await.unwrap();
    rev.reads(t).await;
    let before = w.head().await;
    let now = w.reads().unwrap();
    let (generation, count) = now.split_once(' ').unwrap();
    let ahead = format!("{generation} {}", count.parse::<i64>().unwrap() + 1);
    for (reads, says) in [
        (None, "update the `kiwi` command"),
        (Some(ahead), "Kiwi restarted"),
        (Some("torn".into()), "may read that file"),
        (
            Some(kiwi_ipc::UNREADABLE_READS.into()),
            "may read that file",
        ),
        (Some(kiwi_ipc::NO_READS.into()), "hasn't read it since"),
    ] {
        let why = rev.sends_issued(done(t), reads).await.unwrap_err();
        assert!(why.contains(says), "{why}");
    }
    assert_eq!(w.head().await, before, "nothing was sent");
    let note = json!({ "op": "task.update", "task": t, "note": "reading it" });
    rev.sends_issued(note, None).await.unwrap();
    rev.sends(done(t)).await.unwrap();
}

#[tokio::test]
async fn a_first_command_from_an_earlier_assignment_does_not_take_the_task() {
    let w = World::new().await;
    let t = w.add("ann").await;
    let (mut first, mut second) = (w.seat("ann1"), w.seat("ann2"));
    first.reads(t).await;
    let queued = w.reads();
    w.give(t, Some("bob")).await;
    w.give(t, Some("ann")).await;
    second.starts(t).await;
    let before = w.head().await;
    first
        .sends_issued(review(t, HEAD), queued.clone())
        .await
        .unwrap_err();
    let w = w.restarted();
    let mut first = w.seat("ann1");
    first
        .sends_issued(review(t, HEAD), queued.clone())
        .await
        .unwrap_err();
    assert_eq!(w.head().await, before, "nothing was sent");
    let mut second = w.seat("ann2");
    let why = second.sends(review(t, NEXT)).await.unwrap_err();
    assert!(why.contains("Kiwi restarted"), "{why}");
    second.reads(t).await;
    second.sends(review(t, NEXT)).await.unwrap();
}

#[tokio::test]
async fn a_first_command_from_before_another_session_started_does_not_take_the_task() {
    let w = World::new().await;
    let t = w.add("ann").await;
    let (mut first, mut second) = (w.seat("ann1"), w.seat("ann2"));
    first.reads(t).await;
    let queued = w.reads();
    second.starts(t).await;
    let why = first
        .sends_issued(doing(t), queued.clone())
        .await
        .unwrap_err();
    assert!(why.contains(&format!("kiwi task show T{t}")), "{why}");
    first.reads(t).await;
    first
        .sends_issued(doing(t), queued.clone())
        .await
        .unwrap_err();
    first.sends(doing(t)).await.unwrap();
}

#[tokio::test]
async fn progress_right_after_a_claim_counts_also_after_a_restart() {
    for restart in [false, true] {
        let w = World::new().await;
        let t = w.add("bob").await;
        w.give(t, None).await;
        let mut ann = w.seat("ann1");
        ann.reads(t).await;
        ann.sends(json!({ "op": "task.claim", "task": t }))
            .await
            .unwrap();
        let w = if restart { w.restarted() } else { w };
        let said = w.seat("ann1").says(t, "going").await;
        assert_eq!(w.task(t).await.clock.unwrap().seq, said);
        w.seat("ann2").says(t, "not mine").await;
        assert_eq!(w.task(t).await.clock.unwrap().seq, said);
    }
}

#[tokio::test]
async fn a_lost_read_count_asks_for_one_read_and_goes_on() {
    let w = World::new().await;
    let t = w.add("ann").await;
    let (mut ann, mut rev) = (w.seat("ann1"), w.seat("rev1"));
    ann.reads(t).await;
    ann.sends(review(t, HEAD)).await.unwrap();
    rev.reads(t).await;
    std::fs::remove_file(kiwi_ipc::reads_path(w.dir.path())).unwrap();
    rev.sends(done(t)).await.unwrap_err();
    rev.reads(t).await;
    rev.sends(done(t)).await.unwrap();
}

#[tokio::test]
async fn later_commits_of_a_replaced_session_stay_recoverable_too() {
    let w = World::new().await;
    std::fs::create_dir(w.folder()).unwrap();
    w.git(&["init", "-q"]);
    let start = w.commits("start");
    let t = w.add("ann").await;
    let mut ann = w.seat("ann1");
    ann.starts(t).await;
    let number = w.task(t).await.assigned.unwrap().seq;
    w.git(&["checkout", "-q", "--detach"]);
    let first = w.commits("first");
    w.give(t, Some("bob")).await;
    let save = async |ann: &mut Seat<'_>| {
        ann.session.look_again();
        ann.session.save_left_work(&w.store).await;
    };
    save(&mut ann).await;
    let head = w.head().await;
    let second = w.commits("second");
    save(&mut ann).await;
    w.git(&["checkout", "-q", "--detach", &start]);
    let aside = w.commits("aside");
    save(&mut ann).await;
    w.git(&["checkout", "-q", "main"]);
    save(&mut ann).await;
    let name = format!("refs/kiwi/left/ch-ROOM/T{t}-{number}");
    assert_eq!(w.git(&["rev-parse", &name]), second);
    assert_eq!(w.git(&["rev-parse", &format!("{name}~1")]), first);
    let other = format!("{name}-{}", &aside[..9]);
    assert_eq!(w.git(&["rev-parse", &other]), aside);
    assert_eq!(
        w.git(&["for-each-ref", "refs/kiwi/left"]).lines().count(),
        2
    );
    assert_eq!(w.head().await, head, "the channel hears of it once");
}

async fn commits_after_the_task_is_over(deleted: bool) {
    let w = World::new().await;
    std::fs::create_dir(w.folder()).unwrap();
    w.git(&["init", "-q"]);
    w.commits("start");
    let t = w.add("ann").await;
    w.seat("ann1").starts(t).await;
    let number = w.task(t).await.assigned.unwrap().seq;
    w.git(&["checkout", "-q", "--detach"]);
    w.commits("first");
    w.give(t, Some("bob")).await;
    let end = if deleted {
        json!({ "op": "task.delete", "task": t })
    } else {
        done(t)
    };
    w.seat("jon").sends(end).await.unwrap();
    let before = w.head().await;
    let name = format!("refs/kiwi/left/ch-ROOM/T{t}-{number}");
    let looks = async || {
        let mut ann = w.seat("ann2");
        ann.session.look_again();
        ann.session.save_left_work(&w.store).await;
        ann.session.hold_record(&w.store, t).unwrap().left.len()
    };
    assert_eq!(looks().await, 1);
    let second = w.commits("second");
    assert_eq!(looks().await, 1);
    w.git(&["checkout", "-q", "main"]);
    assert_eq!(looks().await, 1);
    w.git(&["reflog", "expire", "--expire=now", "--all"]);
    w.git(&["gc", "-q", "--prune=now"]);
    assert_eq!(w.git(&["rev-parse", &name]), second);

    w.git(&["checkout", "-q", "--detach", &second]);
    let last = w.commits("last");
    let binds = json!([{ "alias": "ch", "as": "ann", "session": "ann2" }]);
    let config = json!({ "channels": {}, "bindings": { "/w": binds } });
    std::fs::write(w.dir.path().join("config.json"), config.to_string()).unwrap();
    assert_eq!(looks().await, 0, "the session ended: one last look");
    assert_eq!(w.git(&["rev-parse", &name]), last);
    w.commits("by somebody else");
    looks().await;
    assert_eq!(w.git(&["rev-parse", &name]), last);
    assert_eq!(w.head().await, before, "nothing more is sent");
}

#[tokio::test]
async fn commits_after_a_finished_task_stay_recoverable_until_their_session_ends() {
    commits_after_the_task_is_over(false).await;
}

#[tokio::test]
async fn commits_after_a_deleted_task_stay_recoverable_until_their_session_ends() {
    commits_after_the_task_is_over(true).await;
}

#[test]
fn a_session_has_ended_only_when_its_seat_and_its_process_are_known_to_be_gone() {
    let mut procs = procs::fake::FakeProcs::default()
        .with(41, 1, "agent")
        .with(42, 1, "agent");
    procs.table.get_mut(&42).unwrap().3 = None;
    let may_run = |more: &Value| {
        let mut bind = json!({ "alias": "ch", "as": "ann", "session": "ann1" });
        let more = more.as_object().unwrap().clone();
        bind.as_object_mut().unwrap().extend(more);
        let cfg = json!({ "bindings": { "/w": bind } });
        seats::may_run(cfg.as_object().unwrap(), "ch", "ann", "ann1", &procs)
    };
    let live = json!({ "pid": 41, "started": "s41" });
    let reused = json!({ "pid": 41, "started": "s40" });
    let dead = json!({ "pid": 43, "started": "s43" });
    let start_unread = json!({ "pid": 42, "started": "s42" });
    let start_unwritten = json!({ "pid": 41 });
    assert!(may_run(&json!({})));
    assert!(!may_run(&json!({ "session": "ann2" })));
    let hold = |holder: &Value| json!({ "hold": { "key": "k", "holder": holder } });
    for (process, runs) in [
        (&live, true),
        (&start_unread, true),
        (&start_unwritten, true),
        (&reused, false),
        (&dead, false),
    ] {
        assert_eq!(may_run(process), runs, "{process}");
        assert_eq!(may_run(&hold(process)), runs, "holder {process}");
        let mut between_turns = hold(process);
        between_turns["pid"] = dead["pid"].clone();
        between_turns["started"] = dead["started"].clone();
        assert_eq!(may_run(&between_turns), runs, "holder {process}");
    }
    assert!(may_run(&json!({ "hold": { "key": "k" } })));
}

#[tokio::test]
async fn a_hold_from_outside_git_learns_its_folder_later() {
    let w = World::new().await;
    let t = w.add("ann").await;
    let mut ann = w.seat("ann1");
    ann.starts(t).await;
    let number = w.task(t).await.assigned.unwrap().seq;
    std::fs::create_dir(w.folder()).unwrap();
    w.git(&["init", "-q"]);
    w.commits("start");
    ann.sends(review(t, HEAD)).await.unwrap();
    w.git(&["checkout", "-q", "--detach"]);
    let left = w.commits("left");
    w.give(t, Some("bob")).await;
    ann.session.look_again();
    ann.session.save_left_work(&w.store).await;
    let name = format!("refs/kiwi/left/ch-ROOM/T{t}-{number}");
    assert_eq!(w.git(&["rev-parse", &name]), left);
}

#[tokio::test]
async fn a_folder_another_computer_named_is_never_opened_here() {
    let w = World::new().await;
    let t = w.add("ann").await;
    let mut ann = w.seat("ann1");
    ann.starts(t).await;
    let number = w.task(t).await.assigned.unwrap().seq;
    std::fs::create_dir(w.folder()).unwrap();
    w.git(&["init", "-q"]);
    w.commits("start");
    w.git(&["checkout", "-q", "--detach"]);
    w.commits("not this task's");
    let facts = crate::hooks::snapshot::facts_at(&w.folder().to_string_lossy())
        .await
        .unwrap();
    let mut told = crate::hooks::snapshot::event_of(t, &facts);
    told["on"] = json!(number);
    w.elsewhere().seat("ann2").sends(told).await.unwrap();
    assert_eq!(w.task(t).await.snapshot.unwrap().path, facts.path);
    w.give(t, Some("bob")).await;
    ann.session.look_again();
    ann.session.save_left_work(&w.store).await;
    assert_eq!(w.git(&["for-each-ref", "refs/kiwi"]), "");
}

#[tokio::test]
async fn a_task_held_on_another_computer_moves_here_with_the_two_steps_the_refusal_names() {
    let here = World::new().await;
    let there = here.elsewhere();
    let t = here.add("ann").await;
    here.seat("ann1").starts(t).await;
    let mut second = there.seat("ann2");
    second.reads(t).await;
    let why = second.sends(doing(t)).await.unwrap_err();
    assert!(why.contains(&format!("kiwi task drop T{t}")), "{why}");
    here.give(t, None).await;
    here.give(t, Some("ann")).await;
    second.starts(t).await;
}

#[tokio::test]
async fn off_means_no_extra_request_row_or_file() {
    let w = World::with(false).await;
    let t = w.add("ann").await;
    let mut ann = w.seat("ann1");
    ann.reads(t).await;
    let rows = |w: &World| {
        w.store
            .with(|db| db.query_row("SELECT count(*) FROM docs", [], |r| r.get::<_, i64>(0)))
            .unwrap()
    };
    let before = rows(&w);
    let give = json!({ "op": "task.update", "task": t, "owner": "ann", "state": "doing" });
    ann.session.look_again();
    w.asked.lock().unwrap().clear();
    let (caller, post) = (ann.caller(None), Post::default());
    let sent = ann.session.event(&w.store, give, "event", &[], None, &post);
    called_by(caller, sent).await.unwrap();
    let asked = w.asked.lock().unwrap().clone();
    assert_eq!(asked.len(), 1, "{asked:?}");
    assert!(asked[0].starts_with("POST "), "{asked:?}");
    ann.session.save_left_work(&w.store).await;
    assert_eq!(w.asked.lock().unwrap().len(), 1);
    assert_eq!(rows(&w), before);
    assert_eq!(w.reads().as_deref(), Some(kiwi_ipc::NO_READS));
}

#[tokio::test]
async fn an_old_command_stays_refused_after_its_session_reads_again_and_starts() {
    let w = World::new().await;
    let t = w.add("ann").await;
    let mut ann = w.seat("ann1");
    ann.reads(t).await;
    let queued = w.reads();
    w.give(t, Some("bob")).await;
    w.give(t, Some("ann")).await;
    let old = [review(t, HEAD), doing(t)];
    for ev in old.clone() {
        ann.sends_issued(ev, queued.clone()).await.unwrap_err();
    }
    ann.starts(t).await;
    for ev in old {
        ann.sends_issued(ev, queued.clone()).await.unwrap_err();
    }
    assert!(w.task(t).await.rounds.is_empty());
    ann.sends(review(t, NEXT)).await.unwrap();
}

#[tokio::test]
async fn after_a_restart_the_holder_reads_again_and_its_older_commands_stay_out() {
    let w = World::new().await;
    let t = w.add("ann").await;
    let mut ann = w.seat("ann1");
    ann.starts(t).await;
    ann.sends(json!({ "op": "task.update", "task": t, "title": "Same" }))
        .await
        .unwrap();
    let queued = w.reads();
    let number = w.task(t).await.assigned.unwrap().seq;
    let w = w.restarted();
    let mut ann = w.seat("ann1");
    let old = review(t, HEAD);
    ann.sends_issued(old.clone(), queued.clone())
        .await
        .unwrap_err();
    let snapshot = json!({ "op": "task.snapshot", "task": t, "path": "/w", "branch": null, "head": HEAD, "subject": "x", "dirty": [] });
    ann.sends(snapshot).await.unwrap();
    ann.sends(json!({ "op": "task.update", "task": t, "note": "here" }))
        .await
        .unwrap();
    ann.reads(t).await;
    ann.sends_issued(old, queued).await.unwrap_err();
    ann.sends(review(t, NEXT)).await.unwrap();
    assert_eq!(w.task(t).await.assigned.unwrap().seq, number, "still held");
}

fn one_of_each(t: i64) -> Vec<Value> {
    let each: Vec<Value> = NUMBERED_OPS
        .iter()
        .map(|op| match *op {
            "task.update" => done(t),
            "task.claim" | "task.wait.end" | "task.first" | "task.delete" => {
                json!({ "op": op, "task": t })
            }
            "task.wait" => json!({ "op": op, "task": t, "reason": "a build" }),
            "task.landed" => json!({ "op": op, "task": t, "step": "pr" }),
            "task.steps" => json!({ "op": op, "task": t, "edit": { "kind": "run", "step": "pr" } }),
            "task.snapshot" => {
                json!({ "op": op, "task": t, "path": "/w", "branch": null, "head": HEAD, "subject": "x", "dirty": [] })
            }
            new => panic!("{new} needs a case here"),
        })
        .chain([json!({ "op": "task.update", "task": t, "link": t })])
        .collect();
    each
}

async fn each_write_counts(w: &World, t: i64, reads: &Option<String>, counts: bool) {
    for name in ["ann1", "rev1"] {
        for ev in one_of_each(t) {
            let mut seat = w.seat(name);
            let caller = seat.caller(reads.clone());
            let numbered = seat.session.numbered(&w.store, ev.clone());
            let sent = called_by(caller, numbered).await;
            let by_itself = ev["op"] == "task.snapshot";
            assert_eq!(
                sent.is_ok(),
                counts || by_itself,
                "{name} {ev} {reads:?} {:?}",
                sent.map_err(|e| e.text())
            );
        }
    }
}

#[tokio::test]
async fn every_numbered_write_needs_what_its_session_read_of_the_task_as_it_is() {
    let w = World::new().await;
    let t = w.add("ann").await;
    for name in ["ann1", "rev1"] {
        w.seat(name).reads(t).await;
    }
    let stale = w.reads();
    w.give(t, Some("bob")).await;
    w.give(t, Some("ann")).await;
    w.seat("ann1").starts(t).await;
    w.seat("ann1").sends(review(t, HEAD)).await.unwrap();
    w.seat("rev1").reads(t).await;
    let fresh = w.reads();
    each_write_counts(&w, t, &stale, false).await;
    each_write_counts(&w, t, &fresh, true).await;
    let w = w.restarted();
    each_write_counts(&w, t, &fresh, false).await;
    for name in ["ann1", "rev1"] {
        w.seat(name).reads(t).await;
    }
    each_write_counts(&w, t, &fresh, false).await;
    each_write_counts(&w, t, &w.reads(), true).await;
}

#[tokio::test]
async fn a_task_the_loop_took_goes_to_the_session_that_reads_it_not_to_one_that_ends() {
    let w = World::new().await;
    let t = w.add("bob").await;
    w.give(t, None).await;
    let mut ann = w.seat("ann1");
    let claim = json!({ "op": "task.claim", "task": t });
    let post = Post::default();
    let sent = ann
        .session
        .event(&w.store, claim, "event", &[], None, &post);
    called_by(Caller::Loop, sent).await.unwrap();
    let snapshot = json!({ "op": "task.snapshot", "task": t, "path": "/w", "branch": null, "head": HEAD, "subject": "x", "dirty": [] });
    ann.sends(snapshot).await.unwrap_err();
    let mut next = w.seat("ann2");
    next.starts(t).await;
    next.sends(review(t, HEAD)).await.unwrap();
}

#[tokio::test]
async fn a_persons_late_decision_changes_nothing_and_a_fresh_look_makes_it_count() {
    let w = World::new().await;
    let t = w.add("ann").await;
    let mut ann = w.seat("ann1");
    ann.reads(t).await;
    ann.sends(review(t, HEAD)).await.unwrap();
    let mut jon = w.seat("jon");
    jon.reads(t).await;
    let late = w.reads();
    w.give(t, Some("bob")).await;
    let mut bob = w.seat("bob1");
    bob.reads(t).await;
    bob.sends(review(t, NEXT)).await.unwrap();
    let cancel = json!({ "op": "task.update", "task": t, "state": "cancelled" });
    let close = json!({ "op": "task.update", "task": t, "state": "done", "close": "enough" });
    let delete = json!({ "op": "task.delete", "task": t });
    let before = w.head().await;
    for ev in [done(t), cancel, close, delete] {
        let why = jon.sends(ev).await.unwrap_err();
        assert!(why.contains(NEXT), "{why}");
        assert!(why.contains("You haven't read it since"), "{why}");
    }
    jon.reads(t).await;
    jon.sends_issued(done(t), late).await.unwrap_err();
    assert_eq!(
        jon.question, None,
        "an old look is refused, not asked about"
    );
    assert_eq!(w.head().await, before, "nothing was sent");
    jon.sends(done(t)).await.unwrap();
    let task = w.task(t).await;
    assert_eq!(task.state, TaskState::Done);
    assert_eq!(task.approved_by.as_deref(), Some("jon"));
}

#[tokio::test]
async fn a_person_decides_on_the_round_they_read_and_against_the_reviewer() {
    let w = World::new().await;
    let t = w.add("ann").await;
    let (mut ann, mut rev, mut jon) = (w.seat("ann1"), w.seat("rev1"), w.seat("jon"));
    ann.reads(t).await;
    ann.sends(review(t, HEAD)).await.unwrap();
    jon.reads(t).await;
    ann.sends(review(t, NEXT)).await.unwrap();
    let why = jon.sends(done(t)).await.unwrap_err();
    assert!(why.contains(NEXT), "{why}");
    jon.reads(t).await;
    rev.reads(t).await;
    let reject = json!({ "op": "task.update", "task": t, "state": "doing", "verdict": "rejected", "round": 2, "at": NEXT, "note": "tests" });
    rev.sends(reject).await.unwrap();
    let why = jon.sends(done(t)).await.unwrap_err();
    assert!(why.contains("no review round open"), "{why}");
    jon.reads(t).await;
    jon.sends(done(t)).await.unwrap();
    assert_eq!(w.task(t).await.state, TaskState::Done);
}

#[tokio::test]
async fn a_person_changes_the_rest_of_a_task_without_reading_it() {
    let w = World::new().await;
    let t = w.add("ann").await;
    let mut jon = w.seat("jon");
    for ev in [
        json!({ "op": "task.update", "task": t, "title": "Better" }),
        json!({ "op": "task.update", "task": t, "note": "nice" }),
        json!({ "op": "task.update", "task": t, "state": "todo" }),
    ] {
        jon.sends(ev).await.unwrap();
    }
}

async fn in_review_twice(w: &World) -> i64 {
    let t = w.add("ann").await;
    let (mut ann, mut a, mut b) = (w.seat("ann1"), w.seat("jon1"), w.seat("jon2"));
    ann.reads(t).await;
    ann.sends(review(t, HEAD)).await.unwrap();
    a.reads(t).await;
    ann.sends(review(t, NEXT)).await.unwrap();
    b.reads(t).await;
    t
}

fn verdict(round: Option<i64>) -> crate::session::tasks::TaskChange {
    crate::session::tasks::TaskChange {
        state: Some("done".into()),
        verdict: Some(kiwi_core::wire::Verdict::Approved),
        round,
        ..Default::default()
    }
}

#[tokio::test]
async fn a_person_decides_on_what_this_terminal_showed_not_on_what_another_one_did() {
    let w = World::new().await;
    let t = in_review_twice(&w).await;
    let before = w.head().await;
    let (mut a, mut b) = (w.seat("jon1"), w.seat("jon2"));
    for round in [None, Some(2)] {
        let caller = a.caller(w.reads());
        a.session.look_again();
        let done = a.session.task_update(&w.store, t, verdict(round), None);
        let why = called_by(caller.clone(), done).await.unwrap_err().text();
        assert!(why.contains(&format!("round 2 open at {NEXT}")), "{why}");
        assert!(why.contains("You haven't read it since"), "{why}");
        assert_eq!(caller.question(), None);
    }
    let why = b.sends(approve(t, 1, HEAD)).await.unwrap_err();
    assert!(why.contains("round 2 open"), "a named round stays: {why}");
    assert_eq!(w.head().await, before, "nothing was sent");
    let caller = b.caller(w.reads());
    b.session.look_again();
    let done = b.session.task_update(&w.store, t, verdict(None), None);
    called_by(caller, done).await.unwrap();
    assert_eq!(w.task(t).await.state, TaskState::Done);
}

#[tokio::test]
async fn a_terminal_that_showed_nothing_asks_about_the_exact_target_and_sends_that_one() {
    let w = World::new().await;
    let t = in_review_twice(&w).await;
    let mut c = w.seat("jon3");
    let why = c.sends(approve(t, 2, NEXT)).await.unwrap_err();
    let q = c.question.clone().unwrap();
    assert_eq!(q.seen, format!("{t}:2@{NEXT}"));
    let short = &NEXT[..9];
    assert_eq!(
        q.text,
        format!("Approve round 2 of T{t} at {short}, owner ann (“Work”)?")
    );
    assert!(why.contains(&format!("--seen {}", q.seen)), "{why}");
    let cancel = json!({ "op": "task.update", "task": t, "state": "cancelled" });
    c.sends(cancel).await.unwrap_err();
    let asked = c.question.clone().unwrap().text;
    assert!(asked.starts_with(&format!(
        "Cancel T{t}, owner ann, with round 2 open at {short}"
    )));

    let mut ann = w.seat("ann1");
    ann.reads(t).await;
    ann.sends(review(t, HEAD)).await.unwrap();
    let before = w.head().await;
    c.states = Some(q.seen);
    let why = c.sends(done(t)).await.unwrap_err();
    assert!(why.contains(&format!("round 3 open at {HEAD}")), "{why}");
    assert_eq!(c.question, None, "a yes counts for what it was asked about");
    c.states = Some("2".into());
    c.sends(done(t)).await.unwrap_err();
    c.states = Some("round 3".into());
    let why = c.sends(done(t)).await.unwrap_err();
    assert!(why.contains("isn't what `--seen` takes"), "{why}");
    assert_eq!(w.head().await, before, "nothing was sent");
    c.states = Some(format!("{t}:3@{HEAD}"));
    c.sends(json!({ "op": "task.delete", "task": t }))
        .await
        .unwrap();
}

#[tokio::test]
async fn a_person_whose_reads_were_lost_is_asked_and_an_agent_can_not_state_what_it_saw() {
    let w = World::new().await;
    let t = in_review_twice(&w).await;
    let w = w.restarted();
    let mut b = w.seat("jon2");
    b.sends(done(t)).await.unwrap_err();
    assert!(b.question.is_some());
    let old = b.sends_issued(done(t), None).await.unwrap_err();
    assert!(old.contains("update the `kiwi` command"), "{old}");
    assert_eq!(b.question, None);
    let mut rev = w.seat("rev1");
    rev.states = Some(format!("{t}:2@{NEXT}"));
    let why = rev.sends(done(t)).await.unwrap_err();
    assert!(
        why.contains("`--seen` is for what a person decides"),
        "{why}"
    );
}

#[tokio::test]
async fn the_board_shows_who_has_a_task_but_not_its_round() {
    let w = World::new().await;
    let t = w.add("ann").await;
    let mut a = w.seat("jon1");
    a.sees_the_board(t).await;
    a.sends(done(t)).await.unwrap();
    let t = in_review_twice(&w).await;
    let mut c = w.seat("jon3");
    c.sees_the_board(t).await;
    c.sends(done(t)).await.unwrap_err();
    assert!(c.question.is_some());
}

async fn never_in_review(w: &World) -> i64 {
    let mut jon = w.seat("jon");
    for ev in [
        json!({ "op": "repos.set", "repos": ["o/r"] }),
        json!({ "op": "branch.prefix.set", "prefix": "T" }),
    ] {
        jon.sends(ev).await.unwrap();
    }
    let add = json!({ "op": "task.add", "title": "Work", "owner": "ann", "then": "merge" });
    jon.sends(add).await.unwrap()
}

async fn pull_request_at(w: &World, task: i64, sha: &str) {
    let note = json!({
        "event": "pull_request", "repo": "o/r", "number": 7, "state": "open", "merged": false,
        "branch": format!("T{task}-ship"), "sha": sha, "at": 1,
    });
    let ev = json!({ "op": "github", "items": [note] });
    w.seat("jon").sends(ev).await.unwrap();
}

async fn approves(
    seat: &mut Seat<'_>,
    task: i64,
    at: Option<&str>,
) -> (Result<(), String>, Option<kiwi_ipc::Question>) {
    let caller = seat.caller(seat.world.reads());
    seat.session.look_again();
    let change = crate::session::tasks::TaskChange {
        at: at.map(str::to_string),
        ..verdict(None)
    };
    let store = &seat.world.store;
    let sent = seat.session.task_update(store, task, change, None);
    let sent = Box::pin(called_by(caller.clone(), sent)).await;
    (sent.map(|_| ()).map_err(|e| e.text()), caller.question())
}

#[tokio::test]
async fn a_first_approval_counts_for_the_commit_the_question_named_and_no_newer_one() {
    let w = World::new().await;
    let t = Box::pin(never_in_review(&w)).await;
    let mut a = w.seat("jon1");
    a.reads(t).await;
    let before = w.head().await;
    let why = approves(&mut a, t, None).await.0.unwrap_err();
    assert!(why.contains("open a review round first"), "{why}");
    assert_eq!(w.head().await, before, "nothing was sent");

    pull_request_at(&w, t, HEAD).await;
    let question = approves(&mut a, t, None).await.1.unwrap();
    assert_eq!(question.seen, format!("{t}:@{HEAD}"));
    assert_eq!(
        question.text,
        format!("Approve T{t} at {}, owner ann (“Work”)?", &HEAD[..9])
    );
    pull_request_at(&w, t, NEXT).await;
    let before = w.head().await;
    a.states = Some(question.seen);
    for at in [None, Some(HEAD), Some(NEXT)] {
        let (refused, asked) = approves(&mut a, t, at).await;
        let why = refused.unwrap_err();
        assert!(why.contains(&format!("at {NEXT}")), "{why}");
        assert_eq!(asked, None);
    }
    a.states = None;
    approves(&mut a, t, Some(HEAD)).await.0.unwrap_err();
    assert_eq!(w.head().await, before, "nothing was sent");

    a.states = Some(approves(&mut a, t, None).await.1.unwrap().seen);
    approves(&mut a, t, None).await.0.unwrap();
    let task = w.task(t).await;
    assert_eq!(task.state, TaskState::Landing);
    assert_eq!(task.rounds[0].at.as_deref(), Some(NEXT));
}

#[tokio::test]
async fn a_first_approval_can_name_its_commit_itself() {
    let w = World::new().await;
    let t = Box::pin(never_in_review(&w)).await;
    let mut a = w.seat("jon1");
    a.reads(t).await;
    let caller = a.caller(w.reads());
    a.session.look_again();
    let change = crate::session::tasks::TaskChange {
        at: Some(HEAD.into()),
        ..verdict(Some(2))
    };
    let sent = a.session.task_update(&w.store, t, change, None);
    let why = called_by(caller, sent).await.unwrap_err().text();
    assert!(why.contains("has no review round 2"), "{why}");
    approves(&mut a, t, Some(HEAD)).await.0.unwrap();
    assert_eq!(w.task(t).await.rounds[0].at.as_deref(), Some(HEAD));
}

#[tokio::test]
async fn a_yes_that_can_not_be_checked_any_more_sends_nothing() {
    let w = World::new().await;
    let t = w.add("ann").await;
    let delete = json!({ "op": "task.delete", "task": t });
    let mut a = w.seat("jon1");
    a.sends(delete.clone()).await.unwrap_err();
    a.states = Some(a.question.take().unwrap().seen);
    let off = json!({ "op": "numbered.set", "on": false });
    w.seat("jon").sends(off).await.unwrap();
    w.give(t, Some("bob")).await;
    let before = w.head().await;
    for _ in 0..2 {
        let why = a.sends(delete.clone()).await.unwrap_err();
        assert!(why.contains("doesn't number its assignments now"), "{why}");
    }
    assert_eq!(w.head().await, before, "nothing was sent");
    a.states = None;
    a.sends(delete).await.unwrap();
}

#[tokio::test]
async fn a_task_counts_as_shown_only_once_it_was_printed() {
    let w = World::new().await;
    let t = w.add("ann").await;
    let mut a = w.seat("jon1");
    let caller = a.loads(t).await;
    a.sends(done(t)).await.unwrap_err();
    assert!(a.question.is_some());
    a.printed(&caller);
    a.sends(done(t)).await.unwrap();
}

#[tokio::test]
async fn what_was_printed_first_replaces_nothing_newer_when_it_is_reported_last() {
    let w = World::new().await;
    let t = w.add("ann").await;
    let mut a = w.seat("jon1");
    let first = a.loads(t).await;
    w.give(t, Some("bob")).await;
    let other = w.add("ann").await;
    let second = a.loads(t).await;
    let third = a.loads(other).await;
    for caller in [third, second, first] {
        a.printed(&caller);
    }
    a.sends(done(t)).await.unwrap();
    a.sends(done(other)).await.unwrap();
}

#[tokio::test]
async fn of_two_open_pull_requests_the_person_names_the_commit() {
    let w = World::new().await;
    let t = Box::pin(never_in_review(&w)).await;
    pull_request_at(&w, t, HEAD).await;
    let second = json!({
        "event": "pull_request", "repo": "o/r", "number": 8, "state": "open", "merged": false,
        "branch": format!("T{t}-more"), "sha": NEXT, "at": 1,
    });
    let ev = json!({ "op": "github", "items": [second] });
    w.seat("jon").sends(ev).await.unwrap();
    let mut a = w.seat("jon1");
    a.reads(t).await;
    let (refused, question) = approves(&mut a, t, None).await;
    let why = refused.unwrap_err();
    assert!(why.contains(&format!("at {HEAD} and {NEXT}")), "{why}");
    assert_eq!(question, None);
    approves(&mut a, t, Some(NEXT)).await.0.unwrap();
    assert_eq!(w.task(t).await.rounds[0].at.as_deref(), Some(NEXT));
}

#[tokio::test]
async fn an_agent_on_a_persons_seat_reads_and_decides_nothing_for_them() {
    let w = World::new().await;
    let t = w.add("ann").await;
    let mut a = w.seat("jon1");
    a.in_an_agent = true;
    a.reads(t).await;
    let before = w.head().await;
    for stated in [None, Some(t.to_string())] {
        a.states = stated;
        let why = a.sends(done(t)).await.unwrap_err();
        assert!(why.contains("in their own terminal or in the app"), "{why}");
        assert_eq!(a.question, None);
    }
    assert_eq!(w.head().await, before, "nothing was sent");
    a.states = None;
    a.sends(json!({ "op": "task.update", "task": t, "note": "nice" }))
        .await
        .unwrap();
    a.in_an_agent = false;
    a.sends(done(t)).await.unwrap_err();
    assert!(a.question.is_some(), "what the agent read isn't theirs");
}

async fn landing_in_two_steps(w: &World) -> i64 {
    let steps = json!([{ "words": "merge" }, { "words": "release" }]);
    let ev = json!({ "op": "task.add", "title": "Work", "owner": "ann", "review": "rev", "steps": steps });
    let t = w.seat("jon").sends(ev).await.unwrap();
    let mut ann = w.seat("ann1");
    ann.reads(t).await;
    ann.sends(review(t, HEAD)).await.unwrap();
    let mut jon = w.seat("jon1");
    jon.reads(t).await;
    jon.sends(approve(t, 1, HEAD)).await.unwrap();
    assert_eq!(w.task(t).await.state, TaskState::Landing);
    t
}

async fn lands(
    seat: &mut Seat<'_>,
    task: i64,
    step: Option<&str>,
) -> (Result<String, String>, Option<kiwi_ipc::Question>) {
    let reads = seat.world.reads();
    lands_issued(seat, task, step, reads).await
}

async fn lands_issued(
    seat: &mut Seat<'_>,
    task: i64,
    step: Option<&str>,
    reads: Option<String>,
) -> (Result<String, String>, Option<kiwi_ipc::Question>) {
    let caller = seat.caller(reads);
    seat.session.look_again();
    let again = |step: &str, words| format!("kiwi task landed T{task} --step {step} {words:?}");
    let landed = seat
        .session
        .task_landed(&seat.world.store, task, step, None, None, again);
    let ended = Box::pin(called_by(caller.clone(), landed)).await;
    (
        ended.map(|(_, step)| step).map_err(|e| e.text()),
        caller.question(),
    )
}

#[tokio::test]
async fn a_yes_to_the_step_that_is_still_open_ends_it() {
    let w = World::new().await;
    let t = Box::pin(landing_in_two_steps(&w)).await;
    let mut c = w.seat("jon3");
    c.states = Some(lands(&mut c, t, None).await.1.unwrap().seen);
    assert_eq!(lands(&mut c, t, None).await.0.unwrap(), "s1");
    assert_eq!(current(&w, t).await.as_deref(), Some("s2"));
}

async fn current(w: &World, task: i64) -> Option<String> {
    let task = w.task(task).await;
    kiwi_core::steps::current_step(task.steps.as_deref()).map(|s| s.id.clone())
}

#[tokio::test]
async fn a_person_ends_the_step_they_were_shown_and_never_the_next_one() {
    let w = World::new().await;
    let t = Box::pin(landing_in_two_steps(&w)).await;
    let (mut a, mut b, mut c) = (w.seat("jon1"), w.seat("jon2"), w.seat("jon3"));
    a.reads(t).await;
    let (refused, question) = lands(&mut c, t, None).await;
    let question = question.unwrap();
    assert_eq!(question.seen, format!("{t}:s1"));
    assert_eq!(
        question.text,
        format!("End step s1 “merge” of T{t}, owner ann (“Work”)?")
    );
    let why = refused.unwrap_err();
    assert!(why.contains(&format!("--seen {t}:s1")), "{why}");

    b.reads(t).await;
    assert_eq!(lands(&mut b, t, None).await.0.unwrap(), "s1");
    let before = w.head().await;
    c.states = Some(question.seen);
    for (seat, step) in [("a", None), ("c", None), ("c", Some("s2"))] {
        let seat = if seat == "a" { &mut a } else { &mut c };
        let (refused, question) = lands(seat, t, step).await;
        let why = refused.unwrap_err();
        assert!(why.contains("at step s2 “release”"), "{why}");
        assert!(why.contains("You haven't read it since"), "{why}");
        assert_eq!(question, None);
    }
    for stated in [t.to_string(), format!("{t}:1@{HEAD}")] {
        c.states = Some(stated);
        let (refused, question) = lands(&mut c, t, None).await;
        refused.unwrap_err();
        assert_eq!(question.unwrap().seen, format!("{t}:s2"));
    }
    let mut d = w.seat("jon4");
    d.sees_the_board(t).await;
    assert!(lands(&mut d, t, None).await.1.is_some());
    assert_eq!(w.head().await, before, "nothing was sent");
    assert_eq!(current(&w, t).await.as_deref(), Some("s2"));

    c.states = Some(format!("{t}:s1"));
    let delete = json!({ "op": "task.delete", "task": t });
    let why = c.sends(delete.clone()).await.unwrap_err();
    assert!(why.contains("at step s2 “release”"), "{why}");
    assert_eq!(c.question, None);
    let (refused, _) = lands(&mut c, t, Some("s1")).await;
    refused.unwrap_err();
    assert_eq!(w.head().await, before, "nothing was sent");

    c.states = Some(format!("{t}:s2"));
    assert_eq!(lands(&mut c, t, None).await.0.unwrap(), "s2");
    assert_eq!(current(&w, t).await, None);
    let ended = w.head().await;
    c.sends(delete).await.unwrap_err();
    assert_eq!(w.head().await, ended, "nothing was sent");
}

async fn landing_by_two(w: &World) -> i64 {
    let steps = json!([{ "words": "merge", "by": "rev" }, { "words": "release", "by": "rev" }]);
    let ev = json!({ "op": "task.add", "title": "Work", "owner": "ann", "review": "rev", "steps": steps });
    let t = w.seat("jon").sends(ev).await.unwrap();
    let (mut ann, mut rev) = (w.seat("ann1"), w.seat("rev3"));
    ann.reads(t).await;
    ann.sends(review(t, HEAD)).await.unwrap();
    rev.reads(t).await;
    rev.sends(approve(t, 1, HEAD)).await.unwrap();
    assert_eq!(w.task(t).await.state, TaskState::Landing);
    t
}

async fn person_ends(w: &World, t: i64) {
    let mut jon = w.seat("jon1");
    jon.reads(t).await;
    lands(&mut jon, t, None).await.0.unwrap();
}

async fn an_agent_ends_the_step_it_read(numbered: bool) {
    let w = World::with(numbered).await;
    let t = Box::pin(landing_by_two(&w)).await;
    let (mut one, mut two) = (w.seat("rev1"), w.seat("rev2"));
    one.reads(t).await;
    two.reads(t).await;
    let queued = w.reads();
    person_ends(&w, t).await;
    let before = w.head().await;
    for (seat, step) in [(&mut one, None), (&mut two, Some("s1"))] {
        let why = lands(seat, t, step).await.0.unwrap_err();
        assert!(why.contains("step s1 “merge” of T"), "{why}");
        assert!(why.contains("has already ended (by jon)"), "{why}");
        assert!(why.contains("The open step is s2 “release”"), "{why}");
        let go_on = format!("`kiwi task landed T{t} --step s2 EndedStep`");
        assert!(why.contains(&go_on), "{why}");
    }
    assert_eq!(w.head().await, before, "nothing was sent");
    one.reads(t).await;
    let late = lands_issued(&mut one, t, None, queued).await;
    assert!(late.0.unwrap_err().contains("has already ended"));
    assert_eq!(lands(&mut one, t, None).await.0.unwrap(), "s2");
    assert_eq!(current(&w, t).await, None);
}

#[tokio::test]
async fn an_agent_ends_the_step_it_read_with_numbering_on() {
    Box::pin(an_agent_ends_the_step_it_read(true)).await;
}

#[tokio::test]
async fn an_agent_ends_the_step_it_read_with_numbering_off() {
    Box::pin(an_agent_ends_the_step_it_read(false)).await;
}

#[tokio::test]
async fn an_agent_that_ends_its_step_twice_does_not_end_the_next_one() {
    for numbered in [true, false] {
        let w = World::with(numbered).await;
        let t = Box::pin(landing_by_two(&w)).await;
        let mut rev = w.seat("rev1");
        rev.reads(t).await;
        for _ in 0..2 {
            assert_eq!(lands(&mut rev, t, None).await.0.unwrap(), "s1");
            assert_eq!(current(&w, t).await.as_deref(), Some("s2"));
        }
    }
}

#[tokio::test]
async fn a_command_from_no_session_that_read_the_task_ends_the_step_it_names() {
    let w = World::with(false).await;
    let t = Box::pin(landing_by_two(&w)).await;
    w.seat("rev1").reads(t).await;
    let w = w.restarted();
    let before = w.head().await;
    let mut rev = w.seat("rev1");
    let why = lands(&mut rev, t, None).await.0.unwrap_err();
    assert!(
        why.contains(&format!("T{t} is at step s1 “merge”")),
        "{why}"
    );
    let go_on = format!("`kiwi task landed T{t} --step s1 ThisStep`");
    assert!(why.contains(&go_on), "{why}");
    let mut script = w.seat("rev1");
    script.name = String::new();
    lands(&mut script, t, None).await.0.unwrap_err();
    assert_eq!(w.head().await, before, "nothing was sent");
    assert_eq!(lands(&mut script, t, Some("s1")).await.0.unwrap(), "s1");
    assert_eq!(lands(&mut rev, t, Some("s2")).await.0.unwrap(), "s2");
}

#[tokio::test]
async fn with_numbering_on_a_restarted_agent_lands_after_one_read() {
    let w = World::new().await;
    let t = Box::pin(landing_by_two(&w)).await;
    w.seat("rev1").reads(t).await;
    let w = w.restarted();
    let mut rev = w.seat("rev1");
    for step in [None, Some("s1")] {
        let why = lands(&mut rev, t, step).await.0.unwrap_err();
        assert!(
            why.contains(&format!("read it with `kiwi task show T{t}`")),
            "{why}"
        );
    }
    rev.reads(t).await;
    assert_eq!(lands(&mut rev, t, None).await.0.unwrap(), "s1");
}

#[tokio::test]
async fn ending_a_task_counts_for_the_landing_step_that_was_read() {
    let endings = |t: i64| {
        [
            json!({ "op": "task.update", "task": t, "state": "cancelled", "note": "no" }),
            json!({ "op": "task.update", "task": t, "state": "done", "close": "not needed" }),
            json!({ "op": "task.delete", "task": t }),
        ]
    };
    let w = World::new().await;
    let t = Box::pin(landing_by_two(&w)).await;
    let (mut rev, mut jon, mut fresh) = (w.seat("rev1"), w.seat("jon2"), w.seat("jon3"));
    rev.reads(t).await;
    jon.reads(t).await;
    person_ends(&w, t).await;
    let before = w.head().await;
    for ev in endings(t) {
        for seat in [&mut rev, &mut jon] {
            let why = seat.sends(ev.clone()).await.unwrap_err();
            assert!(why.contains("at step s2 “release”"), "{ev}: {why}");
            assert!(why.contains("read it since"), "{ev}: {why}");
            assert_eq!(seat.question, None);
        }
        fresh.sends(ev).await.unwrap_err();
        let question = fresh.question.take().unwrap();
        assert_eq!(question.seen, format!("{t}:s2"));
        assert!(
            question.text.contains("at step s2 “release”"),
            "{}",
            question.text
        );
    }
    assert_eq!(w.head().await, before, "nothing was sent");
    jon.reads(t).await;
    let [cancel, _, _] = endings(t);
    jon.sends(cancel).await.unwrap();
    assert_eq!(w.task(t).await.state, TaskState::Done);

    let t = Box::pin(landing_by_two(&w)).await;
    fresh.states = Some(format!("{t}:s1"));
    fresh
        .sends(json!({ "op": "task.delete", "task": t }))
        .await
        .unwrap();
}

#[tokio::test]
async fn with_numbering_on_a_script_can_not_land_and_is_told_who_can() {
    let w = World::new().await;
    let t = Box::pin(landing_by_two(&w)).await;
    w.seat("rev1").reads(t).await;
    let before = w.head().await;
    let mut script = w.seat("rev1");
    script.name = String::new();
    for step in [None, Some("s1")] {
        let why = lands(&mut script, t, step).await.0.unwrap_err();
        let who = "rev's own session, the lead's or a person can land it";
        assert!(why.contains(who), "{why}");
    }
    assert_eq!(w.head().await, before, "nothing was sent");
}

#[tokio::test]
async fn reading_the_steps_never_counts_for_a_newer_round_or_another_owner() {
    let w = World::new().await;
    let t = Box::pin(in_review_twice(&w)).await;
    let (mut rev, mut jon) = (w.seat("rev1"), w.seat("jon1"));
    let newer = w.task(t).await.rounds.last().unwrap().n + 1;
    for seat in [&mut rev, &mut jon] {
        seat.reads(t).await;
    }
    let mut ann = w.seat("ann1");
    ann.reads(t).await;
    ann.sends(review(t, HEAD)).await.unwrap();
    assert_eq!(w.task(t).await.rounds.last().unwrap().n, newer);
    let before = w.head().await;
    for seat in [&mut rev, &mut jon] {
        seat.reads_the_steps(t).await;
        let why = seat.sends(verdict_event(t)).await.unwrap_err();
        assert!(why.contains(&format!("round {newer}")), "{why}");
    }
    let mut fresh = w.seat("jon3");
    fresh.reads_the_steps(t).await;
    fresh.sends(verdict_event(t)).await.unwrap_err();
    assert!(fresh.question.is_some(), "steps alone show no owner");
    assert_eq!(w.head().await, before, "nothing was sent");
    rev.reads(t).await;
    rev.sends(verdict_event(t)).await.unwrap();
}

#[tokio::test]
async fn what_landed_prints_counts_for_the_next_step_and_for_nothing_else() {
    for who in ["rev1", "jon1"] {
        let w = World::new().await;
        let t = Box::pin(landing_by_two(&w)).await;
        let mut seat = w.seat(who);
        seat.reads(t).await;
        assert_eq!(lands(&mut seat, t, None).await.0.unwrap(), "s1");
        w.seat("jon3").reads(t).await;
        let mut other = w.seat("jon3");
        other
            .sends(json!({ "op": "task.update", "task": t, "state": "doing" }))
            .await
            .unwrap();
        let mut ann = w.seat("ann1");
        ann.reads(t).await;
        ann.sends(review(t, HEAD)).await.unwrap();
        seat.reads_the_steps(t).await;
        let before = w.head().await;
        let why = seat.sends(verdict_event(t)).await.unwrap_err();
        assert!(why.contains("round 2"), "{why}");
        assert_eq!(w.head().await, before, "nothing was sent");
    }
}

#[tokio::test]
async fn twelve_steps_in_a_row_each_end_from_their_own_read() {
    let w = World::new().await;
    let steps: Vec<_> = (1..=12)
        .map(|n| json!({ "words": format!("step {n}"), "by": "rev" }))
        .collect();
    let ev = json!({ "op": "task.add", "title": "Work", "owner": "ann", "review": "rev", "steps": steps });
    let t = w.seat("jon").sends(ev).await.unwrap();
    let (mut ann, mut rev) = (w.seat("ann1"), w.seat("rev1"));
    ann.reads(t).await;
    ann.sends(review(t, HEAD)).await.unwrap();
    rev.reads(t).await;
    rev.sends(approve(t, 1, HEAD)).await.unwrap();
    for n in 1..=12 {
        rev.reads_the_steps(t).await;
        assert_eq!(lands(&mut rev, t, None).await.0.unwrap(), format!("s{n}"));
    }
    assert_eq!(w.task(t).await.state, TaskState::Done);
}

fn verdict_event(task: i64) -> Value {
    json!({ "op": "task.update", "task": task, "state": "done", "verdict": "approved" })
}

#[tokio::test]
async fn a_read_the_command_never_reported_as_printed_says_to_update_it_first() {
    let update = "update `kiwi` first";
    for numbered in [true, false] {
        let w = World::with(numbered).await;
        let t = Box::pin(landing_by_two(&w)).await;
        let mut rev = w.seat("rev1");
        let never = lands(&mut rev, t, None).await.0.unwrap_err();
        assert!(!never.contains(update), "{never}");
        let caller = rev.loads(t).await;
        let reads = &w.store.reads;
        let token = reads.hand_out(caller.looked().unwrap()).unwrap();
        let why = lands(&mut rev, t, None).await.0.unwrap_err();
        assert!(why.contains(update), "{why}");
        assert_eq!(why.contains("--step s1 "), !numbered, "{why}");
        reads.printed(&token);
        assert_eq!(lands(&mut rev, t, None).await.0.unwrap(), "s1");
    }
    let w = World::new().await;
    let t = Box::pin(in_review_twice(&w)).await;
    for name in ["jon3", "rev1"] {
        let mut seat = w.seat(name);
        let caller = seat.loads(t).await;
        let token = w.store.reads.hand_out(caller.looked().unwrap()).unwrap();
        let why = seat.sends(done(t)).await.unwrap_err();
        assert!(why.contains(update), "{why}");
        w.store.reads.printed(&token);
        if name == "rev1" {
            seat.sends(done(t)).await.unwrap();
        }
    }
}

#[tokio::test]
async fn a_yes_to_a_pull_request_that_was_closed_since_is_refused() {
    let w = World::new().await;
    let t = Box::pin(never_in_review(&w)).await;
    pull_request_at(&w, t, HEAD).await;
    let mut a = w.seat("jon1");
    a.reads(t).await;
    let question = approves(&mut a, t, None).await.1.unwrap();
    let report = |state: &str, sha: &str| {
        let note = json!({
            "event": "pull_request", "repo": "o/r", "number": 7, "state": state, "merged": false,
            "branch": format!("T{t}-ship"), "sha": sha, "at": 2,
        });
        json!({ "op": "github", "items": [note] })
    };
    w.seat("jon").sends(report("closed", HEAD)).await.unwrap();
    let before = w.head().await;
    a.states = Some(question.seen);
    let (refused, asked) = approves(&mut a, t, None).await;
    let why = refused.unwrap_err();
    assert!(why.contains("its pull request is closed now"), "{why}");
    assert_eq!(asked, None);
    assert_eq!(w.head().await, before, "nothing was sent");
    a.states = None;
    a.reads(t).await;
    approves(&mut a, t, Some(HEAD)).await.0.unwrap();
    assert_eq!(w.task(t).await.rounds[0].at.as_deref(), Some(HEAD));
}

#[tokio::test]
async fn after_a_restart_an_unreported_read_also_says_to_update() {
    let update = "update `kiwi` first";
    for numbered in [true, false] {
        let w = World::with(numbered).await;
        let t = Box::pin(landing_by_two(&w)).await;
        w.seat("rev1").reads(t).await;
        let w = w.restarted();
        let mut rev = w.seat("rev1");
        let caller = rev.loads(t).await;
        w.store.reads.hand_out(caller.looked().unwrap()).unwrap();
        let why = lands(&mut rev, t, None).await.0.unwrap_err();
        assert!(why.contains(update), "{why}");
        rev.reads(t).await;
        assert_eq!(lands(&mut rev, t, None).await.0.unwrap(), "s1");
    }
    let w = World::new().await;
    let t = Box::pin(in_review_twice(&w)).await;
    let w = w.restarted();
    let mut jon = w.seat("jon3");
    let caller = jon.loads(t).await;
    w.store.reads.hand_out(caller.looked().unwrap()).unwrap();
    let why = jon.sends(done(t)).await.unwrap_err();
    assert!(why.contains(update), "{why}");
}

#[tokio::test]
async fn output_cut_off_before_a_counted_read_never_says_to_update() {
    let w = World::new().await;
    let t = Box::pin(in_review_twice(&w)).await;
    let (mut ann, mut rev, mut jon) = (w.seat("ann1"), w.seat("rev1"), w.seat("jon3"));
    for seat in [&mut rev, &mut jon] {
        let cut = seat.loads(t).await;
        w.store.reads.hand_out(cut.looked().unwrap()).unwrap();
        seat.reads(t).await;
    }
    ann.reads(t).await;
    ann.sends(review(t, HEAD)).await.unwrap();
    for seat in [&mut rev, &mut jon] {
        let why = seat.sends(done(t)).await.unwrap_err();
        assert!(why.contains("round 3"), "{why}");
        assert!(!why.contains("update `kiwi`"), "{why}");
    }
}
