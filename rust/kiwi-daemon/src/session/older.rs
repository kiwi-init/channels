use super::history;
use super::relay_api::Refusal;
use super::state::Session;
use kiwi_core::ChannelState;
use kiwi_core::wire::{Message, ignored};
use std::collections::{BTreeMap, BTreeSet};

const THREAD_GAP: i64 = 250;

pub struct Earlier {
    pub messages: Vec<Message>,
    pub stopped: Option<Refusal>,
}

struct Fetched {
    messages: Vec<Message>,
    empty: bool,
}

pub fn not_shown(seq: i64) -> String {
    format!(
        "#{seq} can't be shown here: it isn't sent yet, is no longer stored, isn't for you, or its signature doesn't check out"
    )
}

pub fn as_kept(mut said: Message, state: &ChannelState) -> Message {
    if state.deleted.contains_key(&said.seq) {
        said.body = "[deleted]".to_owned();
        for k in ["imgs", "files", "block"] {
            said.rest.remove(k);
        }
    }
    said
}

fn runs_of(missing: &BTreeSet<i64>) -> Vec<(i64, i64)> {
    let mut runs: Vec<(i64, i64)> = Vec::new();
    for &seq in missing {
        match runs.last_mut() {
            Some((_, last)) if seq - *last <= THREAD_GAP => *last = seq,
            _ => runs.push((seq, seq)),
        }
    }
    runs
}

impl Session {
    fn may_show(&self, state: &ChannelState, m: &Message) -> bool {
        match state.trust.get(&m.seq).copied() {
            Some(t) => !ignored(Some(t)),
            None => m.sig_ok && self.signed_by_member(m),
        }
    }

    async fn fetch(
        &mut self,
        state: &ChannelState,
        since: i64,
        through: i64,
    ) -> Result<Fetched, Refusal> {
        let now = crate::store::now_ms();
        let page = history::range(&mut self.access, since, through, now).await?;
        let read: Vec<Message> = page
            .opened
            .iter()
            .filter_map(|o| self.reader.message(o))
            .collect();
        Ok(Fetched {
            messages: read
                .into_iter()
                .filter(|m| self.may_show(state, m))
                .collect(),
            empty: page.first.is_none(),
        })
    }

    pub async fn message(
        &mut self,
        seq: i64,
        messages: &[Message],
        state: &ChannelState,
    ) -> Result<Option<Message>, Refusal> {
        if let Some(held) = messages.iter().find(|m| m.seq == seq) {
            return Ok(Some(held.clone()));
        }
        if seq < 1 || self.base.as_ref().is_none_or(|b| seq > b.n) {
            return Ok(None);
        }
        let found = self.fetch(state, seq - 1, seq).await?.messages;
        Ok(found.into_iter().find(|m| m.seq == seq))
    }

    pub async fn with_thread(
        &mut self,
        said: &Message,
        messages: &[Message],
        state: &ChannelState,
    ) -> Earlier {
        let mut known: BTreeMap<i64, Message> =
            messages.iter().map(|m| (m.seq, m.clone())).collect();
        known.insert(said.seq, said.clone());
        let through = self.base.as_ref().map_or(0, |b| b.n);
        let root = state.thread_of.get(&said.seq).copied().unwrap_or(said.seq);
        let missing: BTreeSet<i64> = state
            .thread_of
            .iter()
            .filter(|(_, r)| **r == root)
            .map(|(seq, _)| *seq)
            .chain(said.re.iter().flatten().copied())
            .chain([root])
            .filter(|seq| (1..=through).contains(seq) && !known.contains_key(seq))
            .collect();
        let mut stopped = None;
        for (first, last) in runs_of(&missing) {
            match self.fetch(state, first - 1, last).await {
                Ok(got) => known.extend(
                    got.messages
                        .into_iter()
                        .filter(|m| missing.contains(&m.seq))
                        .map(|m| (m.seq, m)),
                ),
                Err(e) => {
                    stopped = Some(e);
                    break;
                }
            }
        }
        Earlier {
            messages: known.into_values().collect(),
            stopped,
        }
    }

    pub async fn earlier(
        &mut self,
        held: Vec<Message>,
        state: &ChannelState,
        n: usize,
        floor: i64,
        shown: &(dyn Fn(&Message) -> bool + Sync),
    ) -> Earlier {
        let through = self.base.as_ref().map_or(0, |b| b.n);
        let mut known: BTreeMap<i64, Message> = held.into_iter().map(|m| (m.seq, m)).collect();
        let mut first = through + 1;
        let mut seen = known.range(first..).filter(|(_, m)| shown(m)).count();
        let mut step = 0;
        let mut stopped = None;
        while first > floor + 1 && seen < n {
            let wanted = i64::try_from(n - seen).unwrap_or(i64::MAX);
            step = wanted
                .max(step * 2)
                .min(history::PAGE_LIMIT)
                .min(first - 1 - floor);
            let since = first - 1 - step;
            match self.fetch(state, since, first - 1).await {
                Ok(got) if got.empty => break,
                Ok(got) => known.extend(got.messages.into_iter().map(|m| (m.seq, m))),
                Err(e) => {
                    stopped = Some(e);
                    break;
                }
            }
            seen += known
                .range(since + 1..first)
                .filter(|(_, m)| shown(m))
                .count();
            first = since + 1;
        }
        Earlier {
            messages: known.into_values().collect(),
            stopped,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::history::Access;
    use super::super::post::EscalateAsk;
    use super::super::state::View;
    use super::super::state::tests::{envelope, record, relay_with, reply};
    use super::*;
    use crate::store::Store;
    use kiwi_core::send::SendOptions;
    use kiwi_core::wire::Trust;
    use kiwi_proto::Identity;
    use serde_json::{Value, json};

    const SENT: i64 = 850;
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

    async fn trimmed() -> Trimmed {
        let ash = Identity::generate("ash");
        let wren = Identity::generate("wren");
        let key = kiwi_proto::crypto::new_channel_key();
        let envs = (1..=SENT)
            .map(|seq| match seq {
                5 => reply(&ash, &key, seq, "an early answer", 3),
                7 => sealed_letter(&ash, &key, seq),
                _ => envelope(&ash, &key, seq, &format!("said {seq}")),
            })
            .collect();
        trimmed_from(ash, wren, key, envs).await
    }

    async fn decided() -> Trimmed {
        let ash = Identity::generate("ash");
        let wren = Identity::generate("wren");
        let key = kiwi_proto::crypto::new_channel_key();
        let envs = (1..=SENT)
            .filter(|seq| *seq != LOST)
            .map(|seq| decided_line(&ash, &wren, &key, seq))
            .collect();
        trimmed_from(ash, wren, key, envs).await
    }

    fn decided_line(ash: &Identity, wren: &Identity, key: &str, seq: i64) -> Value {
        match seq {
            7 | HELD_LETTER => sealed_letter(ash, key, seq),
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

    async fn trimmed_from(ash: Identity, wren: Identity, key: String, envs: Vec<Value>) -> Trimmed {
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
        let mut session = Session::new("ch", dir.path().to_path_buf(), access);
        let view = session.state(&store, 5_000).await.unwrap();
        assert!(view.messages.iter().all(|m| m.seq > 500));
        Trimmed {
            session,
            store,
            view,
            server,
            _dir: dir,
        }
    }

    fn seqs(ms: &[Message]) -> Vec<i64> {
        ms.iter().map(|m| m.seq).collect()
    }

    #[tokio::test]
    async fn a_trimmed_message_is_shown_with_its_thread_and_answered() {
        let mut t = trimmed().await;
        let View { messages, state } = &t.view;
        let said = t
            .session
            .message(5, messages, state)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(said.body, "an early answer");
        let thread = t.session.with_thread(&said, messages, state).await;
        assert!(thread.stopped.is_none());
        assert_eq!(seqs(&thread.messages)[..2], [3, 5]);
        assert!(
            t.session
                .message(SENT + 50, messages, state)
                .await
                .unwrap()
                .is_none()
        );

        let placed = t
            .session
            .reply_placed(&t.store, 5, "still true", "msg", SendOptions::default())
            .await
            .unwrap();
        let asked = t
            .session
            .escalate(&t.store, "is it?", Some(5), EscalateAsk::default())
            .await
            .unwrap();
        t.session.look_again();
        let now = t.session.state(&t.store, 6_000).await.unwrap();
        for seq in [placed.seq, asked.seq] {
            let sent = now.messages.iter().find(|m| m.seq == seq).unwrap();
            assert_eq!(sent.re.as_deref(), Some(&[5][..]));
        }
        t.server.abort();
    }

    #[tokio::test]
    async fn a_trimmed_message_this_seat_may_not_read_stays_hidden() {
        let mut t = trimmed().await;
        let View { messages, state } = &mut t.view;
        state.trust.insert(8, Trust::Refused);
        for seq in [7, 8] {
            let found = t.session.message(seq, messages, state).await.unwrap();
            assert!(found.is_none());
        }
        let all = t
            .session
            .earlier(messages.clone(), state, 10_000, 0, &|_| true)
            .await;
        let shown = seqs(&all.messages);
        assert_eq!(shown[..7], [1, 2, 3, 4, 5, 6, 9]);

        let forgotten = ChannelState::default();
        let found = t.session.message(9, messages, &forgotten).await.unwrap();
        let mut forged = found.unwrap();
        assert!(t.session.may_show(&forgotten, &forged));
        forged.pk = Some(Identity::generate("ash").pk);
        assert!(!t.session.may_show(&forgotten, &forged));
        t.server.abort();
    }

    #[tokio::test]
    async fn a_trimmed_answer_opens_with_its_question_options_person_and_time() {
        let mut t = decided().await;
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
        assert_eq!(asked.choices.unwrap(), ["left", "right"]);
        t.server.abort();
    }

    #[tokio::test]
    async fn an_approved_spec_and_an_open_question_outlive_the_trimming() {
        let t = decided().await;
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
        let mut t = decided().await;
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

    #[tokio::test]
    async fn every_message_that_cannot_be_shown_is_refused_in_the_same_words() {
        let mut t = decided().await;
        let mut said = BTreeSet::new();
        for seq in [7, HELD_LETTER, LOST, SENT + 50] {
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

    #[tokio::test]
    async fn the_log_reaches_back_past_the_cut() {
        let mut t = trimmed().await;
        let View { messages, state } = &t.view;
        let last = t
            .session
            .earlier(messages.clone(), state, 600, 0, &|_| true)
            .await;
        let shown = seqs(&last.messages);
        assert_eq!(
            shown[shown.len() - 600..],
            (SENT - 599..=SENT).collect::<Vec<_>>()
        );
        let one = t
            .session
            .earlier(messages.clone(), state, 30, 0, &|m| m.body == "said 2")
            .await;
        assert!(one.messages.iter().any(|m| m.seq == 2));
        let floored = t
            .session
            .earlier(messages.clone(), state, 10_000, 400, &|_| true)
            .await;
        assert_eq!(seqs(&floored.messages).first(), Some(&401));
        t.server.abort();
    }

    #[tokio::test]
    async fn an_unreachable_relay_is_said_not_a_missing_message() {
        let mut t = trimmed().await;
        t.server.abort();
        let _ = (&mut t.server).await;
        let View { messages, state } = &t.view;
        let refused = t.session.message(5, messages, state).await.unwrap_err();
        assert!(refused.text().starts_with("couldn't reach "));
        let read = t
            .session
            .earlier(messages.clone(), state, 600, 0, &|_| true)
            .await;
        assert_eq!(seqs(&read.messages), seqs(messages));
        assert!(matches!(read.stopped, Some(Refusal::Unreachable(_))));
    }

    #[test]
    fn close_gaps_are_read_in_one_run() {
        let missing = BTreeSet::from([3, 5, 200, 900]);
        assert_eq!(runs_of(&missing), [(3, 200), (900, 900)]);
    }
}
