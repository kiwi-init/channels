//! One seat's session on one channel: port of packages/cli/src/agent/state.ts
//! (SessionState). The daemon holds one per hosted seat; `cmd` and `hook` both read
//! through it. It keeps the decrypted log (cached in kiwi.db), the fold base, the
//! rooms and guard floors, and folds them with kiwi-core.

use super::history::{self, Access};
use super::receive::Reader;
use super::relay_api::Refusal;
use crate::store::Store;
use kiwi_core::ChannelState;
use kiwi_core::state::fold::fold_with_base;
use kiwi_core::state::types::{FoldBase, GuardFloor, RoomsFloor, Roster};
use kiwi_core::wire::{Message, older_rules};
use serde_json::Value;
use std::path::PathBuf;

fn last_seq(log: &[Message]) -> i64 {
    log.last().map(|m| m.seq).unwrap_or(0)
}

/// state.ts outgrownCache: a cached log holding events this build now reads, or a base
/// that skipped them, is folded again from the relay.
pub fn outgrown_cache(cached: &[Message], base: Option<&FoldBase>) -> bool {
    cached.iter().any(|m| {
        m.newer
            .as_ref()
            .and_then(|n| n.get("op"))
            .and_then(Value::as_str)
            .is_some_and(kiwi_proto::event::known_op)
    }) || base.is_some_and(|b| {
        kiwi_proto::message::outgrown(
            b.skipped.unwrap_or(false),
            b.folded.map(|f| f.max(0) as u64),
        )
    })
}

/// One seat's view of one channel.
pub struct Session {
    pub alias: String,
    pub home: PathBuf,
    pub access: Access,
    pub reader: Reader,
    log: Option<Vec<Message>>,
    saved: i64,
    owed: i64,
    pub(crate) base: Option<FoldBase>,
    partial: bool,
    /// Fetched once per look: a sync after that trusts the log unless it is owed more.
    fetched: bool,
    pub rooms_floor: Option<Option<RoomsFloor>>,
    pub guard_floor: Option<Option<GuardFloor>>,
    marked_to: i64,
    marks_unknown: bool,
}

impl Session {
    pub fn new(alias: &str, home: PathBuf, access: Access) -> Session {
        let reader = Reader::new(&access.room, &access.id.name, access.id.xsk.as_deref());
        Session {
            alias: alias.to_string(),
            home,
            access,
            reader,
            log: None,
            saved: 0,
            owed: 0,
            base: None,
            partial: false,
            fetched: false,
            rooms_floor: None,
            guard_floor: None,
            marked_to: 0,
            marks_unknown: false,
        }
    }

    pub fn me(&self) -> &str {
        &self.access.id.name
    }

    /// The relay took a message of ours at `seq`: the next sync fetches up to it.
    pub fn owe(&mut self, seq: i64) {
        self.owed = self.owed.max(seq);
    }

    /// A new look: the next sync asks the relay again.
    pub fn look_again(&mut self) {
        self.fetched = false;
    }

    fn room(&self) -> String {
        self.access.room.clone()
    }

    fn cached(&mut self, store: &Store) -> Result<(), Refusal> {
        if self.log.is_some() {
            return Ok(());
        }
        let room = self.room();
        let read = |v: Vec<Value>| -> Vec<Message> {
            v.into_iter()
                .filter_map(|m| serde_json::from_value(m).ok())
                .collect()
        };
        let cached = read(store.log_read(&self.home, &room).unwrap_or_default());
        let base: Option<FoldBase> = store
            .base_read(&self.home, &room)
            .ok()
            .flatten()
            .and_then(|b| kiwi_core::base_wire::base_from_wire(&b));
        if outgrown_cache(&cached, base.as_ref()) {
            let _ = store.log_replace(&room, &[]);
            let _ = store.base_drop(&room);
            self.log = Some(Vec::new());
            return Ok(());
        }
        self.saved = self.saved.max(last_seq(&cached));
        if self.base.is_none() {
            self.base =
                base.map(|b| kiwi_core::private_room::open_base_rooms(&mut self.reader.rooms, &b));
        }
        let settled: Vec<Message> = cached
            .iter()
            .map(|m| {
                if m.op().is_some_and(|op| op.starts_with("room.")) {
                    self.reader.settle(m)
                } else {
                    m.clone()
                }
            })
            .collect();
        self.log = Some(settled);
        Ok(())
    }

    /// history.ts openRooms: a base's rooms learned, and its private rooms opened for us.
    fn open_rooms(&mut self, base: &FoldBase) -> FoldBase {
        self.reader.learn_base(&base.rooms);
        if self.reader.rooms.xsk.is_none() || base.secret.as_ref().is_none_or(Vec::is_empty) {
            return base.clone();
        }
        kiwi_core::private_room::open_base_rooms(&mut self.reader.rooms, base)
    }

    /// snapshots.ts snapshot: the owner's sealed snapshot, opened, with its rooms.
    async fn snapshot(&mut self, now: i64) -> Option<FoldBase> {
        let sealed = super::info::sealed_snapshot(&self.access).await.ok()??;
        let e = sealed.get("e").and_then(Value::as_i64).unwrap_or(0);
        if self.access.key(e).is_none() {
            let _ = self.access.refresh_keys(now).await;
        }
        let a = &self.access;
        let base = kiwi_core::snapshot::open_snapshot(&a.room, &a.owner_pk, &a.keys, &sealed)?;
        Some(self.open_rooms(&base))
    }

    /// Opened envelopes as messages, settled into the room cache.
    fn read_page(&mut self, page: &history::Page) -> Vec<Message> {
        let mut out = Vec::with_capacity(page.opened.len());
        for o in &page.opened {
            if let Some(m) = self.reader.message(o) {
                out.push(self.reader.settle(&m));
            }
        }
        for s in &page.malformed {
            self.reader.malformed.insert(*s);
        }
        out
    }

    /// The whole log from seq 1, when the relay still has it all (wholeLog).
    async fn whole_log(&mut self, now: i64) -> Option<Vec<Message>> {
        let page = history::history(&mut self.access, 0, now).await.ok()?;
        let messages = self.read_page(&page);
        kiwi_core::wire::decoded_whole(page.head, &messages).then_some(messages)
    }

    /// state.ts sync: the log brought up to the relay's head, cached in kiwi.db.
    pub async fn sync(&mut self, store: &Store, now: i64) -> Result<Vec<Message>, Refusal> {
        self.cached(store)?;
        let room = self.room();
        if self.base.as_ref().is_some_and(|b| older_rules(b.rules))
            && let Some(whole) = self.whole_log(now).await
        {
            self.base = None;
            self.saved = last_seq(&whole);
            let _ = store.log_replace(&room, &to_values(&whole));
            let _ = store.base_drop(&room);
            self.log = Some(whole);
        }
        let log = self.log.clone().unwrap_or_default();
        let first = log.first().map(|m| m.seq);
        let floor = self.base.as_ref().map(|b| b.n).unwrap_or(0);
        let holed = first.is_some_and(|f| f > floor + 1);
        if holed || !self.fetched || last_seq(&log) < self.owed {
            let offered = if self.base.is_none() && first.is_none_or(|f| f > 1) {
                self.snapshot(now).await
            } else {
                None
            };
            let whole = match &offered {
                Some(o) if older_rules(o.rules) => self.whole_log(now).await,
                _ => None,
            };
            let fetched = if whole.is_some() { None } else { offered };
            let floor = self
                .base
                .as_ref()
                .or(fetched.as_ref())
                .map(|b| b.n)
                .unwrap_or(0);
            let hole = first.is_some_and(|f| f > floor + 1);
            let from = if hole {
                floor
            } else {
                last_seq(&log).max(floor)
            };
            let page = match whole {
                Some(w) if from == 0 => (w, None),
                _ => {
                    let p = history::history(&mut self.access, from, now).await?;
                    let first = p.first;
                    (self.read_page(&p), first)
                }
            };
            let (fresh_msgs, page_first) = page;
            let gap = page_first.is_some_and(|f| f > from + 1);
            if gap {
                self.partial = true;
                self.base = None;
                let _ = store.base_drop(&room);
            } else if let Some(f) = fetched {
                let _ = store.base_keep(&room, &kiwi_core::base_wire::to_wire(&f));
                if self.base.is_none() {
                    self.base = Some(f);
                }
            }
            let mut next = log;
            if hole {
                let mut by_seq: std::collections::BTreeMap<i64, Message> =
                    next.into_iter().map(|m| (m.seq, m)).collect();
                for m in fresh_msgs {
                    by_seq.insert(m.seq, m);
                }
                next = by_seq.into_values().collect();
                let _ = store.log_replace(&room, &to_values(&next));
                self.saved = last_seq(&next);
            } else {
                let top = last_seq(&next);
                next.extend(fresh_msgs.into_iter().filter(|m| m.seq > top));
            }
            self.log = Some(next);
            self.fetched = true;
        }
        let log = self.log.clone().unwrap_or_default();
        let unsaved: Vec<Message> = log.iter().filter(|m| m.seq > self.saved).cloned().collect();
        if !unsaved.is_empty() {
            let _ = store.log_append(&room, &to_values(&unsaved));
            self.saved = self.saved.max(last_seq(&unsaved));
        }
        Ok(log)
    }

    /// foldOnce: the channel's state from the log, the roster and the floors.
    pub fn fold(&self, messages: &[Message], roster: &Roster, now: i64) -> ChannelState {
        fold_with_base(
            messages,
            roster,
            now,
            self.rooms_floor.as_ref().and_then(Option::as_ref),
            self.guard_floor.as_ref().and_then(Option::as_ref),
            self.base.as_ref(),
            None,
        )
    }

    /// state.ts cursor: where this seat has read to; a seat with none starts at the head.
    pub async fn cursor(&mut self, store: &Store) -> Result<i64, Refusal> {
        let me = self.me().to_string();
        if let Ok(Some(c)) = store.cursor_read(&self.home, &self.alias, &me) {
            return Ok(c);
        }
        let head = super::info::head(&self.access).await?;
        let _ = store.cursor_write(&self.home, &self.alias, &me, head);
        Ok(head)
    }

    /// history.ts markRead: tell the relay this seat read up to `seq`, once per new high
    /// mark. A relay without `/read` is asked no more.
    pub async fn mark_read(&mut self, seq: i64) {
        if self.marks_unknown || seq <= self.marked_to || seq.unsigned_abs() >= 1u64 << 53 {
            return;
        }
        match super::info::mark_read(&self.access, seq).await {
            Ok(()) => self.marked_to = seq,
            Err(e) if e.text().to_ascii_lowercase().contains("not found") => {
                self.marks_unknown = true
            }
            Err(_) => {}
        }
    }

    /// Whether this session's view lost older messages to a gap the relay couldn't fill.
    pub fn partial(&self) -> bool {
        self.partial
    }
}

fn to_values(ms: &[Message]) -> Vec<Value> {
    ms.iter()
        .filter_map(|m| serde_json::to_value(m).ok())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn envelope(id: &kiwi_proto::Identity, key: &str, seq: i64, body: &str) -> Value {
        let p = id
            .sign(json!({"v": 1, "id": format!("m{seq}"), "from": id.name, "kind": "msg", "body": body, "ts": 1}).as_object().unwrap())
            .unwrap();
        let s = kiwi_proto::crypto::seal(key, "ROOM", &Value::Object(p), false).unwrap();
        json!({"seq": seq, "ts": 1000 + seq, "iv": s.iv, "ct": s.ct})
    }

    /// A relay stand-in answering `/messages` with seqs above `since`, up to `head`.
    async fn relay(envs: Vec<Value>) -> (String, tokio::task::JoinHandle<()>) {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        let h = tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = l.accept().await else {
                    return;
                };
                let mut buf = vec![0u8; 8192];
                let n = s.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let since: i64 = req
                    .split("since=")
                    .nth(1)
                    .and_then(|r| r.split(['&', ' ']).next())
                    .and_then(|x| x.parse().ok())
                    .unwrap_or(0);
                let list: Vec<&Value> = envs
                    .iter()
                    .filter(|e| e["seq"].as_i64().unwrap() > since)
                    .collect();
                let body = json!({"messages": list, "head": envs.len()}).to_string();
                let res = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = s.write_all(res.as_bytes()).await;
            }
        });
        (url, h)
    }

    #[tokio::test]
    async fn syncs_caches_and_folds() {
        let id = kiwi_proto::Identity::generate("wren");
        let key = kiwi_proto::crypto::new_channel_key();
        let envs: Vec<Value> = (1..=3)
            .map(|s| envelope(&id, &key, s, &format!("hi {s}")))
            .collect();
        let (url, server) = relay(envs).await;
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("kiwi.db")).unwrap();
        let access = Access {
            relay: url,
            room: "ROOM".into(),
            owner_pk: String::new(),
            epoch: 0,
            keys: json!({"0": key}).as_object().cloned().unwrap(),
            id: id.clone(),
        };
        let mut s = Session::new("ch", dir.path().to_path_buf(), access.clone());
        let log = s.sync(&store, 5_000).await.unwrap();
        assert_eq!(log.iter().map(|m| m.seq).collect::<Vec<_>>(), vec![1, 2, 3]);
        assert_eq!(store.log_last("ROOM").unwrap(), 3);

        // A second session starts from the cache, and the relay has nothing newer.
        let mut again = Session::new("ch", dir.path().to_path_buf(), access);
        let log = again.sync(&store, 5_000).await.unwrap();
        assert_eq!(log.len(), 3);
        let state = again.fold(&log, &Roster::default(), 5_000);
        assert_eq!(state.head, 3);
        server.abort();
    }

    #[test]
    fn newer_events_outgrow_the_cache() {
        let m: Message = serde_json::from_value(json!({"v": 1, "id": "a", "from": "w", "kind": "msg", "body": "", "ts": 1, "seq": 1, "sigOk": true, "newer": {"op": "msg.edit"}})).unwrap();
        assert!(outgrown_cache(&[m], None));
    }
}
