use super::cache::Change;
use super::history::{self, PAGE_LIMIT};
use super::state::Session;
use crate::store::Store;
use kiwi_core::wire::Message;
use std::collections::{BTreeMap, BTreeSet};

const KEYS_AGAIN_MS: i64 = 60_000;

#[derive(Default)]
pub(super) struct Unopened {
    waiting: BTreeMap<i64, i64>,
    noted: BTreeSet<i64>,
    keys_asked_at: Option<i64>,
}

impl Unopened {
    pub(super) fn add(&mut self, unopened: &[(i64, i64)]) {
        self.waiting.extend(unopened.iter().copied());
    }

    pub(super) fn first(&self) -> Option<i64> {
        self.waiting.keys().next().copied()
    }

    pub(super) fn first_after(&self, since: i64) -> Option<i64> {
        self.waiting.range(since + 1..).next().map(|(seq, _)| *seq)
    }
}

fn pages_of(due: &[i64]) -> Vec<&[i64]> {
    let mut pages = Vec::new();
    let mut rest = due;
    while let Some(first) = rest.first() {
        let (page, after) = rest.split_at(rest.partition_point(|seq| seq - first < PAGE_LIMIT));
        pages.push(page);
        rest = after;
    }
    pages
}

impl Session {
    pub(super) fn recall_unopened(&mut self, store: &Store) {
        let noted = store.unopened(&self.access.room).unwrap_or_default();
        self.unopened.noted.extend(noted.keys());
        let held = self.held_seqs();
        self.unopened
            .waiting
            .extend(noted.into_iter().filter(|(seq, _)| !held.contains(seq)));
    }

    fn held_seqs(&self) -> BTreeSet<i64> {
        let log = self.log.iter().flatten().map(|m| m.seq);
        log.chain(self.reader.letters.keys().copied()).collect()
    }

    pub(super) async fn read_again(&mut self, now: i64) {
        let floor = self.base.as_ref().map_or(0, |b| b.n);
        self.unopened.waiting.retain(|seq, _| *seq > floor);
        let waiting: Vec<(i64, i64)> = self
            .unopened
            .waiting
            .range(..=self.held)
            .map(|(seq, e)| (*seq, *e))
            .collect();
        let rested = self
            .unopened
            .keys_asked_at
            .is_none_or(|at| (now - at).abs() >= KEYS_AGAIN_MS);
        if rested && waiting.iter().any(|(_, e)| *e > self.access.epoch) {
            self.unopened.keys_asked_at = Some(now);
            let _ = self.access.refresh_keys(now).await;
        }
        let due: Vec<i64> = waiting
            .iter()
            .filter(|(_, e)| *e <= self.access.epoch)
            .map(|(seq, _)| *seq)
            .collect();
        let mut found: Vec<Message> = Vec::new();
        for wanted in pages_of(&due) {
            let (Some(first), Some(last)) = (wanted.first(), wanted.last()) else {
                continue;
            };
            let Ok(page) = history::range(&mut self.access, first - 1, *last, now).await else {
                break;
            };
            for seq in wanted {
                self.unopened.waiting.remove(seq);
            }
            for o in page.opened.iter().filter(|o| wanted.contains(&o.seq)) {
                let opened = self.reader.message(o);
                found.extend(self.reader.letters.get(&o.seq).cloned().or(opened));
            }
        }
        if !found.is_empty() {
            self.put_back(found);
        }
    }

    fn put_back(&mut self, found: Vec<Message>) {
        let log = self.log.take().unwrap_or_default();
        let mut rows: BTreeMap<i64, Message> = self
            .shared_rows(&log, 0)
            .into_iter()
            .chain(found)
            .map(|m| (m.seq, m))
            .collect();
        let others: Vec<Message> = log
            .into_iter()
            .filter(|m| !rows.contains_key(&m.seq))
            .collect();
        let rows = std::mem::take(&mut rows).into_values().collect();
        let mut next = self.open_rows(rows);
        next.extend(others);
        next.sort_by_key(|m| m.seq);
        self.log = Some(next);
    }

    pub(super) fn keep_unopened(&mut self, store: &Store, log: &[Message]) {
        let room = self.access.room.clone();
        for seq in self.held_seqs() {
            self.unopened.waiting.remove(&seq);
        }
        let new: BTreeMap<i64, i64> = self
            .unopened
            .waiting
            .iter()
            .filter(|(seq, _)| !self.unopened.noted.contains(seq))
            .map(|(seq, e)| (*seq, *e))
            .collect();
        let settled: BTreeSet<i64> = self
            .unopened
            .noted
            .range(..=self.held)
            .filter(|seq| !self.unopened.waiting.contains_key(seq))
            .copied()
            .collect();
        if new.is_empty() && settled.is_empty() {
            return;
        }
        let floor = self.base.as_ref().map_or(0, |b| b.n);
        let mut rows = self.shared_rows(log, floor);
        rows.retain(|m| settled.contains(&m.seq));
        let rows = super::state::to_values(&rows);
        let saved = rows.is_empty()
            || store
                .log_change(&room, Change::Merge { rows: &rows })
                .is_ok();
        let gone = if saved { settled } else { BTreeSet::new() };
        if store.note_unopened(&room, &new, &gone).is_ok() {
            self.unopened.noted.extend(new.keys());
            self.unopened.noted.retain(|seq| !gone.contains(seq));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::history::Access;
    use super::super::state::tests::{envelope, record};
    use super::*;
    use kiwi_core::agent_state::Delivery;
    use kiwi_proto::Identity;
    use serde_json::{Value, json};
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    struct Served {
        envs: Vec<Value>,
        members: Value,
        keys: Value,
        asked: Vec<String>,
    }

    impl Served {
        fn answer(&mut self, path: &str) -> Value {
            let asked =
                |k: &str| -> Option<i64> { path.split_once(k)?.1.split('&').next()?.parse().ok() };
            self.asked.push(path.to_string());
            if path.contains("/info") {
                return json!({ "blobs": true });
            }
            if path.contains("/keys") {
                return json!({ "epoch": 1, "keys": self.keys });
            }
            let since = asked("since=").unwrap_or(0);
            let limit = asked("limit=").unwrap_or(1_000) as usize;
            let after = self.envs.iter().filter(|e| e["seq"].as_i64() > Some(since));
            let list: Vec<&Value> = after.take(limit).collect();
            let head = self.envs.last().map(|e| e["seq"].clone());
            json!({ "messages": list, "head": head, "members": self.members })
        }
    }

    async fn serve(served: Arc<Mutex<Served>>) -> String {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                let mut raw = vec![0u8; 65_536];
                let mut n = 0;
                while !raw[..n].windows(4).any(|w| w == b"\r\n\r\n") {
                    match s.read(&mut raw[n..]).await {
                        Ok(got) if got > 0 => n += got,
                        _ => break,
                    }
                }
                let req = String::from_utf8_lossy(&raw[..n]).to_string();
                let path = req.split_whitespace().nth(1).unwrap_or_default();
                let body = served.lock().unwrap().answer(path).to_string();
                let res = format!(
                    "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = s.write_all(res.as_bytes()).await;
            }
        });
        url
    }

    struct Channel {
        served: Arc<Mutex<Served>>,
        store: Store,
        dir: tempfile::TempDir,
        access: Access,
        newer: String,
        ash: Identity,
        crow: Identity,
    }

    impl Channel {
        async fn new() -> Channel {
            let [ash, wren, crow] = ["ash", "wren", "crow"].map(Identity::generate);
            let key = kiwi_proto::crypto::new_channel_key();
            let newer = kiwi_proto::crypto::new_channel_key();
            let mut two = envelope(&ash, &newer, 2, "@wren two");
            two["e"] = json!(1);
            let served = Arc::new(Mutex::new(Served {
                envs: vec![
                    envelope(&ash, &key, 1, "@wren one"),
                    two,
                    envelope(&ash, &key, 3, "@wren three"),
                ],
                members: [&ash, &wren, &crow]
                    .map(|who| record(&ash, &key, who))
                    .into_iter()
                    .collect(),
                keys: json!({}),
                asked: vec![],
            }));
            let dir = tempfile::tempdir().unwrap();
            let store = Store::open(&dir.path().join("kiwi.db")).unwrap();
            for who in ["wren", "crow"] {
                store.cursor_write(dir.path(), "ch", who, 0).unwrap();
            }
            let access = Access {
                relay: serve(served.clone()).await,
                room: "ROOM".into(),
                owner_pk: ash.pk.clone(),
                epoch: 0,
                keys: json!({ "0": key }).as_object().cloned().unwrap(),
                id: wren,
            };
            Channel {
                served,
                store,
                dir,
                access,
                newer,
                ash,
                crow,
            }
        }

        fn seat(&self, id: &Identity, has_key: bool) -> Session {
            let mut access = Access {
                id: id.clone(),
                ..self.access.clone()
            };
            if has_key {
                self.give_key(&mut access);
            }
            Session::new("ch", self.dir.path().to_path_buf(), access)
        }

        fn give_key(&self, access: &mut Access) {
            access.keys.insert("1".into(), json!(self.newer));
            access.epoch = 1;
        }

        async fn read(&self, s: &mut Session) -> Vec<i64> {
            s.look_again();
            let d = Delivery::default();
            let u = s.unread(&self.store, 5_000, &d).await.unwrap();
            s.commit(&self.store, &u, None).await;
            u.messages.iter().map(|m| m.seq).collect()
        }

        fn cursor(&self, who: &str) -> Option<i64> {
            self.store.cursor_read(self.dir.path(), "ch", who).unwrap()
        }

        fn saved(&self) -> Vec<i64> {
            let rows = self.store.log_read(self.dir.path(), "ROOM").unwrap();
            rows.iter().filter_map(|m| m["seq"].as_i64()).collect()
        }

        fn noted(&self) -> Vec<(i64, i64)> {
            self.store.unopened("ROOM").unwrap().into_iter().collect()
        }

        fn asked(&self, what: &str) -> usize {
            let mut served = self.served.lock().unwrap();
            let n = served.asked.iter().filter(|p| p.contains(what)).count();
            served.asked.clear();
            n
        }
    }

    #[tokio::test]
    async fn a_message_without_its_key_is_unread_once_the_key_is_there() {
        let ch = Channel::new().await;
        let mut wren = ch.seat(&ch.access.id, false);
        assert_eq!(ch.read(&mut wren).await, [1, 3]);
        assert_eq!(ch.cursor("wren"), Some(1));
        assert_eq!(ch.noted(), [(2, 1)]);
        assert!(ch.read(&mut wren).await.is_empty());

        ch.give_key(&mut wren.access);
        assert_eq!(ch.read(&mut wren).await, [2]);
        assert!(ch.read(&mut wren).await.is_empty());
        assert_eq!(ch.cursor("wren"), Some(3));
        assert_eq!(ch.saved(), [1, 2, 3]);
        assert!(ch.noted().is_empty());
    }

    #[tokio::test]
    async fn after_a_restart_every_agent_here_gets_the_message_it_missed() {
        let ch = Channel::new().await;
        assert_eq!(ch.read(&mut ch.seat(&ch.access.id, false)).await, [1, 3]);
        assert_eq!(ch.read(&mut ch.seat(&ch.access.id, true)).await, [2]);
        assert_eq!(ch.read(&mut ch.seat(&ch.crow, true)).await, [1, 2, 3]);
        assert_eq!(ch.saved(), [1, 2, 3]);
        assert!(ch.noted().is_empty());
    }

    #[tokio::test]
    async fn a_missing_key_is_asked_for_once_a_minute() {
        let ch = Channel::new().await;
        let mut wren = ch.seat(&ch.access.id, false);
        wren.sync(&ch.store, 5_000).await.unwrap();
        ch.asked("");
        for now in [5_000, 6_000, 60_000] {
            wren.sync(&ch.store, now).await.unwrap();
        }
        assert_eq!(ch.asked("/keys"), 1);
        wren.sync(&ch.store, 65_000).await.unwrap();
        assert_eq!(ch.asked("/keys"), 1);
    }

    #[tokio::test]
    async fn a_waiting_message_the_relay_dropped_is_let_go() {
        let ch = Channel::new().await;
        ch.read(&mut ch.seat(&ch.access.id, false)).await;
        ch.served.lock().unwrap().envs.remove(1);
        let mut wren = ch.seat(&ch.access.id, true);
        ch.asked("");
        assert!(ch.read(&mut wren).await.is_empty());
        assert!(ch.noted().is_empty());
        assert_eq!(ch.asked("since=1&limit=1"), 1);
        ch.read(&mut wren).await;
        assert_eq!(ch.asked("since=1&limit=1"), 0);
        assert_eq!(ch.cursor("wren"), Some(3));
    }

    #[tokio::test]
    async fn a_private_message_for_others_is_never_asked_for_again() {
        let ch = Channel::new().await;
        let letter = json!({"v": 1, "id": "m2", "from": "ash", "kind": "event", "body": "", "ts": 1,
            "ev": {"op": "room.msg", "room": "r1", "n": 1, "iv": "AAAAAAAAAAAAAAAA", "ct": "AAAA"}});
        let p = ch.ash.sign(letter.as_object().unwrap()).unwrap();
        let key = ch.access.key(0).unwrap();
        let s = kiwi_proto::crypto::seal(key, "ROOM", &Value::Object(p), false).unwrap();
        ch.served.lock().unwrap().envs[1] = json!({"seq": 2, "ts": 1002, "iv": s.iv, "ct": s.ct});
        let mut wren = ch.seat(&ch.access.id, false);
        assert_eq!(ch.read(&mut wren).await, [1, 3]);
        assert!(wren.reader.hidden.contains(&2));
        assert!(ch.noted().is_empty());
        assert_eq!(ch.cursor("wren"), Some(3));
        ch.asked("");
        assert!(ch.read(&mut wren).await.is_empty());
        assert_eq!(ch.asked("limit="), 0);
    }

    #[tokio::test]
    async fn the_saved_history_is_not_trimmed_past_a_waiting_message() {
        let ch = Channel::new().await;
        ch.read(&mut ch.seat(&ch.access.id, false)).await;
        let trim = |n: i64| {
            let base = json!({ "n": n });
            ch.store
                .log_change("ROOM", Change::Trim { base: &base })
                .unwrap()
        };
        assert!(!trim(2));
        assert_eq!(ch.saved(), [1, 3]);
        assert!(trim(1));
        ch.store
            .note_unopened("ROOM", &BTreeMap::new(), &[2].into())
            .unwrap();
        assert!(trim(2));
    }

    #[test]
    fn far_apart_messages_are_asked_for_in_separate_pages() {
        let far = PAGE_LIMIT + 5;
        assert_eq!(
            pages_of(&[5, 6, far, far + 1]),
            [&[5, 6][..], &[far, far + 1]]
        );
        assert!(pages_of(&[]).is_empty());
    }
}
