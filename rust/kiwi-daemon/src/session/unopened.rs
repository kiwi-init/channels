use super::cache::{Change, OnDisk, Piece, contradicts};
use super::history::{self, PAGE_LIMIT};
use super::rows::{self, Row};
use super::state::Session;
use super::unsaved::Part;
use crate::store::Store;
use kiwi_core::wire::Message;
use std::collections::{BTreeMap, BTreeSet};

pub(super) enum Owed {
    Drop { first: i64 },
    Keep { base: serde_json::Value },
}

pub(super) enum Rest {
    Stays,
    Differs,
    Goes(Option<Part>),
}

const KEYS_AGAIN_MS: i64 = 60_000;
pub(super) const WAITS_BEHIND: i64 = 4_000;

#[derive(Default)]
pub(super) struct Unopened {
    waiting: BTreeMap<i64, i64>,
    noted: BTreeSet<i64>,
    settled: BTreeSet<i64>,
    closed: BTreeSet<i64>,
    covered: BTreeSet<i64>,
    skipped: BTreeSet<i64>,
    skipped_on_disk: BTreeSet<i64>,
    keys_asked_at: Option<i64>,
}

impl Unopened {
    pub(super) fn add(&mut self, unopened: &[(i64, i64)], epoch: i64) {
        self.closed.extend(unopened.iter().map(|(seq, _)| *seq));
        self.waiting
            .extend(unopened.iter().filter(|(_, e)| *e > epoch).copied());
    }

    pub(super) fn skip(&mut self, seqs: impl IntoIterator<Item = i64>) {
        self.skipped.extend(seqs);
    }

    pub(super) fn recall_skipped(&mut self, seqs: BTreeSet<i64>) {
        self.skipped_on_disk.extend(seqs);
    }

    pub(super) fn skipped_through(&self, n: i64) -> i64 {
        let known = |seq: &i64| self.skipped.contains(seq) || self.skipped_on_disk.contains(seq);
        (n + 1..).take_while(known).last().unwrap_or(n)
    }

    pub(super) fn usable_from(&self, first: i64) -> i64 {
        (first..)
            .find(|seq| !self.skipped.contains(seq))
            .unwrap_or(first)
    }

    pub(super) fn read_to(&self, head: i64) -> i64 {
        let last = self.closed.range(..=head).next_back();
        last.copied().unwrap_or(0)
    }

    pub(super) fn passed_from(&self, floor: i64, held: i64) -> Option<i64> {
        [&self.closed, &self.noted]
            .into_iter()
            .filter_map(|seqs| seqs.range(floor + 1..).next().copied())
            .filter(|seq| *seq <= held)
            .min()
    }

    pub(super) fn holds_trim(&self, head: i64) -> Option<i64> {
        self.first_after(head - WAITS_BEHIND - 1)
    }

    pub(super) fn rested(&mut self) {
        *self = Unopened {
            keys_asked_at: self.keys_asked_at,
            ..Unopened::default()
        };
    }

    fn settle(&mut self, seq: i64) {
        self.waiting.remove(&seq);
        if self.noted.contains(&seq) {
            self.settled.insert(seq);
        }
    }

    pub(super) fn trimmed(&mut self, n: i64) -> Option<i64> {
        let later = self.waiting.split_off(&(n + 1));
        let moved = std::mem::replace(&mut self.waiting, later);
        self.noted.retain(|seq| *seq > n);
        self.settled.retain(|seq| *seq > n);
        self.skipped.retain(|seq| *seq > n);
        self.skipped_on_disk.retain(|seq| *seq > n);
        moved.into_keys().next_back()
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
    pub(crate) fn waits_for_a_key(&self) -> bool {
        !self.unopened.waiting.is_empty() || self.behind.waits_for_a_key()
    }

    pub(super) fn recall_unopened(&mut self, noted: BTreeMap<i64, i64>) {
        self.unopened.noted.extend(noted.keys());
        self.unopened.waiting.extend(noted);
        for seq in self.held_seqs() {
            self.unopened.settle(seq);
        }
    }

    fn owes_disk(&self) -> bool {
        self.start_missing
            || self.owed > self.held
            || !self.unopened.settled.is_empty()
            || !self.unopened.skipped.is_empty()
            || !self.owed_changes.is_empty()
            || self.behind.owes()
    }

    pub(super) fn rests_with(&self, store: &Store) -> Rest {
        if self.owes_disk() {
            return Rest::Stays;
        }
        let Ok(disk) = store.on_disk(&self.access.room) else {
            return Rest::Stays;
        };
        match self.rests_on(store, &disk) {
            Rest::Goes(_) if contradicts(&self.holds(), &disk.rows, 0) => Rest::Differs,
            rest => rest,
        }
    }

    fn rests_on(&self, store: &Store, disk: &OnDisk) -> Rest {
        let waits = self.unopened.waiting.keys().copied();
        let mut lost = self.held_seqs();
        lost.extend(waits.filter(|seq| !disk.noted.contains_key(seq)));
        lost.retain(|seq| !disk.rows.contains_key(seq));
        if lost.is_empty() {
            return Rest::Goes(None);
        }
        let cursor = store.cursor_read(&self.home, &self.alias, self.me());
        let seen = store.seen_read(&self.home, &self.alias, self.me());
        let (Ok(cursor), Ok(seen)) = (cursor, seen) else {
            return Rest::Stays;
        };
        let read_to = cursor.unwrap_or(disk.covered);
        let unread = |seq: &i64| *seq > read_to && !seen.contains(seq);
        lost.retain(|seq| *seq > disk.covered || unread(seq));
        if lost.is_empty() {
            return Rest::Goes(None);
        }
        let after = self.open_through();
        let to = disk.covered.min(self.held);
        let rows: Vec<Row> = self
            .log
            .iter()
            .flatten()
            .filter(|m| m.seq > after && m.seq <= to && unread(&m.seq))
            .cloned()
            .collect();
        let had: BTreeSet<i64> = rows.iter().map(|m| m.seq).collect();
        let public = rows.iter().all(|m| m.sealed.is_none());
        let waits = self
            .unopened
            .first_after(after)
            .is_some_and(|seq| seq <= to);
        let part = Part { after, to, rows };
        match lost.is_subset(&had) && public && !waits && self.unsaved.fits(&part) {
            true => Rest::Goes(Some(part)),
            false => Rest::Stays,
        }
    }

    fn held_seqs(&self) -> BTreeSet<i64> {
        let log = self.log.iter().flatten().map(|m| m.seq);
        log.chain(self.reader.letters.keys().copied()).collect()
    }

    fn recovered_here(&mut self, store: &Store) -> Vec<Message> {
        let floor = self.base.as_ref().map_or(0, |b| b.n);
        self.unopened.waiting.retain(|seq, _| *seq > floor);
        let ours = |seq: &i64| self.unopened.noted.contains(seq);
        if !self.unopened.waiting.keys().any(ours) {
            return vec![];
        }
        let room = self.access.room.clone();
        let Ok(noted) = store.unopened(&room) else {
            return vec![];
        };
        self.unopened.noted.retain(|seq| noted.contains_key(seq));
        let gone =
            |seq: &i64| !self.unopened.noted.contains(seq) && !self.unopened.covered.contains(seq);
        if !self.unopened.waiting.keys().any(gone) {
            return vec![];
        }
        let Ok(saved) = store.log_load(&self.home, &room) else {
            return vec![];
        };
        let found: Vec<Message> = saved
            .log
            .into_iter()
            .filter_map(|m| serde_json::from_value::<Message>(m).ok())
            .filter(|m| self.unopened.waiting.contains_key(&m.seq))
            .collect();
        for m in &found {
            self.unopened.settle(m.seq);
        }
        found
    }

    pub(super) async fn read_again(&mut self, store: &Store, now: i64) {
        let mut found = self.recovered_here(store);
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
        let lacking = waiting.iter().any(|(_, e)| self.access.key(*e).is_none());
        if rested && (lacking || self.behind.waits_for_a_key()) {
            self.unopened.keys_asked_at = Some(now);
            if self.access.refresh_keys(now).await.is_ok() {
                for (seq, e) in &waiting {
                    if *e <= self.access.epoch && self.access.key(*e).is_none() {
                        self.unopened.waiting.remove(seq);
                    }
                }
            }
        }
        let due: Vec<i64> = waiting
            .iter()
            .filter(|(_, e)| self.access.key(*e).is_some())
            .map(|(seq, _)| *seq)
            .collect();
        for wanted in pages_of(&due) {
            let (Some(first), Some(last)) = (wanted.first(), wanted.last()) else {
                continue;
            };
            let Ok(page) = history::range(&mut self.access, first - 1, *last, now).await else {
                break;
            };
            for seq in wanted {
                self.unopened.settle(*seq);
            }
            let malformed = page.malformed.iter().filter(|seq| wanted.contains(seq));
            self.unopened.skip(malformed.copied());
            for o in page.opened.iter().filter(|o| wanted.contains(&o.seq)) {
                let opened = self.reader.message(o);
                match self.reader.letters.get(&o.seq).cloned().or(opened) {
                    Some(m) => found.push(m),
                    None if self.reader.malformed.contains(&o.seq) => self.unopened.skip([o.seq]),
                    None => {}
                }
            }
        }
        if !found.is_empty() {
            self.put_back(found);
        }
    }

    fn put_back(&mut self, found: Vec<Message>) {
        let log = rows::messages(&self.log.take().unwrap_or_default());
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
        self.log = Some(self.pool.rows(next));
    }

    pub(super) fn settles_what_it_owes(&mut self, store: &Store) -> bool {
        while let Some(owed) = self.owed_changes.first() {
            let change = match owed {
                Owed::Drop { first } => Change::DropGapped { first: *first },
                Owed::Keep { base } => Change::KeepBase { base },
            };
            let room = &self.access.room;
            if store.import_cache(&self.home, room).is_err()
                || store.log_change(room, change).is_err()
            {
                return false;
            }
            self.owed_changes.remove(0);
        }
        true
    }

    pub(super) fn save_piece(
        &mut self,
        store: &Store,
        rows: &[serde_json::Value],
        over: bool,
    ) -> bool {
        for seq in self.held_seqs() {
            self.unopened.settle(seq);
        }
        let new: BTreeMap<i64, i64> = self
            .unopened
            .waiting
            .iter()
            .filter(|(seq, _)| {
                !self.unopened.noted.contains(seq) && !self.unopened.covered.contains(seq)
            })
            .map(|(seq, e)| (*seq, *e))
            .collect();
        if new.is_empty() && self.unopened.skipped.is_empty() && !over {
            return rows.is_empty() || store.log_append(&self.access.room, rows).unwrap_or(false);
        }
        let piece = Piece {
            rows,
            over,
            waiting: &new,
            settled: &BTreeSet::new(),
            skipped: &self.unopened.skipped,
        };
        let Ok(Some(covered)) = store.save_piece(&self.access.room, &piece) else {
            return false;
        };
        let saved = std::mem::take(&mut self.unopened.skipped);
        self.unopened.recall_skipped(saved);
        let noted = new.into_keys().filter(|seq| !covered.contains(seq));
        self.unopened.noted.extend(noted);
        self.unopened.covered.extend(covered);
        true
    }

    pub(super) fn keep_reopened(&mut self, store: &Store, log: &[Message]) {
        let room = self.access.room.clone();
        let settled: BTreeSet<i64> = self.unopened.settled.range(..=self.held).copied().collect();
        if settled.is_empty() {
            return;
        }
        let floor = self.base.as_ref().map_or(0, |b| b.n);
        let mut rows = self.shared_rows(log, floor);
        rows.retain(|m| settled.contains(&m.seq));
        let rows = super::state::to_values(&rows);
        let piece = Piece {
            rows: &rows,
            over: !rows.is_empty(),
            waiting: &BTreeMap::new(),
            settled: &settled,
            skipped: &BTreeSet::new(),
        };
        if store
            .save_piece(&room, &piece)
            .is_ok_and(|done| done.is_some())
        {
            self.unopened.noted.retain(|seq| !settled.contains(seq));
            self.unopened.settled.clear();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::history::Access;
    use super::super::state::View;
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
        info: Value,
        asked: Vec<String>,
    }

    impl Served {
        fn answer(&mut self, path: &str) -> Value {
            let asked =
                |k: &str| -> Option<i64> { path.split_once(k)?.1.split('&').next()?.parse().ok() };
            self.asked.push(path.to_string());
            if path.contains("/info") {
                return self.info.clone();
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
                let body = served.lock().unwrap().answer(path);
                let status = if body.is_null() { 503 } else { 200 };
                let body = body.to_string();
                let res = format!(
                    "HTTP/1.1 {status} X\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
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
                info: json!({ "blobs": true }),
                asked: vec![],
            }));
            let dir = tempfile::tempdir().unwrap();
            let store = Store::open(&dir.path().join("kiwi.db")).unwrap();
            for who in [&wren, &crow] {
                super::super::join::save_identity(dir.path(), "ROOM", who).unwrap();
                store.cursor_write(dir.path(), "ch", &who.name, 0).unwrap();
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

        fn hide_keys(&self, hidden: bool) {
            let here = self.dir.path().join("identities");
            let away = self.dir.path().join("away");
            let (from, to) = if hidden { (here, away) } else { (away, here) };
            std::fs::rename(from, to).unwrap();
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

    fn rests(ch: &Channel, s: &mut Session) -> bool {
        s.unused_for(16 * 60);
        s.rest(&ch.store, true)
    }

    fn letter(ch: &Channel, seq: i64) -> Value {
        event(
            ch,
            seq,
            json!({"op": "room.msg", "room": "r1", "n": 1, "iv": "AAAAAAAAAAAAAAAA", "ct": "AAAA"}),
        )
    }

    fn event(ch: &Channel, seq: i64, ev: Value) -> Value {
        sealed(ch, ch.access.key(0).unwrap(), seq, ev)
    }

    fn sealed(ch: &Channel, key: &str, seq: i64, ev: Value) -> Value {
        let p = json!({"v": 1, "id": format!("m{seq}"), "from": "ash", "kind": "event", "body": "", "ts": 1, "ev": ev});
        let p = Value::Object(ch.ash.sign(p.as_object().unwrap()).unwrap());
        let s = kiwi_proto::crypto::seal(key, "ROOM", &p, false).unwrap();
        json!({"seq": seq, "ts": 1000 + seq, "iv": s.iv, "ct": s.ct})
    }

    #[tokio::test]
    async fn another_agents_note_does_not_stand_for_a_message_only_this_session_holds() {
        let private =
            json!({"op": "room.msg", "room": "r1", "n": 1, "iv": "AAAAAAAAAAAAAAAA", "ct": "AAAA"});
        for tail in [None, Some(private)] {
            let ch = Channel::new().await;
            let mut later = ch.served.lock().unwrap().envs.split_off(1);
            later.truncate(1);
            let mut wren = ch.seat(&ch.access.id, true);
            let mut crow = ch.seat(&ch.crow, false);
            ch.read(&mut wren).await;
            ch.read(&mut crow).await;
            let hidden = tail.is_some();
            if let Some(ev) = tail {
                later[0] = sealed(&ch, &ch.newer, 2, ev);
                later[0]["e"] = json!(1);
            }
            ch.served.lock().unwrap().envs.extend(later);
            let trigger = |sql: &str| ch.store.with(|db| db.execute_batch(sql)).unwrap();
            trigger(
                "CREATE TRIGGER fails BEFORE INSERT ON log
                 BEGIN SELECT RAISE(ABORT, 'disk'); END",
            );
            assert_eq!(ch.read(&mut wren).await.is_empty(), hidden);
            assert_eq!(wren.reader.letters.contains_key(&2), hidden);
            trigger("DROP TRIGGER fails");
            assert!(ch.read(&mut crow).await.is_empty());
            assert_eq!((ch.noted(), ch.saved()), (vec![(2, 1)], vec![1]));
            assert!(rests(&ch, &mut crow));
            assert!(!rests(&ch, &mut wren));
            ch.read(&mut wren).await;
            assert_eq!(ch.saved(), [1, 2]);
            assert!(rests(&ch, &mut wren));
        }
    }

    #[tokio::test]
    async fn a_session_that_still_owes_the_disk_something_does_not_rest() {
        let ch = Channel::new().await;
        let mut wren = ch.seat(&ch.access.id, false);
        assert_eq!(ch.read(&mut wren).await, [1, 3]);
        ch.give_key(&mut wren.access);
        ch.hide_keys(true);
        assert_eq!(ch.read(&mut wren).await, [2]);
        assert!(!rests(&ch, &mut wren), "message 2 was opened, not saved");
        ch.hide_keys(false);
        ch.read(&mut wren).await;
        ch.hide_keys(true);
        let later = letter(&ch, 4);
        ch.served.lock().unwrap().envs.push(later);
        ch.read(&mut wren).await;
        assert!(!rests(&ch, &mut wren), "the private one is not saved");
        ch.hide_keys(false);
        ch.read(&mut wren).await;
        assert_eq!(ch.saved(), [1, 2, 3, 4]);
        wren.start_missing = true;
        assert!(!rests(&ch, &mut wren), "the start is not saved");
        wren.start_missing = false;
        wren.owe(5);
        assert!(!rests(&ch, &mut wren), "its own message is not here yet");
        wren.owed = 0;
        assert!(rests(&ch, &mut wren));
        assert!(ch.read(&mut wren).await.is_empty());
        assert!(wren.reader.letters.contains_key(&4));
    }

    #[tokio::test]
    async fn a_session_rests_once_what_it_waits_for_is_noted() {
        let ch = Channel::new().await;
        let trigger = |sql: &str| ch.store.with(|db| db.execute_batch(sql)).unwrap();
        trigger(
            "CREATE TRIGGER fails BEFORE INSERT ON docs WHEN NEW.ns = 'log-unopened'
             BEGIN SELECT RAISE(ABORT, 'disk'); END",
        );
        let mut wren = ch.seat(&ch.access.id, false);
        assert_eq!(ch.read(&mut wren).await, [1, 3]);
        assert!(!rests(&ch, &mut wren));
        trigger("DROP TRIGGER fails");
        ch.read(&mut wren).await;
        assert!(rests(&ch, &mut wren));
        ch.give_key(&mut wren.access);
        assert_eq!(ch.read(&mut wren).await, [2]);
    }

    fn signed(ch: &Channel, at: i64, floors: Value) -> Value {
        let mut o = json!({"what": "channel-settings", "room": "ROOM", "at": at, "compress": true});
        let all = o.as_object_mut().unwrap();
        all.extend(floors.as_object().unwrap().clone());
        let o = Value::Object(ch.ash.sign(all).unwrap());
        let s = kiwi_proto::crypto::seal(ch.access.key(0).unwrap(), "ROOM", &o, false).unwrap();
        json!({"blobs": true, "settings": {"e": 0, "iv": s.iv, "ct": s.ct}})
    }

    fn hold(on: bool) -> Value {
        json!({"hold": {"on": on, "note": "wait", "since": 100}, "rooms": {"list": [], "since": 100}})
    }

    async fn held(ch: &Channel, s: &mut Session, info: Value) -> bool {
        ch.served.lock().unwrap().info = info;
        s.look_again();
        let view = s.state(&ch.store, 5_000).await.unwrap();
        view.state.hold.is_some()
    }

    #[tokio::test]
    async fn a_hold_known_from_the_settings_outlives_a_rest() {
        let ch = Channel::new().await;
        let mut wren = ch.seat(&ch.access.id, false);
        assert!(held(&ch, &mut wren, signed(&ch, 1, hold(true))).await);
        ch.read(&mut wren).await;
        assert!(rests(&ch, &mut wren));
        assert!(held(&ch, &mut wren, Value::Null).await);
        let leave = event(&ch, 4, json!({"op": "room.leave", "id": "r1"}));
        ch.served.lock().unwrap().envs.push(leave);
        ch.asked("");
        assert!(held(&ch, &mut wren, signed(&ch, 0, hold(false))).await);
        assert!(ch.asked("members") > 0);
        assert!(wren.rooms_floor.clone().flatten().is_some());
        assert!(!held(&ch, &mut wren, signed(&ch, 2, hold(false))).await);
    }

    fn base_at(n: i64) -> kiwi_core::state::types::FoldBase {
        use kiwi_core::state::fold::fold_with_base;
        let mut base = None;
        let mut keep = |b| base = Some(b);
        let roster = Default::default();
        fold_with_base(&[], &roster, 5_000, None, None, None, Some(&mut keep));
        let mut base = base.unwrap();
        base.n = n;
        base
    }

    fn save_state_at(ch: &Channel, n: i64, members: &Value) {
        let mut base = base_at(n);
        base.rooms = serde_json::from_value(
            json!([{"id": "r1", "name": "ops", "createdBy": "ash", "at": 1, "members": members}]),
        )
        .unwrap();
        let wire = kiwi_core::base_wire::to_wire(&base);
        let change = Change::KeepBase { base: &wire };
        ch.store.log_change("ROOM", change).unwrap();
    }

    async fn in_the_room_after_a_start(ch: &Channel) -> bool {
        let mut s = ch.seat(&ch.ash, false);
        s.look_again();
        s.state(&ch.store, 5_000).await.unwrap();
        assert!(s.base.as_ref().is_none_or(|b| b.n >= 4));
        s.reader.rooms.member_rooms.contains_key("r1")
    }

    #[tokio::test]
    async fn a_room_we_left_or_came_back_to_stays_so_with_a_saved_state() {
        let ch = Channel::new().await;
        let members = json!([{"name": "ash", "pk": ch.ash.pk}, {"name": "crow", "pk": ch.crow.pk}]);
        let list = |op: &str| json!({"op": op, "id": "r1", "name": "ops", "members": members});
        let add = |env: Value| ch.served.lock().unwrap().envs.push(env);
        add(event(&ch, 4, list("room.create")));
        assert!(in_the_room_after_a_start(&ch).await);
        add(event(&ch, 5, json!({"op": "room.leave", "id": "r1"})));
        assert!(!in_the_room_after_a_start(&ch).await);
        save_state_at(&ch, 4, &members);
        assert!(!in_the_room_after_a_start(&ch).await);
        add(event(&ch, 6, list("room.members")));
        assert!(in_the_room_after_a_start(&ch).await);
        save_state_at(&ch, 6, &members);
        assert!(in_the_room_after_a_start(&ch).await);
    }

    #[tokio::test]
    async fn a_first_hold_is_heard_after_a_rest_and_older_settings() {
        let ch = Channel::new().await;
        let mut wren = ch.seat(&ch.access.id, false);
        assert!(!held(&ch, &mut wren, signed(&ch, 1, json!({}))).await);
        ch.read(&mut wren).await;
        assert!(rests(&ch, &mut wren));
        assert!(!held(&ch, &mut wren, signed(&ch, 0, json!({}))).await);
        assert!(held(&ch, &mut wren, signed(&ch, 2, hold(true))).await);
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
    async fn a_missing_key_at_either_end_costs_no_request_per_look() {
        for (readable, waits) in [(1, 2), (2, 1)] {
            let ch = Channel::new().await;
            {
                let mut served = ch.served.lock().unwrap();
                let key = ch.access.key(0).unwrap();
                let mut closed = envelope(&ch.ash, &ch.newer, waits, "@wren later");
                closed["e"] = json!(1);
                let open = envelope(&ch.ash, key, readable, "@wren now");
                served.envs = vec![open, closed];
                served.envs.sort_by_key(|e| e["seq"].as_i64());
            }
            let mut wren = ch.seat(&ch.access.id, false);
            assert_eq!(ch.read(&mut wren).await, [readable]);
            assert!(ch.read(&mut wren).await.is_empty());
            ch.asked("");
            for _ in 0..3 {
                assert!(ch.read(&mut wren).await.is_empty());
            }
            assert_eq!(ch.asked("since="), 0);
            for _ in 0..3 {
                assert!(ch.read(&mut wren).await.is_empty());
            }
            assert_eq!(ch.asked("/keys"), 0);
            ch.give_key(&mut wren.access);
            assert_eq!(ch.read(&mut wren).await, [waits]);
            assert_eq!(ch.saved(), [1, 2]);
        }
    }

    #[tokio::test]
    async fn a_row_another_agent_here_recovered_is_read_from_the_saved_history() {
        let ch = Channel::new().await;
        let mut wren = ch.seat(&ch.access.id, false);
        assert_eq!(ch.read(&mut wren).await, [1, 3]);
        assert_eq!(ch.read(&mut ch.seat(&ch.crow, true)).await, [1, 2, 3]);
        ch.served.lock().unwrap().envs.remove(1);
        ch.asked("");
        assert_eq!(ch.read(&mut wren).await, [2]);
        assert_eq!(ch.asked("since="), 0);
        assert_eq!(ch.cursor("wren"), Some(3));
        assert_eq!(ch.saved(), [1, 2, 3]);
    }

    #[tokio::test]
    async fn nothing_is_saved_past_a_message_that_could_not_be_noted() {
        let ch = Channel::new().await;
        let trigger = |sql: &str| ch.store.with(|db| db.execute_batch(sql)).unwrap();
        trigger(
            "CREATE TRIGGER fails BEFORE INSERT ON docs WHEN NEW.ns = 'log-unopened'
             BEGIN SELECT RAISE(ABORT, 'disk'); END",
        );
        let mut wren = ch.seat(&ch.access.id, false);
        assert_eq!(ch.read(&mut wren).await, [1, 3]);
        assert!(ch.saved().is_empty());
        trigger("DROP TRIGGER fails");
        assert!(ch.read(&mut wren).await.is_empty());
        assert_eq!(ch.saved(), [1, 3]);
        assert_eq!(ch.noted(), [(2, 1)]);
        assert_eq!(ch.read(&mut ch.seat(&ch.access.id, true)).await, [2]);
    }

    #[tokio::test]
    async fn a_damaged_note_is_left_alone_until_the_history_is_fetched_again() {
        let ch = Channel::new().await;
        ch.read(&mut ch.seat(&ch.access.id, false)).await;
        let sql = "UPDATE docs SET value = '[[' WHERE ns = 'log-unopened'";
        ch.store.with(|db| db.execute_batch(sql)).unwrap();
        let new = BTreeMap::from([(4, 1)]);
        assert!(ch.store.note_unopened("ROOM", &new, &[2].into()).is_err());
        let base = json!({ "n": 2 });
        assert!(
            ch.store
                .log_change("ROOM", Change::Trim { base: &base })
                .is_err()
        );
        assert!(ch.store.unopened("ROOM").is_err());

        assert_eq!(ch.read(&mut ch.seat(&ch.access.id, true)).await, [2]);
        assert_eq!(ch.saved(), [1, 2, 3]);
        assert!(ch.noted().is_empty());
    }

    #[tokio::test]
    async fn an_agent_that_never_gets_the_key_leaves_the_message_to_one_that_has_it() {
        let ch = Channel::new().await;
        assert_eq!(ch.read(&mut ch.seat(&ch.access.id, false)).await, [1, 3]);
        let latest = kiwi_proto::crypto::new_channel_key();
        let mut crow = ch.seat(&ch.crow, false);
        crow.access.keys.insert("2".into(), json!(latest));
        crow.access.epoch = 2;
        ch.asked("");
        assert_eq!(ch.read(&mut crow).await, [1, 3]);
        assert_eq!(ch.asked("since=1&limit=1"), 0);
        assert_eq!(ch.cursor("crow"), Some(3));
        assert_eq!(ch.noted(), [(2, 1)]);

        let mut wren = ch.seat(&ch.access.id, true);
        wren.access.keys.insert("2".into(), json!(latest));
        wren.access.epoch = 2;
        assert_eq!(ch.read(&mut wren).await, [2]);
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

    #[tokio::test]
    async fn a_note_past_the_limit_goes_only_with_the_trim_that_passes_it() {
        let ch = Channel::new().await;
        ch.read(&mut ch.seat(&ch.access.id, false)).await;
        let base = json!({ "n": 2 });
        let trims_at = |head: i64| {
            let row = json!({ "seq": head });
            ch.store.log_append("ROOM", &[row]).unwrap();
            let before = ch.noted();
            let trim = Change::Trim { base: &base };
            (before, ch.store.log_change("ROOM", trim).unwrap())
        };
        assert_eq!(trims_at(2 + WAITS_BEHIND), (vec![(2, 1)], false));
        assert_eq!(trims_at(3 + WAITS_BEHIND), (vec![(2, 1)], true));
        assert!(ch.noted().is_empty());
    }

    #[tokio::test]
    async fn an_agent_still_running_does_not_put_back_a_note_another_one_trimmed_past() {
        let ch = Channel::new().await;
        let mut wren = ch.seat(&ch.access.id, false);
        assert_eq!(ch.read(&mut wren).await, [1, 3]);
        let row = json!({ "seq": 3 + WAITS_BEHIND });
        ch.store.log_append("ROOM", &[row]).unwrap();
        let base = json!({ "n": 2 });
        let trim = Change::Trim { base: &base };
        assert!(ch.store.log_change("ROOM", trim).unwrap());
        for _ in 0..2 {
            assert!(ch.read(&mut wren).await.is_empty());
            assert!(ch.noted().is_empty());
        }
        assert_eq!(ch.cursor("wren"), Some(1));
        ch.give_key(&mut wren.access);
        assert_eq!(ch.read(&mut wren).await, [2]);
        assert!(ch.noted().is_empty());
    }

    #[tokio::test]
    async fn a_message_the_saved_base_covers_is_not_noted_and_an_old_note_of_it_goes() {
        let ch = Channel::new().await;
        let mut wren = ch.seat(&ch.access.id, false);
        assert_eq!(ch.read(&mut wren).await, [1, 3]);
        assert_eq!(ch.noted(), [(2, 1)]);
        let base = json!({ "n": 2 });
        let keep = Change::KeepBase { base: &base };
        assert!(ch.store.log_change("ROOM", keep).unwrap());
        let home = tempfile::tempdir().unwrap();
        let loaded = ch.store.log_load(home.path(), "ROOM").unwrap();
        assert!(loaded.unopened.is_empty() && ch.noted().is_empty());
        let new = BTreeMap::from([(2, 1), (4, 1)]);
        let covered = ch.store.note_unopened("ROOM", &new, &BTreeSet::new());
        assert_eq!(covered.unwrap(), Some([2].into()));
        assert_eq!(ch.noted(), [(4, 1)]);
    }

    #[tokio::test]
    async fn a_noted_message_ahead_of_the_saved_history_leaves_no_hole_before_it() {
        let ch = Channel::new().await;
        let new = BTreeMap::from([(3, 0)]);
        ch.store
            .note_unopened("ROOM", &new, &BTreeSet::new())
            .unwrap();
        let mut wren = ch.seat(&ch.access.id, true);
        assert_eq!(ch.read(&mut wren).await, [1, 2, 3]);
        assert_eq!(ch.saved(), [1, 2, 3]);
        assert!(ch.noted().is_empty());
    }

    #[tokio::test]
    async fn a_stop_at_any_step_of_the_saving_loses_nothing_and_leaves_no_hole() {
        for step in [
            "INSERT ON docs WHEN NEW.ns = 'log-unopened'",
            "INSERT ON log WHEN NEW.seq = 1",
            "INSERT ON log WHEN NEW.seq = 2",
            "INSERT ON log WHEN NEW.seq = 3",
            "DELETE ON docs WHEN OLD.ns = 'log-unopened'",
        ] {
            for noted in [None, Some((3, 0)), Some((2, 1))] {
                let ch = Channel::new().await;
                if let Some(note) = noted {
                    let new = BTreeMap::from([note]);
                    let none = BTreeSet::new();
                    ch.store.note_unopened("ROOM", &new, &none).unwrap();
                }
                let stops = format!(
                    "CREATE TRIGGER stops BEFORE {step} BEGIN SELECT RAISE(ABORT, 'x'); END"
                );
                ch.store.with(|db| db.execute_batch(&stops)).unwrap();
                let has_key = noted.is_some();
                ch.read(&mut ch.seat(&ch.access.id, has_key)).await;
                let resumes = "DROP TRIGGER stops";
                ch.store.with(|db| db.execute_batch(resumes)).unwrap();
                let read = ch.read(&mut ch.seat(&ch.crow, true)).await;
                assert_eq!(read, [1, 2, 3], "{step} {noted:?}");
                assert_eq!(ch.saved(), [1, 2, 3], "{step} {noted:?}");
                assert!(ch.noted().is_empty(), "{step} {noted:?}");
            }
        }
    }

    #[tokio::test]
    async fn nothing_newer_is_saved_while_the_drop_after_a_gap_fails() {
        let ch = Channel::new().await;
        let mut wren = ch.seat(&ch.access.id, true);
        assert_eq!(ch.read(&mut wren).await, [1, 2, 3]);
        let base = json!({"n": 1});
        let keep = Change::KeepBase { base: &base };
        ch.store.log_change("ROOM", keep).unwrap();
        let key = ch.access.keys["0"].as_str().unwrap().to_string();
        let later = [6, 7].map(|seq| envelope(&ch.ash, &key, seq, "@wren later"));
        ch.served.lock().unwrap().envs = later.into();
        let stops =
            "CREATE TRIGGER stops BEFORE DELETE ON log_base BEGIN SELECT RAISE(ABORT, 'x'); END";
        ch.store.with(|db| db.execute_batch(stops)).unwrap();
        ch.read(&mut wren).await;
        assert_eq!(ch.saved().last(), Some(&3));
        assert!(!rests(&ch, &mut wren));
        ch.store
            .with(|db| db.execute_batch("DROP TRIGGER stops"))
            .unwrap();
        ch.read(&mut wren).await;
        assert!(ch.store.base_read(ch.dir.path(), "ROOM").unwrap().is_none());
        assert_eq!(ch.saved().last(), Some(&7));
    }

    #[tokio::test]
    async fn nothing_newer_is_saved_while_a_new_base_cannot_be_saved() {
        let ch = Channel::new().await;
        let mut wren = ch.seat(&ch.access.id, true);
        ch.read(&mut wren).await;
        let base = json!({"n": 3});
        wren.owed_changes.push(Owed::Keep { base });
        let key = ch.access.keys["0"].as_str().unwrap().to_string();
        let four = envelope(&ch.ash, &key, 4, "@wren four");
        ch.served.lock().unwrap().envs.push(four);
        let stops =
            "CREATE TRIGGER stops BEFORE INSERT ON log_base BEGIN SELECT RAISE(ABORT, 'x'); END";
        ch.store.with(|db| db.execute_batch(stops)).unwrap();
        for _ in 0..2 {
            ch.read(&mut wren).await;
            assert_eq!(ch.saved(), [1, 2, 3]);
        }
        assert!(!rests(&ch, &mut wren));
        ch.store
            .with(|db| db.execute_batch("DROP TRIGGER stops"))
            .unwrap();
        ch.read(&mut wren).await;
        let kept = ch.store.base_read(ch.dir.path(), "ROOM").unwrap();
        assert_eq!(kept.unwrap()["n"], 3);
        assert_eq!(ch.saved().last(), Some(&4));
    }

    #[tokio::test]
    async fn only_a_malformed_message_is_remembered_as_skipped() {
        let ch = Channel::new().await;
        let mut wren = ch.seat(&ch.access.id, true);
        ch.read(&mut wren).await;
        let base = json!({"n": 3});
        let keep = Change::KeepBase { base: &base };
        ch.store.log_change("ROOM", keep).unwrap();
        let key = ch.access.keys["0"].as_str().unwrap().to_string();
        let sealed = |seq: i64, payload: Value| {
            let s = kiwi_proto::crypto::seal(&key, "ROOM", &payload, false).unwrap();
            json!({"seq": seq, "ts": 1, "iv": s.iv, "ct": s.ct})
        };
        let later = [
            sealed(4, json!("not a message")),
            sealed(5, json!({"kind": "msg"})),
            envelope(&ch.ash, &key, 6, "@wren six"),
        ];
        ch.served.lock().unwrap().envs.extend(later);
        assert_eq!(ch.read(&mut wren).await, [6]);
        let drop = |first| ch.store.log_change("ROOM", Change::DropGapped { first });
        assert!(!drop(7).unwrap());
        let mut closed = envelope(&ch.ash, &key, 7, "closed to this seat");
        closed["ct"] = json!("AAAA");
        let later = [closed, envelope(&ch.ash, &key, 8, "@wren eight")];
        ch.served.lock().unwrap().envs.extend(later);
        assert_eq!(ch.read(&mut wren).await, [8]);
        assert!(rests(&ch, &mut wren));
        assert!(drop(9).unwrap());
    }

    #[tokio::test]
    async fn after_a_restart_only_a_number_nobody_read_is_a_gap() {
        type Seqs = &'static [i64];
        let cases: [(Seqs, Seqs, Seqs, bool); 8] = [
            (&[4, 5, 6, 7], &[4, 5], &[4, 5, 6, 7], true),
            (&[4, 5, 6, 7], &[4, 5], &[5, 6, 7], true),
            (&[4, 5, 6, 7], &[4, 5], &[6, 7], true),
            (&[4, 5, 6], &[5, 6], &[7, 8], true),
            (&[4, 5], &[4, 5], &[6, 7], true),
            (&[4, 6, 7], &[4], &[6, 7], false),
            (&[5, 6, 7], &[5], &[6, 7], false),
            (&[4, 5], &[5], &[7, 8], false),
        ];
        let mut wrong = Vec::new();
        for (first, unusable, then, stays) in cases {
            let told = format!("read {first:?}, unusable {unusable:?}, then {then:?}");
            let ch = with_a_state_at_3().await;
            let key = ch.access.key(0).unwrap();
            let env = |seq: i64| match unusable.contains(&seq) {
                true => not_a_message(&ch, seq),
                false => envelope(&ch.ash, key, seq, "@wren later"),
            };
            let later = first.iter().map(|seq| env(*seq));
            ch.served.lock().unwrap().envs.extend(later);
            ch.read(&mut ch.seat(&ch.access.id, true)).await;

            ch.served.lock().unwrap().envs = then.iter().map(|seq| env(*seq)).collect();
            let mut again = ch.seat(&ch.access.id, true);
            for look in 1..=2 {
                ch.read(&mut again).await;
                let base = again.base.as_ref().map(|b| b.n);
                let on_disk = ch.store.base_read(ch.dir.path(), "ROOM").unwrap();
                let got = (base, again.partial(), on_disk.is_some());
                let rested = rests(&ch, &mut again);
                if got != (stays.then_some(3), !stays, stays) || !rested {
                    wrong.push(format!("{told}, look {look}: {got:?}, rests {rested}"));
                }
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    async fn with_a_state_at_3() -> Channel {
        let ch = Channel::new().await;
        ch.read(&mut ch.seat(&ch.access.id, true)).await;
        let base = kiwi_core::base_wire::to_wire(&base_at(3));
        let trim = Change::Trim { base: &base };
        assert!(ch.store.log_change("ROOM", trim).unwrap());
        ch
    }

    fn not_a_message(ch: &Channel, seq: i64) -> Value {
        let key = ch.access.key(0).unwrap();
        let s = kiwi_proto::crypto::seal(key, "ROOM", &json!("not a message"), false).unwrap();
        json!({"seq": seq, "ts": 1, "iv": s.iv, "ct": s.ct})
    }

    async fn keeps_its_state_after_a_restart(ch: &Channel) -> (bool, bool) {
        let mut s = ch.seat(&ch.access.id, true);
        s.sync(&ch.store, 5_000).await.unwrap();
        let on_disk = ch.store.base_read(ch.dir.path(), "ROOM").unwrap();
        (s.base.is_some() && !s.partial(), on_disk.is_some())
    }

    const LAST: i64 = 6;

    async fn walk(skips: u32, missing: Option<i64>) -> Vec<String> {
        let ch = with_a_state_at_3().await;
        let key = ch.access.key(0).unwrap();
        let envs: Vec<Value> = (4..=LAST + 3)
            .map(|seq| match seq <= LAST && skips & (1 << (seq - 4)) != 0 {
                true => not_a_message(&ch, seq),
                false => envelope(&ch.ash, key, seq, "later"),
            })
            .collect();
        let relay_has = |from: i64, to: i64| {
            let has = |e: &&Value| {
                let seq = e["seq"].as_i64();
                seq >= Some(from) && seq <= Some(to) && seq != missing
            };
            ch.served.lock().unwrap().envs = envs.iter().filter(has).cloned().collect();
        };
        relay_has(4, LAST);
        let mut first = ch.seat(&ch.access.id, true);
        first.sync(&ch.store, 5_000).await.unwrap();
        drop(first);
        let oldest = match missing {
            Some(seq) => seq + 1..=seq + 1,
            None => 5..=LAST + 1,
        };
        let mut wrong = Vec::new();
        for from in oldest {
            relay_has(from, from + 1);
            let stays = missing.is_none();
            let got = keeps_its_state_after_a_restart(&ch).await;
            if got != (stays, stays) {
                wrong.push(format!(
                    "skips {skips:b}, missing {missing:?}, relay from {from}: {got:?}"
                ));
            }
        }
        wrong
    }

    #[test]
    fn whatever_the_relay_drops_only_a_number_nobody_read_costs_the_saved_state() {
        let patterns = 0..1 << (LAST - 3);
        let whole = patterns.clone().map(|skips| (skips, None));
        let before_the_first_row = (4..=LAST).flat_map(|seq| {
            let below = (1 << (seq - 4)) - 1;
            (0..1 << (LAST - seq)).map(move |above| (below | (above << (seq - 3)), Some(seq)))
        });
        let behind_the_last = patterns.map(|skips| (skips, Some(LAST + 1)));
        let orders: Vec<(u32, Option<i64>)> = whole
            .chain(before_the_first_row)
            .chain(behind_the_last)
            .collect();
        let wrong: Vec<String> = std::thread::scope(|scope| {
            let parts: Vec<_> = orders
                .chunks(orders.len().div_ceil(4))
                .map(|part| {
                    scope.spawn(move || {
                        let runtime = tokio::runtime::Builder::new_current_thread()
                            .enable_all()
                            .build()
                            .unwrap();
                        runtime.block_on(async {
                            let mut wrong = Vec::new();
                            for (skips, missing) in part {
                                wrong.extend(walk(*skips, *missing).await);
                            }
                            wrong
                        })
                    })
                })
                .collect();
            parts.into_iter().flat_map(|p| p.join().unwrap()).collect()
        });
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    #[tokio::test]
    async fn a_session_that_had_read_further_writes_nothing_after_its_history_was_thrown_away() {
        let ch = Channel::new().await;
        let last = ch.served.lock().unwrap().envs.split_off(2);
        let mut ahead = ch.seat(&ch.access.id, false);
        assert_eq!(ch.read(&mut ahead).await, [1]);
        let damage = "UPDATE docs SET value = '[[' WHERE ns = 'log-unopened'";
        ch.store.with(|db| db.execute_batch(damage)).unwrap();
        let loaded = ch.store.log_load(ch.dir.path(), "ROOM").unwrap();
        assert!(loaded.log.is_empty());
        ch.served.lock().unwrap().envs.extend(last);
        assert_eq!(ch.read(&mut ahead).await, [3]);
        assert!(ch.saved().is_empty() && ch.noted().is_empty());
        assert_eq!(ch.read(&mut ch.seat(&ch.crow, true)).await, [1, 2, 3]);
        assert_eq!(ch.saved(), [1, 2, 3]);
    }

    #[tokio::test]
    async fn a_session_writes_nothing_once_its_channel_was_wiped_also_when_it_is_joined_again() {
        use super::super::join::save_identity;
        for joins in ["crow", "wren"] {
            let ch = Channel::new().await;
            let home = ch.dir.path();
            let mut old = ch.seat(&ch.access.id, false);
            let mut late = ch.seat(&ch.access.id, true);
            let mut unread = ch.seat(&ch.access.id, false);
            let later = ch.served.lock().unwrap().envs.split_off(1);
            assert_eq!(ch.read(&mut old).await, [1]);
            late.cached(&ch.store).unwrap();
            std::fs::remove_dir_all(home.join("identities")).unwrap();
            ch.store.log_forget(home, "ROOM").unwrap();
            let again = match joins {
                "crow" => ch.crow.clone(),
                same => Identity::generate(same),
            };
            save_identity(home, "ROOM", &again).unwrap();
            ch.served.lock().unwrap().envs.extend(later);

            for s in [&mut old, &mut late, &mut unread] {
                ch.read(s).await;
                ch.give_key(&mut s.access);
                ch.read(s).await;
            }
            let ours = ch
                .store
                .written_by("ROOM", &ch.access.id, old.history, Some(home));
            let base = json!({ "n": 1 });
            let keep = Change::KeepBase { base: &base };
            assert!(!ours.log_change("ROOM", keep).unwrap());
            assert!(ch.saved().is_empty() && ch.noted().is_empty());
            assert!(ch.store.base_read(home, "ROOM").unwrap().is_none());

            ch.read(&mut ch.seat(&again, true)).await;
            assert_eq!(ch.saved(), [1, 2, 3]);
        }
    }

    fn rows(seqs: &[i64]) -> Vec<Value> {
        seqs.iter()
            .map(|seq| json!({ "seq": seq, "id": format!("m{seq}"), "pk": "p" }))
            .collect()
    }

    #[tokio::test]
    async fn a_session_without_its_key_on_disk_writes_nothing_whoever_wiped_the_channel() {
        use super::super::join::save_identity;
        for again in [None, Some("crow"), Some("wren")] {
            let ch = Channel::new().await;
            let home = ch.dir.path();
            let later = ch.served.lock().unwrap().envs.split_off(1);
            let mut old = ch.seat(&ch.access.id, false);
            assert_eq!(ch.read(&mut old).await, [1]);
            std::fs::remove_dir_all(home.join("identities")).unwrap();
            if let Some(name) = again {
                save_identity(home, "ROOM", &Identity::generate(name)).unwrap();
            }
            ch.served.lock().unwrap().envs.extend(later);
            ch.read(&mut old).await;
            assert_eq!(ch.saved(), [1], "{again:?}");
            assert!(ch.noted().is_empty(), "{again:?}");
        }
    }

    #[tokio::test]
    async fn what_was_not_written_while_the_key_was_away_is_written_when_it_is_back() {
        for has_key in [true, false] {
            let ch = Channel::new().await;
            let mut later = ch.served.lock().unwrap().envs.split_off(1);
            let last = later.split_off(1);
            let mut wren = ch.seat(&ch.access.id, has_key);
            assert_eq!(ch.read(&mut wren).await, [1]);
            ch.served.lock().unwrap().envs.extend(later);
            ch.hide_keys(true);
            ch.read(&mut wren).await;
            assert_eq!(ch.saved(), [1]);
            assert!(ch.noted().is_empty());
            ch.hide_keys(false);
            ch.served.lock().unwrap().envs.extend(last);
            assert_eq!(ch.read(&mut wren).await, [3]);
            assert_eq!(ch.noted().is_empty(), has_key);
            let crow = ch.read(&mut ch.seat(&ch.crow, true)).await;
            assert_eq!(crow, [1, 2, 3], "{has_key}");
            assert_eq!(ch.saved(), [1, 2, 3], "{has_key}");
        }
    }

    #[tokio::test]
    async fn a_message_opened_while_the_key_was_away_is_put_in_its_place_when_it_is_back() {
        let ch = Channel::new().await;
        let mut wren = ch.seat(&ch.access.id, false);
        assert_eq!(ch.read(&mut wren).await, [1, 3]);
        ch.give_key(&mut wren.access);
        ch.hide_keys(true);
        assert_eq!(ch.read(&mut wren).await, [2]);
        assert_eq!(ch.saved(), [1, 3]);
        assert_eq!(ch.noted(), [(2, 1)]);
        ch.hide_keys(false);
        assert!(ch.read(&mut wren).await.is_empty());
        assert_eq!(ch.saved(), [1, 2, 3]);
        assert!(ch.noted().is_empty());
    }

    #[tokio::test]
    async fn a_question_opened_late_reaches_the_state_the_session_kept() {
        let ch = Channel::new().await;
        let ask = json!({
            "v": 1, "id": "m2", "from": "ash", "to": ["wren"], "kind": "ask", "body": "two?", "ts": 1,
        });
        let ask = Value::Object(ch.ash.sign(ask.as_object().unwrap()).unwrap());
        let shut = kiwi_proto::crypto::seal(&ch.newer, "ROOM", &ask, false).unwrap();
        ch.served.lock().unwrap().envs[1] =
            json!({ "seq": 2, "ts": 1_002, "iv": shut.iv, "ct": shut.ct, "e": 1 });
        let asks = |v: &View| -> Vec<i64> { v.state.open_asks.iter().map(|m| m.seq).collect() };

        let mut wren = ch.seat(&ch.access.id, false);
        for _ in 0..2 {
            wren.look_again();
            let before = wren.state(&ch.store, 5_000).await.unwrap();
            assert!(asks(&before).is_empty());
        }
        ch.give_key(&mut wren.access);
        wren.look_again();
        let after = wren.state(&ch.store, 5_000).await.unwrap();
        assert_eq!(asks(&after), [2]);
        let mut fresh = ch.seat(&ch.access.id, true);
        let whole = fresh.state(&ch.store, 5_000).await.unwrap();
        assert!(after.state == whole.state);

        ch.store
            .with(|db| db.execute_batch("DELETE FROM log WHERE seq < 3"))
            .unwrap();
        let mut again = ch.seat(&ch.access.id, true);
        for _ in 0..2 {
            again.look_again();
            let filled = again.state(&ch.store, 5_000).await.unwrap();
            assert!(filled.state == whole.state);
        }
    }

    #[tokio::test]
    async fn a_missing_start_read_while_the_key_was_away_is_filled_by_the_same_session() {
        for trimmed in [false, true] {
            let ch = Channel::new().await;
            ch.read(&mut ch.seat(&ch.access.id, true)).await;
            let gone = "DELETE FROM log WHERE seq < 3";
            ch.store.with(|db| db.execute_batch(gone)).unwrap();
            let mut crow = ch.seat(&ch.crow, true);
            ch.hide_keys(true);
            assert_eq!(ch.read(&mut crow).await, [1, 2, 3]);
            assert_eq!(ch.saved(), [3]);
            ch.hide_keys(false);
            if trimmed {
                let base = json!({ "n": 2 });
                let trim = Change::Trim { base: &base };
                assert!(ch.store.log_change("ROOM", trim).unwrap());
            }
            ch.read(&mut crow).await;
            let whole = if trimmed { vec![3] } else { vec![1, 2, 3] };
            assert_eq!(ch.saved(), whole);
        }
    }

    #[tokio::test]
    async fn a_late_replay_between_noting_and_saving_takes_no_note_away() {
        let ch = Channel::new().await;
        let later = ch.served.lock().unwrap().envs.split_off(1);
        let mut ahead = ch.seat(&ch.access.id, false);
        assert_eq!(ch.read(&mut ahead).await, [1]);
        let one = ch.store.log_read(ch.dir.path(), "ROOM").unwrap();
        ch.served.lock().unwrap().envs.extend(later);
        let noted = BTreeMap::from([(2, 1)]);
        let none = BTreeSet::new();
        ch.store.note_unopened("ROOM", &noted, &none).unwrap();
        ahead.unopened.waiting.insert(2, 1);
        ahead.unopened.noted.insert(2);
        let late = Change::Replay {
            head: 1,
            rows: &one,
        };
        assert!(!ch.store.log_change("ROOM", late).unwrap());
        assert_eq!(ch.read(&mut ahead).await, [3]);
        assert_eq!(ch.saved(), [1, 3]);
        assert_eq!(ch.noted(), [(2, 1)]);
        assert_eq!(ch.read(&mut ch.seat(&ch.crow, true)).await, [1, 2, 3]);
        assert_eq!(ch.saved(), [1, 2, 3]);
    }

    #[test]
    fn a_row_somebody_saved_past_is_put_in_its_place() {
        let store = Store::memory().unwrap();
        let home = tempfile::tempdir().unwrap();
        let saved = || store.log_read(home.path(), "ROOM").unwrap();
        let four = rows(&[1, 2, 3, 4]);
        store.log_append("ROOM", &rows(&[1, 3])).unwrap();
        store.log_append("ROOM", &four[1..]).unwrap();
        assert_eq!(saved(), four);
        let base = json!({ "n": 2 });
        let trim = Change::Trim { base: &base };
        assert!(store.log_change("ROOM", trim).unwrap());
        store.log_append("ROOM", &four).unwrap();
        assert_eq!(saved(), four[2..]);
    }

    #[test]
    fn nothing_the_saved_base_covers_is_written_again() {
        let four = rows(&[1, 2, 3, 4]);
        for kept in [&four[..0], &four[..3]] {
            let store = Store::memory().unwrap();
            let home = tempfile::tempdir().unwrap();
            let saved = || store.log_read(home.path(), "ROOM").unwrap();
            store.log_append("ROOM", kept).unwrap();
            let base = json!({ "n": 2 });
            let keep = Change::KeepBase { base: &base };
            let trim = Change::Trim { base: &base };
            for change in [keep, trim] {
                assert!(store.log_change("ROOM", change).unwrap());
            }
            let merge = Change::Merge { rows: &four[..3] };
            assert!(store.log_change("ROOM", merge).unwrap());
            assert_eq!(saved(), four[2..3]);
            assert!(store.log_append("ROOM", &four).unwrap());
            assert_eq!(saved(), four[2..]);
        }
        let store = Store::memory().unwrap();
        let home = tempfile::tempdir().unwrap();
        let base = json!({ "n": 5 });
        let keep = Change::KeepBase { base: &base };
        assert!(store.log_change("ROOM", keep).unwrap());
        assert!(store.log_append("ROOM", &rows(&[4, 5, 6])).unwrap());
        assert_eq!(store.log_read(home.path(), "ROOM").unwrap(), rows(&[6]));
    }

    #[test]
    fn a_covered_row_that_disagrees_sets_nothing_aside() {
        for (n, aside) in [(1, false), (0, true)] {
            let store = Store::memory().unwrap();
            let home = tempfile::tempdir().unwrap();
            let letter =
                |rts: i64| json!({ "seq": 1, "pk": "p", "rts": rts, "ev": { "op": "room.msg" } });
            store.log_append("ROOM", &[letter(1)]).unwrap();
            let base = json!({ "n": n });
            let keep = Change::KeepBase { base: &base };
            assert!(store.log_change("ROOM", keep).unwrap());
            let merge = Change::Merge { rows: &[letter(2)] };
            assert!(store.log_change("ROOM", merge).unwrap());
            assert_eq!(store.log_load(home.path(), "ROOM").unwrap().aside, aside);
        }
    }

    #[test]
    fn a_late_replay_never_shortens_what_is_saved() {
        let store = Store::memory().unwrap();
        let home = tempfile::tempdir().unwrap();
        let saved = || store.log_read(home.path(), "ROOM").unwrap();
        let replay = |head: i64, rows: &[Value]| {
            let change = Change::Replay { head, rows };
            store.log_change("ROOM", change).unwrap()
        };
        let four = rows(&[1, 2, 3, 4]);
        assert!(replay(3, &four[..3]));
        assert!(!replay(1, &four[..1]));
        assert_eq!(saved(), four[..3]);
        store.log_append("ROOM", &four).unwrap();
        assert_eq!(saved(), four);
        let base = json!({ "n": 5 });
        let keep = Change::KeepBase { base: &base };
        assert!(store.log_change("ROOM", keep).unwrap());
        assert!(!replay(4, &four));
        assert!(store.base_read(home.path(), "ROOM").unwrap().is_some());
    }

    #[test]
    fn a_replay_keeps_the_note_of_what_it_could_not_open() {
        let store = Store::memory().unwrap();
        let noted = BTreeMap::from([(2, 1), (3, 1)]);
        let none = BTreeSet::new();
        store.note_unopened("ROOM", &noted, &none).unwrap();
        let opened = rows(&[1, 3]);
        let replay = Change::Replay {
            head: 3,
            rows: &opened,
        };
        assert!(store.log_change("ROOM", replay).unwrap());
        assert_eq!(store.unopened("ROOM").unwrap(), BTreeMap::from([(2, 1)]));
    }

    #[tokio::test]
    async fn whoever_loaded_a_history_that_was_emptied_since_writes_nothing_more() {
        let old = [json!({
            "v": 1, "id": "a", "from": "w", "kind": "msg", "body": "", "ts": 1, "seq": 2,
            "sigOk": true, "newer": { "op": "msg.edit" },
        })];
        for wiped in [false, true] {
            let ch = Channel::new().await;
            let last = ch.served.lock().unwrap().envs.split_off(2);
            ch.store.log_append("ROOM", &old).unwrap();
            let mut wren = ch.seat(&ch.access.id, true);
            ch.hide_keys(true);
            wren.cached(&ch.store).unwrap();
            assert_eq!((ch.saved(), wren.saved()), (vec![2], 2));
            if wiped {
                ch.store.log_forget(ch.dir.path(), "ROOM").unwrap();
            }
            ch.hide_keys(false);
            let mut crow = ch.seat(&ch.crow, true);
            crow.cached(&ch.store).unwrap();
            assert!(ch.saved().is_empty());
            ch.served.lock().unwrap().envs.extend(last);
            ch.read(&mut wren).await;
            assert!(ch.saved().is_empty(), "{wiped}");
            assert_eq!(ch.read(&mut crow).await, [1, 2, 3], "{wiped}");
            assert_eq!(ch.saved(), [1, 2, 3], "{wiped}");
        }
    }

    #[test]
    fn a_late_clear_leaves_what_was_saved_under_the_newer_rules() {
        let store = Store::memory().unwrap();
        let home = tempfile::tempdir().unwrap();
        let one = rows(&[1]);
        store.log_append("ROOM", &one).unwrap();
        let noted = BTreeMap::from([(2, 1)]);
        let none = BTreeSet::new();
        store.note_unopened("ROOM", &noted, &none).unwrap();
        assert!(store.log_clear("ROOM").unwrap().is_none());
        assert_eq!(store.log_read(home.path(), "ROOM").unwrap(), one);
        assert_eq!(store.unopened("ROOM").unwrap(), noted);
    }

    #[test]
    fn nothing_is_noted_for_a_channel_that_was_left_until_a_key_is_back() {
        let store = Store::memory().unwrap();
        let home = tempfile::tempdir().unwrap();
        let new = BTreeMap::from([(2, 1)]);
        let note = || {
            let done = store.note_unopened("ROOM", &new, &BTreeSet::new());
            let noted = store.unopened("ROOM").unwrap();
            assert_eq!(done.unwrap().is_some(), !noted.is_empty());
            noted
        };
        assert_eq!(note(), new);
        store.log_forget(home.path(), "ROOM").unwrap();
        assert!(note().is_empty());
        let keys = super::super::people::identity_dir(home.path(), "ROOM");
        std::fs::create_dir_all(&keys).unwrap();
        assert!(note().is_empty(), "a folder alone is no key");
        std::fs::write(keys.join("ash.json"), r#"{"name":"ash","pk":"ash-pk"}"#).unwrap();
        let channels = r#"{"channels":{"main":{"roomId":"ROOM"}}}"#;
        std::fs::write(home.path().join("config.json"), channels).unwrap();
        assert_eq!(note(), new);
    }

    #[tokio::test]
    async fn the_note_of_the_client_before_this_daemon_is_taken_over() {
        let notes: [(&[u8], Vec<i64>); 4] = [
            (b"[[2,1]]", vec![1, 3]),
            (b"[[\"", vec![]),
            (b"", vec![]),
            (b"\xff\xfe", vec![]),
        ];
        for (note, saved) in notes {
            let ch = Channel::new().await;
            ch.read(&mut ch.seat(&ch.access.id, false)).await;
            let rows = ch.store.log_read(ch.dir.path(), "ROOM").unwrap();
            let home = tempfile::tempdir().unwrap();
            let cache = home.path().join("cache");
            std::fs::create_dir_all(&cache).unwrap();
            let lines: Vec<String> = rows.iter().map(Value::to_string).collect();
            std::fs::write(cache.join("ROOM.jsonl"), lines.join("\n") + "\n").unwrap();
            std::fs::write(cache.join("ROOM.jsonl.unopened"), note).unwrap();
            let store = Store::open(&home.path().join("kiwi.db")).unwrap();
            let loaded = store.log_load(home.path(), "ROOM").unwrap();
            let seqs: Vec<i64> = loaded
                .log
                .iter()
                .filter_map(|m| m["seq"].as_i64())
                .collect();
            assert_eq!(seqs, saved);
            let waits = if saved.is_empty() {
                vec![]
            } else {
                vec![(2, 1)]
            };
            assert_eq!(loaded.unopened.into_iter().collect::<Vec<_>>(), waits);
        }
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
