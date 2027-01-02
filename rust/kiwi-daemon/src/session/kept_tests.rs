use super::doc_write::DocPlace;
use super::history::Access;
use super::post::EscalateAsk;
use super::state::Session;
use super::state::tests::{record, relay_with};
use crate::store::Store;
use kiwi_core::send::SendOptions;
use kiwi_core::state::types::Place;
use kiwi_core::wire::Message;
use kiwi_proto::Identity;
use serde_json::{Value, json};

const SENT: i64 = 850;
const REQUEST: i64 = 10;
const UNLISTED: i64 = 13;
const UNDER_UNLISTED: i64 = 14;
const COMMENT: i64 = 113;
const TO_WREN: i64 = 1;
const TO_ASH: i64 = 2;
const TASK: i64 = 3;
const IN_TASK: i64 = 4;
const PLAIN: i64 = 5;
const IN_DESIGN: i64 = 7;
const ROOMLESS: i64 = 8;
const UNDER_DIRECT: i64 = SENT - 1;
const IN_SPEC: i64 = 114;
const WRONG: &str = "an answer could land in the wrong place";

struct Channel {
    session: Session,
    store: Store,
    server: tokio::task::JoinHandle<()>,
    _dir: tempfile::TempDir,
}

pub(super) fn said(id: &Identity, key: &str, seq: i64, more: Value) -> Value {
    let mut p = json!({"v": 1, "id": format!("m{seq}"), "from": id.name, "kind": "msg", "body": format!("said {seq}"), "ts": 1});
    p.as_object_mut()
        .unwrap()
        .extend(more.as_object().unwrap().clone());
    let p = id.sign(p.as_object().unwrap()).unwrap();
    let s = kiwi_proto::crypto::seal(key, "ROOM", &Value::Object(p), false).unwrap();
    json!({"seq": seq, "ts": 1000 + seq, "iv": s.iv, "ct": s.ct})
}

async fn channel() -> Channel {
    let [ash, wren, dove] = ["ash", "wren", "dove"].map(Identity::generate);
    let key = kiwi_proto::crypto::new_channel_key();
    let members = json!([
        record(&ash, &key, &ash),
        record(&ash, &key, &wren),
        record(&ash, &key, &dove)
    ]);
    let event = |ev: Value| json!({"kind": "event", "body": "", "ev": ev});
    let envs: Vec<Value> = (1..=SENT)
        .map(|seq| {
            let (by, more) = match seq {
                TO_WREN => (&ash, json!({"to": ["wren"], "dm": true})),
                TO_ASH => (&dove, json!({"to": ["ash"], "dm": true})),
                TASK => (&ash, event(json!({"op": "task.add", "title": "a task"}))),
                IN_TASK => (&ash, json!({"task": TASK})),
                6 => (
                    &ash,
                    event(json!({"op": "room.create", "id": "design", "name": "design"})),
                ),
                IN_DESIGN => (&ash, json!({"room": "design"})),
                ROOMLESS => (
                    &ash,
                    event(json!({"op": "fact.set", "key": "k", "value": "v"})),
                ),
                11 => (
                    &ash,
                    event(json!({"op": "spec.set", "ask": REQUEST, "text": "# A list\n\n## Done when\n- [ ] it is there"})),
                ),
                12 => (
                    &ash,
                    event(json!({"op": "spec.approve", "ask": REQUEST, "v": 11})),
                ),
                UNDER_UNLISTED => (&ash, json!({"re": [UNLISTED]})),
                UNLISTED..=IN_SPEC => (&ash, json!({"re": [REQUEST]})),
                UNDER_DIRECT => (&ash, json!({"re": [TO_WREN]})),
                _ => (&ash, json!({})),
            };
            said(by, &key, seq, more)
        })
        .collect();
    let (relay, server) = relay_with(envs, members).await;
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("kiwi.db")).unwrap();
    let access = Access {
        relay,
        room: "ROOM".into(),
        owner_pk: ash.pk.clone(),
        epoch: 0,
        keys: json!({"0": key}).as_object().cloned().unwrap(),
        id: wren,
    };
    let mut session = Session::without_key_file("ch", dir.path().to_path_buf(), access);
    session.state(&store, 5_000).await.unwrap();
    let base = std::sync::Arc::make_mut(session.base.as_mut().unwrap());
    assert!(base.n < UNDER_DIRECT);
    base.place_of.clear();
    base.room_of.clear();
    base.thread_of.clear();
    session.look_again();
    Channel {
        session,
        store,
        server,
        _dir: dir,
    }
}

impl Channel {
    async fn last(&mut self) -> Message {
        self.session.look_again();
        let view = self.session.state(&self.store, 6_000).await.unwrap();
        view.messages.last().cloned().unwrap()
    }

    async fn answer(&mut self, re: &[i64], more: SendOptions) -> Result<Message, String> {
        let head = self.last().await.seq;
        let opts = SendOptions {
            re: Some(re.to_vec()),
            ..more
        };
        match self.session.post_msg(&self.store, "me too", opts).await {
            Ok(_) => Ok(self.last().await),
            Err(e) => {
                assert_eq!(self.last().await.seq, head);
                Err(e.text())
            }
        }
    }

    async fn plain(&mut self, re: &[i64]) -> Result<Message, String> {
        self.answer(re, SendOptions::default()).await
    }
}

#[tokio::test]
async fn a_message_kept_in_another_place_than_its_own_takes_no_answer() {
    let mut c = channel().await;
    let view = c.session.state(&c.store, 6_000).await.unwrap();
    assert_eq!(view.state.place_of.get(&UNDER_DIRECT), Some(&Place::Main));
    let head = view.state.head;
    let re = || SendOptions {
        re: Some(vec![UNDER_DIRECT]),
        ..SendOptions::default()
    };
    let doc = DocPlace {
        key: "main".into(),
        th: "th".into(),
    };
    let (s, store) = (&mut c.session, &c.store);
    let all = [
        s.post_msg(store, "x", re()).await.unwrap_err(),
        s.send_to_doc(store, "x", &doc, re()).await.unwrap_err(),
        s.may_post(store, re()).await.unwrap_err(),
        s.may_reply(store, UNDER_DIRECT, "msg").await.unwrap_err(),
        s.reply_to(
            store,
            UNDER_DIRECT,
            "x",
            "msg",
            SendOptions::default(),
            true,
        )
        .await
        .err()
        .unwrap(),
        s.escalate(store, "x?", Some(UNDER_DIRECT), EscalateAsk::default())
            .await
            .err()
            .unwrap(),
    ];
    for refused in all {
        let text = refused.text();
        assert!(text.contains(WRONG), "{text}");
    }
    assert_eq!(c.last().await.seq, head);
    c.server.abort();
}

#[tokio::test]
async fn an_old_message_is_answered_where_it_really_is() {
    let mut c = channel().await;
    let direct = c.plain(&[TO_WREN]).await.unwrap();
    assert_eq!(direct.to.as_deref(), Some(&["ash".to_owned()][..]));
    assert_eq!(direct.dm, Some(true));
    assert_eq!(c.plain(&[IN_TASK]).await.unwrap().task, Some(TASK));
    let design = c.plain(&[IN_DESIGN]).await.unwrap();
    assert_eq!(design.room.as_deref(), Some("design"));
    let main = c.plain(&[PLAIN]).await.unwrap();
    assert_eq!((main.room, main.task, main.dm), (None, None, None));
    let theirs = c.plain(&[TO_ASH]).await.unwrap_err();
    assert!(theirs.contains("between two others"), "{theirs}");
    c.server.abort();
}

#[tokio::test]
async fn an_answer_to_several_goes_out_only_when_all_are_in_one_place() {
    let mut c = channel().await;
    for apart in [[PLAIN, TO_WREN], [PLAIN, IN_TASK], [IN_DESIGN, PLAIN]] {
        let refused = c.plain(&apart).await.unwrap_err();
        assert!(refused.contains("is in another conversation"), "{refused}");
    }
    let wrong = c.plain(&[PLAIN, UNDER_DIRECT]).await.unwrap_err();
    assert!(wrong.contains(WRONG), "{wrong}");
    let missing = c.plain(&[PLAIN, SENT + 500]).await.unwrap_err();
    assert!(missing.contains("can't be opened here"), "{missing}");
    let both = c.plain(&[ROOMLESS, IN_DESIGN]).await.unwrap();
    assert_eq!(both.room.as_deref(), Some("design"));
    assert_eq!(both.re, Some(vec![ROOMLESS, IN_DESIGN]));
    c.server.abort();
}

#[tokio::test]
async fn a_named_room_has_to_be_the_one_the_message_is_in() {
    let mut c = channel().await;
    let named = |room: &str| SendOptions {
        room: Some(room.into()),
        ..SendOptions::default()
    };
    for (re, room) in [(PLAIN, "design"), (IN_DESIGN, "general")] {
        let refused = c.answer(&[re], named(room)).await.unwrap_err();
        assert!(refused.contains("in another room"), "{refused}");
    }
    let fits = c.answer(&[IN_DESIGN], named("design")).await.unwrap();
    assert_eq!(fits.room.as_deref(), Some("design"));
    c.server.abort();
}

#[tokio::test]
async fn an_answer_reaches_the_room_of_a_spec_or_is_not_sent() {
    let mut c = channel().await;
    let words = &format!("would land in #general, not in #spec-{REQUEST}");
    let view = c.session.state(&c.store, 6_000).await.unwrap();
    let listed: Vec<i64> = view.state.specs[&REQUEST]
        .comments
        .iter()
        .flatten()
        .map(|c| c.seq)
        .collect();
    let kept = |seq: i64| listed.contains(&seq);
    assert_eq!(
        [UNLISTED, UNDER_UNLISTED, COMMENT].map(kept),
        [false, false, true]
    );
    let room = format!("spec:{REQUEST}");
    for seen in [REQUEST, COMMENT] {
        let store = &c.store;
        c.session.may_reply(store, seen, "msg").await.unwrap();
        let sent = c.plain(&[seen]).await.unwrap();
        assert_eq!(sent.re, Some(vec![seen]));
        let asked = c
            .session
            .escalate(&c.store, "ok?", Some(seen), EscalateAsk::default())
            .await;
        assert!(asked.is_ok());
        let view = c.session.state(&c.store, 6_000).await.unwrap();
        assert_eq!(view.state.room_of.get(&sent.seq), Some(&room));
        assert_eq!(view.state.room_of.get(&c.last().await.seq), Some(&room));
    }
    for old in [UNLISTED, UNDER_UNLISTED] {
        let refused = c.plain(&[old]).await.unwrap_err();
        assert!(refused.contains(words), "{refused}");
        let store = &c.store;
        let reply = c.session.may_reply(store, old, "msg").await.unwrap_err();
        assert!(reply.text().contains(words), "{}", reply.text());
        let asked = c
            .session
            .escalate(store, "ok?", Some(old), EscalateAsk::default())
            .await
            .err()
            .unwrap();
        assert!(asked.text().contains(words), "{}", asked.text());
    }
    let base = std::sync::Arc::make_mut(c.session.base.as_mut().unwrap());
    base.place_of.push((IN_SPEC, Place::Main));
    base.room_of.push((IN_SPEC, room.clone()));
    base.thread_of.push((IN_SPEC, REQUEST));
    c.session.look_again();
    for re in [[ROOMLESS, IN_SPEC], [IN_SPEC, ROOMLESS]] {
        let both = c.plain(&re).await.unwrap();
        assert_eq!(both.re, Some(vec![IN_SPEC, ROOMLESS]));
        let view = c.session.state(&c.store, 6_000).await.unwrap();
        assert_eq!(view.state.room_of.get(&both.seq), Some(&room));
    }
    let named = SendOptions {
        room: Some(room),
        ..SendOptions::default()
    };
    let alone = c.answer(&[ROOMLESS], named).await.unwrap_err();
    assert!(alone.contains(words), "{alone}");
    c.server.abort();
}
