use super::history;
use super::relay_api::Refusal;
use super::state::Session;
use crate::store::Store;
use kiwi_core::ChannelState;
use kiwi_core::agent_state::{Delivery, wants};
use kiwi_core::wire::{Message, ignored};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Default)]
pub(super) struct Behind {
    whole_from: Option<i64>,
    for_me_from: Option<i64>,
    for_me_held: Option<i64>,
    gone_to: i64,
}

pub(super) struct CaughtUp {
    pub messages: Vec<Message>,
    pub held: Option<i64>,
    pub gone: Option<(i64, i64)>,
    pub told: bool,
}

pub(super) fn only_for_me(d: &Delivery) -> bool {
    *d == Delivery {
        for_me: true,
        ..Default::default()
    }
}

pub fn gone_note((first, last): (i64, i64)) -> String {
    let which = match first == last {
        true => format!("Message #{first} was"),
        false => format!("Messages #{first} to #{last} were"),
    };
    format!("{which} dropped by the relay before you read them, so they can't be shown.")
}

impl Behind {
    fn whole_from(&self, base_n: i64) -> i64 {
        self.whole_from.unwrap_or(base_n).min(base_n)
    }

    pub(super) fn trimmed(&mut self, base_n: i64, read_to: i64, dropped: Option<i64>) {
        self.whole_from = Some(self.whole_from(base_n).max(read_to));
        if let Some(seq) = dropped {
            self.whole_from = self.whole_from.max(Some(seq));
            self.for_me_from = None;
            self.for_me_held = None;
        }
    }
}

impl Session {
    pub(super) async fn catch_up(
        &mut self,
        store: &Store,
        mut messages: Vec<Message>,
        state: &ChannelState,
        since: i64,
        d: &Delivery,
        now: i64,
    ) -> Result<CaughtUp, Refusal> {
        let me = self.me().to_string();
        let for_me = only_for_me(d);
        let told = match for_me {
            true => store.told_read(&self.access.room, &me).unwrap_or(0),
            false => 0,
        };
        let from = since.max(told);
        let base_n = self.base.as_ref().map_or(0, |b| b.n);
        let whole = self.behind.whole_from(base_n);
        let covered = match for_me {
            true => whole.min(self.behind.for_me_from.unwrap_or(whole)),
            false => whole,
        };
        if from < covered {
            let seen = store
                .seen_read(&self.home, &self.alias, &me)
                .unwrap_or_default();
            let page = history::range(&mut self.access, from, covered, now).await?;
            let first = page.first.unwrap_or(covered + 1);
            if first > from + 1 {
                self.behind.gone_to = self.behind.gone_to.max(first - 1);
            }
            let opened: Vec<Message> = page
                .opened
                .iter()
                .filter_map(|o| self.reader.message(o))
                .collect();
            let mut read: Vec<Message> = opened
                .into_iter()
                .filter(|m| !seen.contains(&m.seq) && self.shown_by(state, m))
                .collect();
            if for_me {
                let all = Delivery::default();
                let (mine, others): (Vec<_>, Vec<_>) = read
                    .into_iter()
                    .partition(|m| wants(&me, m, Some(state), d));
                self.behind.for_me_held = others
                    .iter()
                    .find(|m| wants(&me, m, Some(state), &all))
                    .map(|m| m.seq)
                    .or(self.behind.for_me_held);
                self.behind.for_me_from = Some(from);
                read = mine;
            } else {
                self.behind.whole_from = Some(from);
            }
            messages = self.hold_older(read, messages);
        } else if base_n == 0
            && self.partial()
            && let Some(first) = messages.first()
        {
            self.behind.gone_to = self.behind.gone_to.max(first.seq - 1);
        }
        let held = match for_me && whole > since {
            true if told > since => Some(since + 1),
            true => self.behind.for_me_held.filter(|h| *h > since),
            false => None,
        };
        let gone_to = self.behind.gone_to;
        Ok(CaughtUp {
            messages,
            held,
            gone: (gone_to > from).then_some((from + 1, gone_to)),
            told: for_me && base_n > from,
        })
    }

    fn shown_by(&self, state: &ChannelState, m: &Message) -> bool {
        match state.trust.get(&m.seq).copied() {
            Some(t) => !ignored(Some(t)),
            None => m.sig_ok && self.signed_by_member(m),
        }
    }

    fn hold_older(&mut self, older: Vec<Message>, held: Vec<Message>) -> Vec<Message> {
        if older.is_empty() {
            return held;
        }
        let known: BTreeSet<i64> = held.iter().map(|m| m.seq).collect();
        let all: BTreeMap<i64, Message> = older
            .into_iter()
            .filter(|m| !known.contains(&m.seq))
            .chain(held.iter().cloned())
            .map(|m| (m.seq, m))
            .collect();
        let all: Vec<Message> = all.into_values().collect();
        self.hold(all.clone());
        all
    }
}

#[cfg(test)]
mod tests {
    use super::super::history::Access;
    use super::super::state::Unread;
    use super::super::state::tests::{envelope, record, relay_with};
    use super::*;
    use kiwi_proto::Identity;
    use serde_json::{Value, json};
    use std::path::Path;

    struct Channel {
        ash: Identity,
        wren: Identity,
        crow: Identity,
        key: String,
        store: Store,
        dir: tempfile::TempDir,
    }

    impl Channel {
        fn new() -> Channel {
            let dir = tempfile::tempdir().unwrap();
            Channel {
                ash: Identity::generate("ash"),
                wren: Identity::generate("wren"),
                crow: Identity::generate("crow"),
                key: kiwi_proto::crypto::new_channel_key(),
                store: Store::open(&dir.path().join("kiwi.db")).unwrap(),
                dir,
            }
        }

        fn home(&self) -> &Path {
            self.dir.path()
        }

        async fn relay(
            &self,
            from: i64,
            sent: i64,
            to_wren: &[i64],
        ) -> (String, tokio::task::JoinHandle<()>) {
            let envs: Vec<Value> = (from..=sent)
                .map(|seq| {
                    let body = match to_wren.contains(&seq) {
                        true => format!("@wren look {seq}"),
                        false => format!("said {seq}"),
                    };
                    envelope(&self.ash, &self.key, seq, &body)
                })
                .collect();
            let members = json!([
                record(&self.ash, &self.key, &self.ash),
                record(&self.ash, &self.key, &self.wren),
                record(&self.ash, &self.key, &self.crow)
            ]);
            relay_with(envs, members).await
        }

        fn session(&self, who: &Identity, relay: &str) -> Session {
            let access = Access {
                relay: relay.into(),
                room: "ROOM".into(),
                owner_pk: self.ash.pk.clone(),
                epoch: 0,
                keys: json!({"0": self.key}).as_object().cloned().unwrap(),
                id: who.clone(),
            };
            Session::new("ch", self.home().to_path_buf(), access)
        }

        fn cursor(&self, who: &Identity) -> Option<i64> {
            self.store
                .cursor_read(self.home(), "ch", &who.name)
                .unwrap()
        }

        fn read_to(&self, who: &Identity, seq: i64) {
            self.store
                .cursor_write(self.home(), "ch", &who.name, seq)
                .unwrap();
        }
    }

    fn for_me() -> Delivery {
        Delivery {
            for_me: true,
            ..Default::default()
        }
    }

    fn seqs(u: &Unread) -> Vec<i64> {
        u.messages.iter().map(|m| m.seq).collect()
    }

    async fn unread(s: &mut Session, store: &Store) -> Vec<i64> {
        s.look_again();
        seqs(&s.unread(store, 5_000, &for_me()).await.unwrap())
    }

    #[tokio::test]
    async fn a_message_another_agent_trimmed_is_still_unread() {
        let ch = Channel::new();
        ch.read_to(&ch.wren, 10);
        ch.read_to(&ch.crow, 10);
        let (early, first) = ch.relay(1, 11, &[11]).await;
        ch.session(&ch.crow, &early)
            .state(&ch.store, 5_000)
            .await
            .unwrap();
        first.abort();
        let (url, server) = ch.relay(1, 850, &[11]).await;
        ch.session(&ch.crow, &url)
            .state(&ch.store, 5_000)
            .await
            .unwrap();
        assert!(ch.store.base_read(ch.home(), "ROOM").unwrap().is_some());
        let mut wren = ch.session(&ch.wren, &url);
        assert_eq!(unread(&mut wren, &ch.store).await, [11]);
        server.abort();
    }

    #[tokio::test]
    async fn a_restart_between_the_message_and_the_look_loses_nothing() {
        let ch = Channel::new();
        ch.read_to(&ch.wren, 10);
        let (url, server) = ch.relay(1, 850, &[11, 700]).await;
        let mut before = ch.session(&ch.wren, &url);
        assert_eq!(unread(&mut before, &ch.store).await, [11, 700]);
        drop(before);
        let mut after = ch.session(&ch.wren, &url);
        assert_eq!(unread(&mut after, &ch.store).await, [11, 700]);
        server.abort();
    }

    #[tokio::test]
    async fn a_look_for_me_reads_the_old_stretch_once_and_a_full_one_still_finds_it() {
        let ch = Channel::new();
        ch.read_to(&ch.wren, 10);
        let (url, server) = ch.relay(1, 850, &[20, 700]).await;
        ch.session(&ch.crow, &url)
            .state(&ch.store, 5_000)
            .await
            .unwrap();
        let mut first = ch.session(&ch.wren, &url);
        let u = first.unread(&ch.store, 5_000, &for_me()).await.unwrap();
        assert_eq!(seqs(&u), [20, 700]);
        first.commit(&ch.store, &u, None).await;
        assert_eq!(ch.cursor(&ch.wren), Some(10));
        assert!(unread(&mut first, &ch.store).await.is_empty());

        let mut again = ch.session(&ch.wren, &url);
        assert!(unread(&mut again, &ch.store).await.is_empty());
        assert_eq!(again.behind.for_me_from, None);
        let full = again
            .unread(&ch.store, 5_000, &Delivery::default())
            .await
            .unwrap();
        let expected: Vec<i64> = (11..=850).filter(|s| ![20, 700].contains(s)).collect();
        assert_eq!(seqs(&full), expected);
        again.commit(&ch.store, &full, None).await;
        assert_eq!(ch.cursor(&ch.wren), Some(850));
        server.abort();
    }

    #[tokio::test]
    async fn messages_for_me_shown_in_part_come_again_after_a_restart() {
        let ch = Channel::new();
        ch.read_to(&ch.wren, 10);
        let (url, server) = ch.relay(1, 850, &[20, 30, 700]).await;
        ch.session(&ch.crow, &url)
            .state(&ch.store, 5_000)
            .await
            .unwrap();
        let mut first = ch.session(&ch.wren, &url);
        let u = first.unread(&ch.store, 5_000, &for_me()).await.unwrap();
        first.commit(&ch.store, &u, Some(20)).await;
        assert_eq!(unread(&mut first, &ch.store).await, [30, 700]);
        let mut again = ch.session(&ch.wren, &url);
        assert_eq!(unread(&mut again, &ch.store).await, [30, 700]);
        server.abort();
    }

    #[tokio::test]
    async fn what_the_relay_dropped_is_said_once() {
        let ch = Channel::new();
        ch.read_to(&ch.wren, 10);
        let (whole, first) = ch.relay(1, 850, &[700]).await;
        ch.session(&ch.crow, &whole)
            .state(&ch.store, 5_000)
            .await
            .unwrap();
        first.abort();
        let (url, server) = ch.relay(41, 850, &[700]).await;
        let mut wren = ch.session(&ch.wren, &url);
        let u = wren
            .unread(&ch.store, 5_000, &Delivery::default())
            .await
            .unwrap();
        assert_eq!(u.gone, Some((11, 40)));
        assert_eq!(
            gone_note((11, 40)),
            "Messages #11 to #40 were dropped by the relay before you read them, so they can't be shown."
        );
        let told = crate::hooks::answer::unread_text(
            &mut wren,
            &ch.store,
            "kiwi",
            1_000_000,
            &Delivery::default(),
            5_000,
            None,
        )
        .await
        .unwrap();
        assert!(told.text.starts_with("Messages #11 to #40 were dropped"));
        assert_eq!(told.messages, 810);
        let u = wren
            .unread(&ch.store, 5_000, &Delivery::default())
            .await
            .unwrap();
        assert_eq!(u.gone, None);
        assert!(u.messages.is_empty());
        server.abort();
    }

    #[tokio::test]
    async fn an_unreachable_relay_marks_nothing_read() {
        let ch = Channel::new();
        ch.read_to(&ch.wren, 10);
        let (url, server) = ch.relay(1, 850, &[11]).await;
        let mut wren = ch.session(&ch.wren, &url);
        let view = wren.state(&ch.store, 5_000).await.unwrap();
        wren.behind = Behind::default();
        server.abort();
        let _ = server.await;
        let missed = wren
            .catch_up(&ch.store, view.messages, &view.state, 10, &for_me(), 5_000)
            .await;
        assert!(missed.is_err());
        assert_eq!(ch.cursor(&ch.wren), Some(10));
        assert_eq!(ch.store.told_read("ROOM", "wren").unwrap(), 0);
    }
}
