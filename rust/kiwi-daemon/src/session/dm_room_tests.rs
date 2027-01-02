use super::history::Access;
use super::holds::{Caller, called_by};
use super::kept_tests::said;
use super::state::Session;
use super::state::tests::relay_with;
use crate::store::{Store, now_ms};
use kiwi_core::ChannelState;
use kiwi_core::agent_state::Delivery;
use kiwi_core::send::SendOptions;
use kiwi_core::serde_util::OMap;
use kiwi_core::state::asks::AskLookup;
use kiwi_core::state::outside::Outside;
use kiwi_core::state::places::{RoomThen, Whereabouts, pack_places};
use kiwi_core::state::types::Place;
use kiwi_proto::Identity;
use serde_json::{Value, json};

struct Two {
    session: Session,
    store: Store,
    dir: tempfile::TempDir,
}

fn record(owner: &Identity, key: &str, who: &Identity, more: Value) -> Value {
    let mut rec = json!({
        "room": "ROOM", "member": who.pk, "mxpk": who.xpk, "name": who.name, "kind": "human", "at": 1,
        "sponsor": {"user": format!("u-{}", who.pk), "name": who.name, "handle": who.name},
    });
    rec.as_object_mut()
        .unwrap()
        .extend(more.as_object().unwrap().clone());
    let signed = Value::Object(owner.sign(rec.as_object().unwrap()).unwrap()).to_string();
    let ad = kiwi_core::member_record::record_ad("ROOM");
    let sealed = kiwi_proto::crypto::seal_with(key, &signed, &ad).unwrap();
    json!({"pk": who.pk, "xpk": rec["mxpk"], "rec": sealed, "e": 0, "active": 1})
}

async fn channel(others: &[(&str, Value)]) -> Two {
    let jon = Identity::generate("jon");
    let key = kiwi_proto::crypto::new_channel_key();
    let mut members = vec![record(&jon, &key, &jon, json!({"owner": true}))];
    members.extend(others.iter().map(|(name, more)| {
        let mut row = record(&jon, &key, &Identity::generate(name), more.clone());
        if more["gone"] == json!(true) {
            row["active"] = json!(0);
        }
        row
    }));
    let (relay, _) = relay_with(vec![], json!(members)).await;
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("kiwi.db")).unwrap();
    let access = Access {
        relay,
        room: "ROOM".into(),
        owner_pk: jon.pk.clone(),
        epoch: 0,
        keys: json!({"0": key}).as_object().cloned().unwrap(),
        id: jon,
    };
    let session = Session::without_key_file("ch", dir.path().to_path_buf(), access);
    Two {
        session,
        store,
        dir,
    }
}

fn caller_in(dir: &std::path::Path, in_an_agent: bool) -> Caller {
    let env = if in_an_agent {
        json!({"CLAUDECODE": "1", "CLAUDE_CODE_SESSION_ID": "s1"})
    } else {
        json!({})
    };
    Caller::of(&kiwi_ipc::CmdParams {
        env: env.as_object().cloned().unwrap(),
        cwd: dir.to_path_buf(),
        ..Default::default()
    })
}

fn agents(dir: &std::path::Path) -> Caller {
    caller_in(dir, true)
}

impl Two {
    fn caller(&self, in_an_agent: bool) -> Caller {
        caller_in(self.dir.path(), in_an_agent)
    }

    async fn room(&mut self, name: &str, in_an_agent: bool) -> Result<Option<String>, String> {
        let caller = self.caller(in_an_agent);
        self.session.look_again();
        called_by(caller, self.session.room_for_two(&self.store, name))
            .await
            .map_err(|e| e.text())
    }

    async fn posts(&mut self, opts: SendOptions, in_an_agent: bool) -> Result<i64, String> {
        let caller = self.caller(in_an_agent);
        self.session.look_again();
        called_by(caller, self.session.post_msg(&self.store, "hello", opts))
            .await
            .map_err(|e| e.text())
    }

    async fn state(&mut self) -> ChannelState {
        self.session.look_again();
        let view = self.session.state(&self.store, now_ms()).await;
        view.unwrap().state
    }
}

fn into(room: &str, name: &str) -> SendOptions {
    SendOptions {
        room: Some(room.into()),
        direct: Some(name.into()),
        ..Default::default()
    }
}

#[tokio::test]
async fn a_person_gets_one_room_with_a_person_and_every_line_has_to_go_there() {
    let mut c = channel(&[("tia", json!({})), ("bo", json!({}))]).await;
    let tia = c.room("tia", false).await.unwrap().unwrap();
    assert_eq!(c.room("tia", false).await.unwrap().as_ref(), Some(&tia));
    let bo = c.room("bo", false).await.unwrap().unwrap();
    let seq = c.posts(into(&tia, "tia"), false).await.unwrap();
    let state = c.state().await;
    assert_eq!((state.rooms.len(), state.head), (3, 3));
    assert_eq!(state.room_of.get(&seq), Some(&tia));

    let open = SendOptions {
        to: Some(vec!["tia".into()]),
        dm: true,
        ..Default::default()
    };
    for stray in [into(&bo, "tia"), open] {
        let why = c.posts(stray, false).await.unwrap_err();
        assert!(why.contains("nothing was sent"), "{why}");
    }
    assert_eq!(c.state().await.head, 3);
}

#[tokio::test]
async fn an_agent_has_no_room_with_a_person_and_its_lines_stay_open() {
    let mut c = channel(&[("wren", json!({"kind": "agent"}))]).await;
    assert_eq!(c.room("wren", false).await, Ok(None));
    assert_eq!(c.state().await.head, 0);
}

#[tokio::test]
async fn an_agents_session_writes_to_nobody_as_a_person() {
    let mut c = channel(&[("tia", json!({}))]).await;
    let words = "This is an agent's session, so it can't write to tia as you. Nothing was sent. Run it in a plain terminal.";
    assert_eq!(c.room("tia", true).await, Err(words.into()));
    assert_eq!(c.state().await.head, 0);

    let room = c.room("tia", false).await.unwrap().unwrap();
    let seq = c.posts(into(&room, "tia"), false).await.unwrap();
    let answer = SendOptions {
        re: Some(vec![seq]),
        ..Default::default()
    };
    let named = SendOptions {
        direct: None,
        ..into(&room, "tia")
    };
    for opts in [into(&room, "tia"), answer, named] {
        assert_eq!(c.posts(opts, true).await, Err(words.into()));
    }
    let caller = c.caller(true);
    let reply = c.session.may_reply(&c.store, seq, "msg");
    assert_eq!(called_by(caller, reply).await.unwrap_err().text(), words);
    for emoji in [Some("👍"), None] {
        let react = c.session.react(&c.store, seq, emoji);
        let why = called_by(agents(c.dir.path()), react).await.unwrap_err();
        assert_eq!(why.text(), words);
    }
    let claim = c.session.answering(&c.store, seq);
    let why = called_by(agents(c.dir.path()), claim).await.unwrap_err();
    assert_eq!(why.text(), words);
    assert_eq!(c.state().await.head, seq);
}

#[tokio::test]
async fn a_line_says_itself_that_only_its_person_answers_it() {
    let mut c = channel(&[("tia", json!({}))]).await;
    let room = c.room("tia", false).await.unwrap().unwrap();
    let seq = c.posts(into(&room, "tia"), false).await.unwrap();
    c.session.look_again();
    let mut view = c.session.state(&c.store, now_ms()).await.unwrap();
    let said = view.messages.iter().find(|m| m.seq == seq).unwrap();
    assert!(view.state.room_of.delete(&seq).is_some());
    let by = |in_an_agent| {
        let may = c.session.by_own_hand_on(&view.state, said);
        called_by(c.caller(in_an_agent), may)
    };
    let why = by(true).await.unwrap_err().text();
    assert!(why.contains("can't write to tia as you"), "{why}");
    assert!(by(false).await.is_ok());
}

#[tokio::test]
async fn whoever_cannot_have_the_room_gets_nothing_and_the_reason_is_told() {
    let gone = json!({"gone": true});
    let cases = [
        (vec![("tia", json!({"mxpk": ""}))], "too old for a room"),
        (vec![("tia", gone.clone())], "tia has left this channel"),
        (
            vec![("tia", gone), ("tia", json!({}))],
            "two people in this channel have gone by tia",
        ),
    ];
    for (others, words) in cases {
        let mut c = channel(&others).await;
        let why = c.room("tia", false).await.unwrap_err();
        assert!(why.contains(words), "{why}");
        assert!(why.contains("nothing was sent"), "{why}");
        assert_eq!(c.state().await.head, 0);
    }
}

const SENT: i64 = 850;
const FIRST: i64 = 5;
const OPEN: i64 = 6;
const EDITS: i64 = SENT - 3;
const REACTS: i64 = SENT - 2;
const EDITS_OPEN: i64 = SENT - 1;

#[tokio::test]
async fn somebody_outside_hears_nothing_of_a_direct_line_whose_place_is_set_aside_or_lost() {
    let [jon, ana, bot] = ["jon", "ana", "bot"].map(Identity::generate);
    let key = kiwi_proto::crypto::new_channel_key();
    let members = json!([
        record(&jon, &key, &jon, json!({"owner": true})),
        record(&jon, &key, &ana, json!({})),
        record(&jon, &key, &bot, json!({"kind": "agent"})),
    ]);
    let two = json!([{"name": "jon", "pk": jon.pk}, {"name": "ana", "pk": ana.pk}]);
    let event = |ev: Value| json!({"kind": "event", "body": "", "ev": ev});
    let edit = |seq: i64| event(json!({"op": "msg.edit", "seq": seq, "body": "marmalade"}));
    let envs = (1..=SENT).map(|seq| {
        let more = match seq {
            1 => event(
                json!({"op": "room.create", "id": "two", "name": "", "members": two, "dm": true}),
            ),
            FIRST => json!({"room": "two"}),
            EDITS => edit(FIRST),
            REACTS => event(json!({"op": "react", "seq": FIRST, "emoji": "+1"})),
            EDITS_OPEN => edit(OPEN),
            _ => json!({}),
        };
        said(&jon, &key, seq, more)
    });
    let (relay, server) = relay_with(envs.collect(), members).await;
    for place in ["kept", "set aside", "lost"] {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("kiwi.db")).unwrap();
        let access = Access {
            relay: relay.clone(),
            room: "ROOM".into(),
            owner_pk: jon.pk.clone(),
            epoch: 0,
            keys: json!({"0": key}).as_object().cloned().unwrap(),
            id: bot.clone(),
        };
        let mut s = Session::without_key_file("ch", dir.path().to_path_buf(), access);
        s.state(&store, 5_000).await.unwrap();
        let base = std::sync::Arc::make_mut(s.base.as_mut().unwrap());
        assert!(base.n < EDITS);
        if place != "kept" {
            base.place_of.retain(|(seq, _)| *seq > OPEN);
            base.room_of.retain(|(seq, _)| *seq > OPEN);
            let at = |room| Whereabouts {
                place: Place::Main,
                room,
                root: None,
            };
            let mut older = OMap::from_iter([(OPEN, at(RoomThen::None))]);
            if place == "set aside" {
                older.insert(FIRST, at(RoomThen::Known("two".into())));
            }
            base.older_places = Some(serde_json::to_value(pack_places(&older)).unwrap());
        }
        s.look_again();
        store
            .cursor_write(dir.path(), "ch", "bot", EDITS - 2)
            .unwrap();
        let all = Delivery {
            all: true,
            ..Delivery::default()
        };
        let heard = s.unread(&store, 5_000, &all).await.unwrap();
        let seqs: Vec<i64> = heard.messages.iter().map(|m| m.seq).collect();
        assert_eq!(seqs, [EDITS - 1, EDITS_OPEN, SENT], "{place}");

        let state = heard.state;
        let first = s.message(FIRST, &[], &state).await.unwrap().unwrap();
        let places = s.saved_places();
        let outside = Outside::of(&state, AskLookup::over(&state, &places), Some("bot"));
        assert!(outside.hides(&first), "{place}");
    }
    server.abort();
}
