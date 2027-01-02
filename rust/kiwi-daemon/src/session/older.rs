use super::history;
use super::relay_api::Refusal;
use super::state::Session;
use kiwi_core::ChannelState;
use kiwi_core::request::{linked_seqs, start_seqs, word_seqs};
use kiwi_core::state::Task;
use kiwi_core::state::older_edits::{missed_edit, unpack_edits};
use kiwi_core::wire::{Message, ignored};
use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

const THREAD_GAP: i64 = 250;
const START: Duration = Duration::from_secs(1);

pub struct Earlier {
    pub messages: Vec<Message>,
    pub stopped: Option<Refusal>,
}

struct Fetched {
    messages: Vec<Message>,
    empty: bool,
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
            .filter_map(|o| self.reader.older(o))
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
        let root = state.thread_of.get(&said.seq).copied().unwrap_or(said.seq);
        let missing: BTreeSet<i64> = state
            .thread_of
            .iter()
            .filter(|(_, r)| **r == root)
            .map(|(seq, _)| *seq)
            .chain(said.re.iter().flatten().copied())
            .chain([root])
            .collect();
        let mut edited = missing.clone();
        edited.insert(said.seq);
        let got = self.held_or_fetched(missing, known, state).await;
        Earlier {
            messages: self.edits_for(edited, got.messages, state).await,
            stopped: got.stopped,
        }
    }

    pub async fn edits_for(
        &mut self,
        seqs: impl IntoIterator<Item = i64>,
        messages: Vec<Message>,
        state: &ChannelState,
    ) -> Vec<Message> {
        let edits: BTreeSet<i64> = seqs
            .into_iter()
            .filter_map(|seq| missed_edit(state, seq))
            .collect();
        if edits.is_empty() {
            return messages;
        }
        let known = messages.into_iter().map(|m| (m.seq, m)).collect();
        self.held_or_fetched(edits, known, state).await.messages
    }

    pub fn edits_unknown(&self) -> bool {
        self.base
            .as_ref()
            .is_some_and(|b| unpack_edits(b.older_edits.as_ref()).is_none())
    }

    async fn held_or_fetched(
        &mut self,
        seqs: BTreeSet<i64>,
        mut known: BTreeMap<i64, Message>,
        state: &ChannelState,
    ) -> Earlier {
        let through = self.base.as_ref().map_or(0, |b| b.n);
        let missing: BTreeSet<i64> = seqs
            .into_iter()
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

    pub async fn words_for(
        &mut self,
        task: &Task,
        messages: &[Message],
        state: &ChannelState,
    ) -> Vec<Message> {
        let words = word_seqs(state, task);
        let seqs: BTreeSet<i64> = words.request.into_iter().chain(words.later).collect();
        let known = messages.iter().map(|m| (m.seq, m.clone())).collect();
        let got = self.held_or_fetched(seqs.clone(), known, state).await;
        self.edits_for(seqs, got.messages, state).await
    }

    pub async fn start_messages(
        &mut self,
        messages: &[Message],
        state: &ChannelState,
    ) -> Vec<Message> {
        let seqs = start_seqs(state, self.me()).into_iter().collect();
        self.soon_at(seqs, messages, state).await
    }

    pub async fn linked_messages(
        &mut self,
        handed: &[Message],
        messages: &[Message],
        state: &ChannelState,
    ) -> Vec<Message> {
        let seqs = linked_seqs(state, self.me(), handed);
        match seqs.is_empty() {
            true => Vec::new(),
            false => self.soon_at(seqs, messages, state).await,
        }
    }

    async fn soon_at(
        &mut self,
        seqs: BTreeSet<i64>,
        messages: &[Message],
        state: &ChannelState,
    ) -> Vec<Message> {
        let known = messages.iter().map(|m| (m.seq, m.clone())).collect();
        let by = tokio::time::Instant::now() + START;
        let fetch = self.held_or_fetched(seqs.clone(), known, state);
        let Ok(got) = tokio::time::timeout_at(by, fetch).await else {
            return messages.to_vec();
        };
        let words = got.messages.clone();
        let fetch = self.edits_for(seqs, got.messages, state);
        tokio::time::timeout_at(by, fetch).await.unwrap_or(words)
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
    use super::super::tasks::TaskAddOpts;
    use super::*;
    use crate::store::Store;
    use kiwi_core::send::SendOptions;
    use kiwi_core::state::older_edits::{MISSED_EDIT, edits_among};
    use kiwi_core::wire::Trust;
    use kiwi_proto::Identity;
    use serde_json::{Value, json};

    const SENT: i64 = 850;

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

    fn edited(id: &Identity, key: &str, seq: i64, line: i64, body: &str) -> Value {
        let p = id
            .sign(json!({"v": 1, "id": format!("m{seq}"), "from": id.name, "kind": "event", "body": "", "ts": 1,
                "ev": {"op": "msg.edit", "seq": line, "body": body}}).as_object().unwrap())
            .unwrap();
        let s = kiwi_proto::crypto::seal(key, "ROOM", &Value::Object(p), false).unwrap();
        json!({"seq": seq, "ts": 1000 + seq, "iv": s.iv, "ct": s.ct})
    }

    async fn trimmed() -> Trimmed {
        let ash = Identity::generate("ash");
        let wren = Identity::generate("wren");
        let key = kiwi_proto::crypto::new_channel_key();
        let members = json!([record(&ash, &key, &ash), record(&ash, &key, &wren)]);
        let mut envs: Vec<Value> = (1..=SENT)
            .map(|seq| match seq {
                5 => reply(&ash, &key, seq, "an early answer", 3),
                12 => edited(&ash, &key, seq, 11, "new words"),
                _ => envelope(&ash, &key, seq, &format!("said {seq}")),
            })
            .collect();
        let (url, unsealed) = relay_with(envs.clone(), members.clone()).await;
        envs[6] = sealed_letter(&ash, &key, 7);
        let (later, server) = relay_with(envs, members).await;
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
        assert!(view.messages.iter().all(|m| m.seq > 500));
        unsealed.abort();
        session.access.relay = later;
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
    async fn a_task_goes_under_an_old_ask_only_while_the_channel_still_knows_it() {
        let mut t = trimmed().await;
        let base = std::sync::Arc::make_mut(t.session.base.as_mut().unwrap());
        base.place_of.retain(|(seq, _)| *seq > base.n);
        base.thread_of.retain(|(seq, _)| *seq > base.n);
        base.ask_heads
            .as_mut()
            .unwrap()
            .retain(|h| ![7, 9].contains(&h.id));
        t.session.look_again();
        let now = t.session.state(&t.store, 6_000).await.unwrap().state;
        assert!(!now.place_of.contains_key(&3) && now.ask_heads.contains_key(&3));
        let under = |re| TaskAddOpts {
            re: Some(re),
            ..TaskAddOpts::default()
        };
        for (seq, why) in [
            (9, "#9 is too old to file a task under"),
            (7, "#7 can't be shown here"),
            (SENT + 500, "can't be shown here"),
        ] {
            let refused = t
                .session
                .task_add(&t.store, "nothing", under(seq))
                .await
                .unwrap_err()
                .text();
            assert!(refused.contains(why), "{refused}");
        }
        let task = t
            .session
            .task_add(&t.store, "an early task", under(3))
            .await
            .unwrap();
        t.session.look_again();
        let now = t.session.state(&t.store, 7_000).await.unwrap().state;
        assert_eq!(now.tasks[&task].ask, Some(3));
        t.server.abort();
    }

    #[tokio::test]
    async fn a_reply_the_main_chat_refuses_is_not_posted() {
        let ash = Identity::generate("ash");
        let wren = Identity::generate("wren");
        let key = kiwi_proto::crypto::new_channel_key();
        let members = json!([record(&ash, &key, &ash), record(&ash, &key, &wren)]);
        let said = |seq: i64, more: Value| {
            let mut p = json!({"v": 1, "id": format!("m{seq}"), "from": "ash", "kind": "msg", "body": "x", "ts": 1});
            p.as_object_mut()
                .unwrap()
                .extend(more.as_object().unwrap().clone());
            let p = ash.sign(p.as_object().unwrap()).unwrap();
            let s = kiwi_proto::crypto::seal(&key, "ROOM", &Value::Object(p), false).unwrap();
            json!({"seq": seq, "ts": 1000 + seq, "iv": s.iv, "ct": s.ct})
        };
        let envs = vec![
            said(
                1,
                json!({"kind": "event", "ev": {"op": "main.lead.set", "on": true}}),
            ),
            said(2, json!({"body": "how is it going?"})),
            said(
                3,
                json!({"kind": "event", "ev": {"op": "task.add", "title": "a task"}}),
            ),
            said(4, json!({"body": "and here?", "task": 3})),
        ];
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
        let mut session = Session::new("ch", dir.path().to_path_buf(), access);
        let sent = session
            .reply_placed(&store, 2, "well", "msg", SendOptions::default())
            .await;
        let Err(refused) = sent else {
            panic!("the reply went out")
        };
        let refused = refused.text();
        assert!(refused.contains("nothing was sent"), "{refused}");
        assert!(refused.contains("kiwi send --to @ash"), "{refused}");
        session.look_again();
        assert_eq!(session.state(&store, 6_000).await.unwrap().state.head, 4);
        let placed = session
            .reply_placed(&store, 4, "here too", "msg", SendOptions::default())
            .await
            .unwrap();
        session.look_again();
        let now = session.state(&store, 7_000).await.unwrap().state;
        assert!(!now.rejected.contains_key(&placed.seq));
        server.abort();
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
    async fn a_trimmed_request_is_fetched_for_its_task_and_a_closed_one_is_named_without_its_words()
    {
        let mut t = trimmed().await;
        let View { messages, state } = &mut t.view;
        let task = |id: i64, from: Value| -> Task {
            let mut v = json!({"id": id, "title": "t", "state": "doing", "owner": "wren",
                "createdBy": "ash", "createdAt": 1, "updatedAt": 1, "notes": [], "workedBy": [], "rounds": []});
            v.as_object_mut()
                .unwrap()
                .extend(from.as_object().cloned().unwrap());
            serde_json::from_value(v).unwrap()
        };
        let asked = task(901, json!({"ask": 5}));
        let closed = task(902, json!({"source": 7}));
        state.tasks.insert(901, asked.clone());
        state.tasks.insert(902, closed.clone());
        state.place_of.insert(901, kiwi_core::state::Place::Main);
        state.place_of.insert(902, kiwi_core::state::Place::Main);
        state.trust.shift_remove(&7);
        state.chat_by.shift_remove(&7);
        state.place_of.shift_remove(&7);
        let known = t.session.words_for(&asked, messages, state).await;
        let words = kiwi_core::request::task_words(state, &asked, "wren", &known);
        let lines = kiwi_core::request::request_lines(&words, state, "wren", 5_000, "kiwi");
        assert!(lines[0].starts_with("  request #5 by ash (human, owner), "));
        assert_eq!(lines[1], "  │ an early answer");

        let known = t.session.words_for(&closed, messages, state).await;
        let words = kiwi_core::request::task_words(state, &closed, "wren", &known);
        let lines = kiwi_core::request::request_lines(&words, state, "wren", 5_000, "kiwi");
        assert_eq!(
            lines,
            ["  request #7 can't be opened here (kiwi show 7 says why)"]
        );
        let started = t.session.start_messages(messages, state).await;
        assert!(started.iter().any(|m| m.seq == 5));
        assert!(started.iter().all(|m| m.seq != 7));
        t.server.abort();
    }

    #[tokio::test]
    async fn an_old_edit_is_fetched_with_its_line_and_said_when_it_cannot_be() {
        let mut t = trimmed().await;
        let View { messages, state } = &mut t.view;
        assert!(state.edits.shift_remove(&11).is_some());
        state.older_edits.insert(11, 12);
        let asked: Task = serde_json::from_value(
            json!({"id": 901, "title": "t", "state": "doing", "owner": "wren", "ask": 11,
            "createdBy": "ash", "createdAt": 1, "updatedAt": 1, "notes": [], "workedBy": [], "rounds": []}),
        )
        .unwrap();
        state.tasks.insert(901, asked.clone());
        state.place_of.insert(901, kiwi_core::state::Place::Main);
        let lines = |known: &[Message], state: &ChannelState| {
            let words = kiwi_core::request::task_words(state, &asked, "wren", known);
            kiwi_core::request::request_lines(&words, state, "wren", 5_000, "kiwi")
        };
        let said = t.session.message(11, messages, state).await.unwrap();
        let said = said.unwrap();
        assert_eq!(said.body, "said 11");

        let thread = t.session.with_thread(&said, messages, state).await;
        let read = edits_among(state, &thread.messages);
        assert_eq!(read[&11].body, "new words");
        for known in [
            t.session.words_for(&asked, messages, state).await,
            t.session.start_messages(messages, state).await,
        ] {
            let lines = lines(&known, state);
            assert!(lines[0].contains(", edited"), "{lines:?}");
            assert_eq!(lines[1], "  │ new words");
        }

        t.server.abort();
        let _ = (&mut t.server).await;
        let held = [vec![said], messages.clone()].concat();
        let known = t.session.edits_for([11], held, state).await;
        assert!(!edits_among(state, &known).contains_key(&11));
        let lines = lines(&known, state);
        assert!(lines[0].contains(MISSED_EDIT), "{lines:?}");
        assert_eq!(lines[1], "  │ said 11");

        assert!(!t.session.edits_unknown());
        std::sync::Arc::make_mut(t.session.base.as_mut().unwrap()).older_edits = None;
        assert!(t.session.edits_unknown());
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
