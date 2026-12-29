use kiwi_core::ChannelState;
use kiwi_core::state::duty_notes::DELETED;
use kiwi_core::wire::Message;

pub fn not_shown(seq: i64) -> String {
    format!(
        "#{seq} can't be shown here: it isn't sent yet, is no longer stored, isn't for you, or its signature doesn't check out"
    )
}

pub fn as_kept(mut said: Message, state: &ChannelState) -> Message {
    if state.deleted.contains_key(&said.seq) {
        said.body = DELETED.to_owned();
        for k in ["imgs", "files", "block"] {
            said.rest.remove(k);
        }
    }
    if let Some(ev) = said.ev.as_mut()
        && ev["op"] == "msg.edit"
        && ev["seq"]
            .as_i64()
            .is_some_and(|seq| state.deleted.contains_key(&seq))
    {
        ev["body"] = DELETED.into();
    }
    said
}

#[cfg(test)]
mod tests {
    use super::super::history::Access;
    use super::super::state::tests::{envelope, record, relay_with};
    use super::super::state::{Session, View};
    use super::*;
    use crate::store::Store;
    use kiwi_core::send::SendOptions;
    use kiwi_proto::Identity;
    use serde_json::{Value, json};
    use std::collections::BTreeSet;

    const SENT: i64 = 850;
    const EARLY_LETTER: i64 = 7;
    const QUESTION: i64 = 10;
    const ANSWER: i64 = 11;
    const SPEC_HEAD: i64 = 12;
    const REMOVED: i64 = 20;
    const OPEN: i64 = 21;
    const LOST: i64 = 30;
    const HELD_LETTER: i64 = 840;

    struct Trimmed {
        session: Session,
        store: Store,
        view: View,
        server: tokio::task::JoinHandle<()>,
        _dir: tempfile::TempDir,
    }

    fn sealed_letter(id: &Identity, key: &str, seq: i64) -> Value {
        let p = id
            .sign(json!({"v": 1, "id": format!("m{seq}"), "from": id.name, "kind": "event", "body": "", "ts": 1,
                "ev": {"op": "room.msg", "room": "r1", "n": 1, "iv": "AAAA", "ct": "AAAA"}}).as_object().unwrap())
            .unwrap();
        let s = kiwi_proto::crypto::seal(key, "ROOM", &Value::Object(p), false).unwrap();
        json!({"seq": seq, "ts": 1000 + seq, "iv": s.iv, "ct": s.ct})
    }

    fn signed(id: &Identity, key: &str, seq: i64, more: Value) -> Value {
        let mut p = json!({"v": 1, "id": format!("m{seq}"), "from": id.name, "kind": "msg", "body": "x", "ts": 1});
        p.as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        let p = id.sign(p.as_object().unwrap()).unwrap();
        let s = kiwi_proto::crypto::seal(key, "ROOM", &Value::Object(p), false).unwrap();
        json!({"seq": seq, "ts": 1000 + seq, "iv": s.iv, "ct": s.ct})
    }

    fn event(id: &Identity, key: &str, seq: i64, ev: Value) -> Value {
        signed(id, key, seq, json!({"kind": "event", "ev": ev}))
    }

    async fn decided(letter_at_the_start: bool) -> Trimmed {
        let ash = Identity::generate("ash");
        let wren = Identity::generate("wren");
        let key = kiwi_proto::crypto::new_channel_key();
        let envs = (1..=SENT)
            .filter(|seq| *seq != LOST)
            .map(|seq| match seq {
                EARLY_LETTER if letter_at_the_start => sealed_letter(&ash, &key, seq),
                _ => decided_line(&ash, &wren, &key, seq),
            })
            .collect();
        let read = read_from(ash, wren, key, envs).await;
        let trimmed = read.view.messages.iter().all(|m| m.seq > 500);
        assert_eq!(trimmed, !letter_at_the_start);
        read
    }

    fn decided_line(ash: &Identity, wren: &Identity, key: &str, seq: i64) -> Value {
        match seq {
            HELD_LETTER => sealed_letter(ash, key, seq),
            QUESTION | OPEN => signed(
                wren,
                key,
                seq,
                json!({"kind": "ask", "esc": true, "body": "which way?", "to": ["ash"], "choices": ["left", "right"]}),
            ),
            ANSWER => signed(
                ash,
                key,
                seq,
                json!({"body": "left", "to": ["wren"], "re": [QUESTION]}),
            ),
            13 => event(
                wren,
                key,
                seq,
                json!({"op": "spec.set", "ask": SPEC_HEAD, "text": "the plan in full"}),
            ),
            14 => event(
                ash,
                key,
                seq,
                json!({"op": "spec.approve", "ask": SPEC_HEAD, "v": 13}),
            ),
            25 => event(ash, key, seq, json!({"op": "msg.delete", "seq": REMOVED})),
            _ => envelope(ash, key, seq, &format!("said {seq}")),
        }
    }

    async fn read_from(ash: Identity, wren: Identity, key: String, envs: Vec<Value>) -> Trimmed {
        let members = json!([record(&ash, &key, &ash), record(&ash, &key, &wren)]);
        let (url, server) = relay_with(envs, members).await;
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("kiwi.db")).unwrap();
        let access = Access {
            relay: url,
            room: "ROOM".into(),
            owner_pk: ash.pk.clone(),
            epoch: 0,
            keys: json!({"0": key}).as_object().cloned().unwrap(),
            id: wren,
        };
        let mut session = Session::without_key_file("ch", dir.path().to_path_buf(), access);
        let view = session.state(&store, 5_000).await.unwrap();
        Trimmed {
            session,
            store,
            view,
            server,
            _dir: dir,
        }
    }

    #[tokio::test]
    async fn a_trimmed_answer_opens_with_its_question_options_person_and_time() {
        let mut t = decided(false).await;
        let View { messages, state } = &t.view;
        let said = t
            .session
            .message(ANSWER, messages, state)
            .await
            .unwrap()
            .unwrap();
        assert_eq!((said.from.as_str(), said.rts), ("ash", Some(1000 + ANSWER)));
        let thread = t.session.with_thread(&said, messages, state).await;
        let text = kiwi_core::shown::format_shown(
            &said,
            &thread.messages,
            state,
            &[],
            Some("wren"),
            false,
            &Default::default(),
        );
        for part in ["ash", "left", "which way?"] {
            assert!(text.contains(part), "{part}: {text}");
        }
        let asked = t
            .session
            .message(QUESTION, messages, state)
            .await
            .unwrap()
            .unwrap();
        let text = kiwi_core::shown::format_shown(
            &asked,
            &[],
            state,
            &[],
            Some("wren"),
            false,
            &Default::default(),
        );
        assert!(text.contains("[options: left | right]"), "{text}");
        t.server.abort();
    }

    #[tokio::test]
    async fn an_approved_spec_and_an_open_question_outlive_the_trimming() {
        let t = decided(false).await;
        let state = &t.view.state;
        let spec = state.specs.get(&SPEC_HEAD).unwrap();
        assert_eq!(spec.text, "the plan in full");
        assert!(spec.approved.is_some(), "{:?}", state.rejected);
        assert_eq!(spec.approved.as_ref().unwrap().by, "ash");
        let open: Vec<i64> = state.open_asks.iter().map(|a| a.seq).collect();
        assert!(open.contains(&OPEN), "{open:?}");
        assert!(!open.contains(&QUESTION), "{open:?}");
        t.server.abort();
    }

    #[tokio::test]
    async fn a_removed_message_stays_removed_when_read_back() {
        for letter_at_the_start in [false, true] {
            let mut t = decided(letter_at_the_start).await;
            let View { messages, state } = &t.view;
            let found = t.session.message(REMOVED, messages, state).await.unwrap();
            let mut stored = found.unwrap();
            stored
                .rest
                .insert("imgs".into(), json!([{"name": "a.png"}]));
            let said = as_kept(stored, state);
            assert_eq!(said.body, "[deleted]");
            assert!(!said.rest.contains_key("imgs"));
            t.server.abort();
        }
    }

    #[tokio::test]
    async fn a_message_removed_before_it_was_read_is_handed_on_without_its_words() {
        let ash = Identity::generate("ash");
        let wren = Identity::generate("wren");
        let key = kiwi_proto::crypto::new_channel_key();
        let edit = |seq: i64, of: i64, body: &str| {
            let ev = json!({"op": "msg.edit", "seq": of, "body": body});
            signed(
                &ash,
                &key,
                seq,
                json!({"kind": "event", "to": ["wren"], "ev": ev}),
            )
        };
        let envs = vec![
            envelope(&ash, &key, 1, "@wren hello"),
            signed(
                &ash,
                &key,
                2,
                json!({"body": "said by mistake", "to": ["wren"], "imgs": [{"name": "mistake.png", "mime": "image/png", "data": "QUJD"}]}),
            ),
            edit(3, 2, "said by mistake, twice"),
            event(&ash, &key, 4, json!({"op": "msg.delete", "seq": 2})),
            edit(5, 1, "@wren better words"),
        ];
        let members = json!([record(&ash, &key, &ash), record(&ash, &key, &wren)]);
        let (url, server) = relay_with(envs, members).await;
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("kiwi.db")).unwrap();
        let access = Access {
            relay: url,
            room: "ROOM".into(),
            owner_pk: ash.pk.clone(),
            epoch: 0,
            keys: json!({"0": key}).as_object().cloned().unwrap(),
            id: wren,
        };
        let mut session = Session::without_key_file("ch", dir.path().to_path_buf(), access);
        store.cursor_write(dir.path(), "ch", "wren", 0).unwrap();
        let unread = session
            .unread(&store, 5_000, &Default::default())
            .await
            .unwrap();
        let hook = |seq: i64| {
            let m = unread.messages.iter().find(|m| m.seq == seq).unwrap();
            let to = kiwi_core::request::Reader {
                state: &unread.state,
                me: "wren",
                now: 5_000,
                mc: "kiwi",
            };
            kiwi_core::hook_text::answer::message_unread(m, &[], &to, 6_000).line
        };
        for seq in [2, 3] {
            assert!(hook(seq).contains("[deleted]"), "{}", hook(seq));
            assert!(!hook(seq).contains("mistake"), "{}", hook(seq));
        }
        assert!(hook(5).contains("better words"), "{}", hook(5));
        server.abort();
    }

    #[tokio::test]
    async fn every_message_that_cannot_be_shown_is_refused_in_the_same_words() {
        for letter_at_the_start in [false, true] {
            let mut t = decided(letter_at_the_start).await;
            let mut said = BTreeSet::new();
            let early = letter_at_the_start.then_some(EARLY_LETTER);
            for seq in early.into_iter().chain([HELD_LETTER, LOST, SENT + 50]) {
                let e = t
                    .session
                    .reply_placed(&t.store, seq, "hello", "msg", SendOptions::default())
                    .await
                    .err()
                    .unwrap();
                said.insert(e.text().replace(&format!("#{seq} "), "#N "));
            }
            assert_eq!(said, BTreeSet::from([not_shown(0).replace("#0 ", "#N ")]));
            t.server.abort();
        }
    }
}
