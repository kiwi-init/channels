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

/// state.ts CACHE_TRIM_AT, CACHE_KEEP, UNREAD_KEPT.
const CACHE_TRIM_AT: usize = 800;
const CACHE_KEEP: usize = 300;
const UNREAD_KEPT: usize = 800;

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
    roster: Option<Roster>,
    /// The seq of the newest membership message the roster was read after.
    members_at: i64,
    healed: bool,
    rooms_checked_at: i64,
    roster_checked_at: i64,
    /// What this seat has seen signed (`seenSettingsAt`), so a relay can't serve older settings.
    pub seen_marks: serde_json::Map<String, Value>,
    /// The owner's settings ask for packed (deflated) payloads.
    pub(crate) packs: bool,
    /// The seat's live stream in this daemon, when it hosts one (state.ts daemonPeek).
    pub live: Option<Box<dyn crate::live::Peek>>,
    /// What the stream said at the last sync.
    seen: Option<crate::live::Probe>,
    /// The stream's roster/info changes this session's roster and floors were read at.
    changes_at: Option<u64>,
}

/// A look at the channel: the log as held and the state folded from it.
pub struct View {
    pub messages: Vec<Message>,
    pub state: ChannelState,
}

/// What `unread` found, and what to commit once it has been shown.
pub struct Unread {
    pub messages: Vec<Message>,
    pub state: ChannelState,
    since: i64,
    held: Option<i64>,
}

impl Unread {
    /// Where `commit` would move the cursor: past what was shown (`shown_to`, or all of it),
    /// short of a held message.
    pub fn reach(&self, shown_to: Option<i64>) -> i64 {
        let reach = shown_to.unwrap_or(self.state.head);
        self.since.max(match self.held {
            Some(h) => reach.min(h - 1),
            None => reach,
        })
    }

    /// The cursor these unread lines start after.
    pub fn since(&self) -> i64 {
        self.since
    }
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
            roster: None,
            members_at: 0,
            healed: false,
            rooms_checked_at: 0,
            roster_checked_at: 0,
            seen_marks: serde_json::Map::new(),
            packs: false,
            live: None,
            seen: None,
            changes_at: None,
        }
    }

    pub fn me(&self) -> &str {
        &self.access.id.name
    }

    /// The relay took a message of ours at `seq`: the next sync fetches up to it.
    pub fn owe(&mut self, seq: i64) {
        self.owed = self.owed.max(seq);
    }

    /// ch.onSent: a message of ours the relay took at `seq`. When it is the next one, it
    /// joins the log as it will read back; otherwise the next sync fetches up to it.
    pub(crate) fn sent(&mut self, store: &Store, seq: i64, opened: Option<history::Opened>) {
        let _ = store;
        let log = self.log.get_or_insert_with(Vec::new);
        let next = last_seq(log) + 1 == seq;
        let m = opened
            .filter(|_| next)
            .and_then(|o| self.reader.message(&o))
            .map(|m| self.reader.settle(&m));
        match m {
            Some(m) => self.log.get_or_insert_with(Vec::new).push(m),
            None => self.owe(seq),
        }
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
        // state.ts `current`: the room's head says the log already holds everything. Only
        // then is the log trusted without a /messages read; otherwise every command reads
        // history, and the relay answers "too many history reads" at 120 a minute. The
        // seat's live stream in this daemon knows the head without asking the relay (the
        // daemon's peek); a seat with none asks with one GET /, which no history read
        // counts against.
        self.seen = match &self.live {
            Some(l) => l.peek().await,
            None => None,
        };
        let head = match self.seen {
            Some(p) => Some(p.head),
            None => super::info::head(&self.access).await.ok(),
        };
        let current =
            !holed && head.is_some_and(|h| h <= last_seq(&log)) && last_seq(&log) >= self.owed;
        if !current && (holed || !self.fetched || last_seq(&log) < self.owed) {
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

    /// commitDelivered (hooks/delivered.ts): the seat's cursor moves up to what its listeners
    /// handed the session, and the relay hears it read.
    pub async fn commit_delivered(&mut self, store: &Store, upto: i64) {
        let me = self.me().to_string();
        let behind = store
            .cursor_read(&self.home, &self.alias, &me)
            .ok()
            .flatten()
            .unwrap_or(0)
            < upto;
        if behind {
            let _ = store.cursor_write(&self.home, &self.alias, &me, upto);
        }
        self.mark_read(upto).await;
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

    fn is_owner(&self) -> bool {
        !self.access.owner_pk.is_empty() && self.access.id.pk == self.access.owner_pk
    }

    /// state.ts members: the roster, read once and again on `refresh`.
    pub async fn members(&mut self, store: &Store, refresh: bool) -> Result<Roster, Refusal> {
        if let (Some(r), false) = (&self.roster, refresh) {
            return Ok(r.clone());
        }
        let owner = self.is_owner();
        let records = super::members::fetch(&mut self.access, store, &self.home, owner).await?;
        let roster = kiwi_core::member_record::roster_of_records(&records);
        self.roster = Some(roster.clone());
        Ok(roster)
    }

    /// settings.ts rooms() and guard(), from one `/info`. A floor the relay can't give
    /// stays unknown (None) and is asked for again next time.
    async fn floors(&mut self, again: bool) {
        if !again && self.rooms_floor.is_some() && self.guard_floor.is_some() {
            return;
        }
        let Ok(info) = super::info::info(&self.access).await else {
            return;
        };
        let settings = super::info::settings(&mut self.access, &info, &mut self.seen_marks).await;
        let o = settings.map(Value::Object);
        self.packs = o
            .as_ref()
            .and_then(|o| o.get("compress"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if again || self.rooms_floor.is_none() {
            self.rooms_floor = Some(o.as_ref().and_then(kiwi_core::settings::rooms));
        }
        if self.guard_floor.is_none() {
            self.guard_floor = Some(o.as_ref().and_then(kiwi_core::settings::guard));
        }
    }

    /// state.ts state: synced, with the roster and the floors, folded. A base that a
    /// newer roster shows was poisoned is dropped once and the log read again; a fold that
    /// meets rooms or members it doesn't know asks the relay again and folds once more.
    pub async fn state(&mut self, store: &Store, now: i64) -> Result<View, Refusal> {
        let mut messages = self.sync(store, now).await?;
        // state.ts: the daemon's rows are kept while its stream heard no roster, info or
        // epoch frame; once it has, the roster and the floors are read again.
        let changed = match (self.seen, self.changes_at) {
            (Some(p), Some(at)) => p.changes != at,
            _ => false,
        };
        if let Some(p) = self.seen {
            self.changes_at = Some(p.changes);
        }
        let mut roster = match changed {
            true => match self.members(store, true).await {
                Ok(r) => r,
                Err(_) => self.members(store, false).await?,
            },
            false => self.members(store, false).await?,
        };
        if changed {
            self.floors(true).await;
        }
        // state.ts: a membership message past the roster's read (a leave, a new member) asks the
        // relay again for the roster and the room's info, once for each such message.
        let moved = messages.iter().any(|m| {
            m.seq > self.members_at
                && m.op().is_some_and(|op| {
                    matches!(
                        op,
                        "room.leave" | "room.members" | "room.create" | "room.seal"
                    )
                })
        });
        if moved {
            self.members_at = last_seq(&messages);
            if let Ok(fresh) = self.members(store, true).await {
                roster = fresh;
            }
            self.floors(true).await;
        }
        if !self.healed
            && self
                .base
                .as_ref()
                .is_some_and(|b| kiwi_core::agent_state::poisoned(b, &roster))
        {
            self.healed = true;
            let _ = store.base_drop(&self.room());
            self.base = None;
            self.look_again();
            messages = self.sync(store, now).await?;
        }
        self.floors(false).await;
        let since = self.base.as_ref().map(|b| b.n).unwrap_or(0);
        let mut state = self.fold(&messages, &roster, now);
        let unknown_room = state
            .rejected
            .iter()
            .any(|(seq, why)| *seq > self.rooms_checked_at && why.starts_with("no room "));
        if unknown_room {
            self.rooms_checked_at = state.head;
            self.floors(true).await;
            state = self.fold(&messages, &roster, now);
        }
        if kiwi_core::agent_state::strangers(
            state.rejected.iter().map(|(s, w)| (*s, w.as_str())),
            since.max(self.roster_checked_at),
        ) {
            self.roster_checked_at = state.head;
            if let Ok(fresh) = self.members(store, true).await {
                roster = fresh;
                state = self.fold(&messages, &roster, now);
            }
        }
        if let Some(trimmed) = self.trim(store, &messages, &roster, since, now) {
            messages = trimmed;
        }
        Ok(View { messages, state })
    }

    /// state.ts: a cache past CACHE_TRIM_AT messages above its base folds all but its newest
    /// CACHE_KEEP into a local base, keeps that base, and drops what it covers (Cache.trim,
    /// keepTail). The seat's unread messages under the new base stay in the log held here,
    /// up to UNREAD_KEPT of them. Returns the log as held after the trim.
    fn trim(
        &mut self,
        store: &Store,
        messages: &[Message],
        roster: &Roster,
        since: i64,
        now: i64,
    ) -> Option<Vec<Message>> {
        let above: Vec<Message> = messages.iter().filter(|m| m.seq > since).cloned().collect();
        if above.len() <= CACHE_TRIM_AT || self.partial {
            return None;
        }
        let mut older: Option<FoldBase> = None;
        let mut keep = |b: FoldBase| older = Some(b);
        fold_with_base(
            &above[..above.len() - CACHE_KEEP],
            roster,
            now,
            self.rooms_floor.as_ref().and_then(Option::as_ref),
            self.guard_floor.as_ref().and_then(Option::as_ref),
            self.base.as_ref(),
            Some(&mut keep),
        );
        let older = older?;
        if kiwi_core::agent_state::strangers(
            older.rejected.iter().map(|(s, w)| (*s, w.as_str())),
            since,
        ) || older.n <= since
        {
            return None;
        }
        store
            .log_trim(&self.room(), &kiwi_core::base_wire::to_wire(&older))
            .ok()?;
        let me = self.me().to_string();
        let read_to = store
            .cursor_read(&self.home, &self.alias, &me)
            .ok()
            .flatten()
            .unwrap_or(older.n);
        let seen = store
            .seen_read(&self.home, &self.alias, &me)
            .unwrap_or_default();
        let log = self.log.take().unwrap_or_default();
        let unread: Vec<Message> = log
            .iter()
            .filter(|m| m.seq > read_to && m.seq <= older.n && !seen.contains(&m.seq))
            .cloned()
            .collect();
        let kept = &unread[unread.len().saturating_sub(UNREAD_KEPT)..];
        let mut next: Vec<Message> = kept.to_vec();
        next.extend(log.into_iter().filter(|m| m.seq > older.n));
        self.base = Some(older);
        self.log = Some(next.clone());
        Some(next)
    }

    /// state.ts unread: what this seat hasn't read and wants, past its cursor and seen set.
    /// Nothing moves until `commit`.
    pub async fn unread(
        &mut self,
        store: &Store,
        now: i64,
        d: &kiwi_core::agent_state::Delivery,
    ) -> Result<Unread, Refusal> {
        use kiwi_core::agent_state::{narrows, wants};
        let since = self.cursor(store).await?;
        let View { messages, state } = self.state(store, now).await?;
        let me = self.me().to_string();
        let seen = store
            .seen_read(&self.home, &self.alias, &me)
            .unwrap_or_default();
        let fresh = |m: &&Message| m.seq > since && !seen.contains(&m.seq);
        let unread: Vec<Message> = messages
            .iter()
            .filter(fresh)
            .filter(|m| wants(&me, m, Some(&state), d))
            .cloned()
            .collect();
        let all = kiwi_core::agent_state::Delivery::default();
        let held = if narrows(d) {
            messages
                .iter()
                .filter(fresh)
                .find(|m| wants(&me, m, Some(&state), &all) && !wants(&me, m, Some(&state), d))
                .map(|m| m.seq)
        } else {
            None
        };
        Ok(Unread {
            messages: unread,
            state,
            since,
            held,
        })
    }

    /// state.ts unreadCount: how many messages this seat hasn't read and wants, with no
    /// delivery narrowing; nothing moves.
    pub async fn unread_count(&mut self, store: &Store, now: i64) -> Result<usize, Refusal> {
        let all = kiwi_core::agent_state::Delivery::default();
        Ok(self.unread(store, now, &all).await?.messages.len())
    }

    /// The commit of an unread look: the cursor moves past what was shown (up to
    /// `shown_to`, or everything), never past a message held back for another delivery;
    /// shown messages beyond it are marked seen; the relay hears the last one read.
    pub async fn commit(&mut self, store: &Store, u: &Unread, shown_to: Option<i64>) {
        let shown: Vec<&Message> = u
            .messages
            .iter()
            .filter(|m| shown_to.is_none_or(|t| m.seq <= t))
            .collect();
        let last = shown.last().map(|m| m.seq);
        let reach = shown_to.unwrap_or(u.state.head);
        let up_to = u.since.max(match u.held {
            Some(h) => reach.min(h - 1),
            None => reach,
        });
        let ahead: Vec<i64> = shown.iter().map(|m| m.seq).filter(|s| *s > up_to).collect();
        let me = self.me().to_string();
        let _ = store.cursor_write(&self.home, &self.alias, &me, up_to);
        if !ahead.is_empty() {
            let _ = store.seen_mark(&self.home, &self.alias, &me, &ahead);
        }
        if let Some(l) = last {
            self.mark_read(l).await;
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
        relay_with(envs, json!([])).await
    }

    fn record(owner: &kiwi_proto::Identity, key: &str, who: &kiwi_proto::Identity) -> Value {
        let mut rec = json!({"room": "ROOM", "member": who.pk, "mxpk": who.xpk, "name": who.name, "kind": "agent", "at": 1});
        if who.pk == owner.pk {
            rec["owner"] = json!(true);
            rec["kind"] = json!("human");
        }
        let signed = Value::Object(owner.sign(rec.as_object().unwrap()).unwrap()).to_string();
        let sealed = kiwi_proto::crypto::seal_with(
            key,
            &signed,
            &kiwi_core::member_record::record_ad("ROOM"),
        )
        .unwrap();
        json!({"pk": who.pk, "xpk": who.xpk, "rec": sealed, "e": 0, "active": 1})
    }

    async fn relay_with(envs: Vec<Value>, members: Value) -> (String, tokio::task::JoinHandle<()>) {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        let mut envs = envs;
        let mut blobs: std::collections::HashMap<String, Vec<u8>> = Default::default();
        let h = tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = l.accept().await else {
                    return;
                };
                let mut buf = Vec::new();
                let mut chunk = vec![0u8; 8192];
                loop {
                    let n = s.read(&mut chunk).await.unwrap_or(0);
                    buf.extend_from_slice(&chunk[..n]);
                    let text = String::from_utf8_lossy(&buf).to_string();
                    let Some(end) = text.find("\r\n\r\n") else {
                        if n == 0 { break } else { continue }
                    };
                    let len: usize = text[..end]
                        .lines()
                        .find_map(|l| {
                            l.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .map(|v| v.trim().parse().unwrap_or(0))
                        })
                        .unwrap_or(0);
                    if n == 0 || buf.len() >= end + 4 + len {
                        break;
                    }
                }
                let req = String::from_utf8_lossy(&buf).to_string();
                let head_end = buf
                    .windows(4)
                    .position(|w| w == b"\r\n\r\n")
                    .map_or(buf.len(), |e| e + 4);
                let blob_id = req
                    .split_whitespace()
                    .nth(1)
                    .and_then(|p| p.strip_prefix("/v1/rooms/ROOM/blobs/"))
                    .map(str::to_string);
                if let Some(id) = blob_id {
                    let (status, bytes) = if req.starts_with("PUT ") {
                        blobs.insert(id, buf[head_end..].to_vec());
                        ("200 OK", b"{}".to_vec())
                    } else {
                        match blobs.get(&id) {
                            Some(b) => ("200 OK", b.clone()),
                            None => ("404 Not Found", br#"{"error":"no such blob"}"#.to_vec()),
                        }
                    };
                    let head = format!(
                        "HTTP/1.1 {status}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                        bytes.len()
                    );
                    let _ = s.write_all(head.as_bytes()).await;
                    let _ = s.write_all(&bytes).await;
                    continue;
                }
                let body = if req.starts_with("GET /v1/rooms/ROOM/info") {
                    json!({"blobs": true, "files": true}).to_string()
                } else if req.starts_with("POST /v1/rooms/ROOM/messages") {
                    let sent: Value =
                        serde_json::from_str(req.split("\r\n\r\n").nth(1).unwrap_or("{}"))
                            .unwrap_or_default();
                    let seq = envs.len() as i64 + 1;
                    envs.push(json!({"seq": seq, "ts": 2000 + seq, "e": sent["e"], "iv": sent["iv"], "ct": sent["ct"]}));
                    json!({"seq": seq, "ts": 2000 + seq}).to_string()
                } else {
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
                    json!({"messages": list, "head": envs.len(), "members": members}).to_string()
                };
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

    #[tokio::test]
    async fn unread_then_commit_moves_the_cursor() {
        let ash = kiwi_proto::Identity::generate("ash");
        let key = kiwi_proto::crypto::new_channel_key();
        let envs: Vec<Value> = (1..=3)
            .map(|s| envelope(&ash, &key, s, &format!("@wren look {s}")))
            .collect();
        let wren = kiwi_proto::Identity::generate("wren");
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
        let mut s = Session::new("ch", dir.path().to_path_buf(), access);
        store.cursor_write(dir.path(), "ch", "wren", 1).unwrap();
        let d = kiwi_core::agent_state::Delivery::default();
        let u = s.unread(&store, 5_000, &d).await.unwrap();
        let seqs: Vec<i64> = u.messages.iter().map(|m| m.seq).collect();
        assert_eq!(seqs, vec![2, 3]);
        s.commit(&store, &u, None).await;
        assert_eq!(
            store.cursor_read(dir.path(), "ch", "wren").unwrap(),
            Some(u.state.head.max(1))
        );
        let again = s.unread(&store, 5_000, &d).await.unwrap();
        assert!(again.messages.is_empty());
        server.abort();
    }

    fn reply(id: &kiwi_proto::Identity, key: &str, seq: i64, body: &str, re: i64) -> Value {
        let p = id
            .sign(json!({"v": 1, "id": format!("m{seq}"), "from": id.name, "kind": "msg", "body": body, "re": [re], "ts": 1}).as_object().unwrap())
            .unwrap();
        let s = kiwi_proto::crypto::seal(key, "ROOM", &Value::Object(p), false).unwrap();
        json!({"seq": seq, "ts": 1000 + seq, "iv": s.iv, "ct": s.ct})
    }

    #[tokio::test]
    async fn replies_are_awaited_and_asks_closed() {
        let ash = kiwi_proto::Identity::generate("ash");
        let wren = kiwi_proto::Identity::generate("wren");
        let mallory = kiwi_proto::Identity::generate("ash");
        let key = kiwi_proto::crypto::new_channel_key();
        let members = json!([record(&ash, &key, &ash), record(&ash, &key, &wren)]);
        let envs = vec![
            {
                let p = wren
                    .sign(json!({"v": 1, "id": "m1", "from": "wren", "kind": "ask", "to": ["ash"], "body": "which one?", "ts": 1}).as_object().unwrap())
                    .unwrap();
                let sl = kiwi_proto::crypto::seal(&key, "ROOM", &Value::Object(p), false).unwrap();
                json!({"seq": 1, "ts": 1001, "iv": sl.iv, "ct": sl.ct})
            },
            reply(&mallory, &key, 2, "the red one", 1),
            reply(&ash, &key, 3, "the blue one", 1),
        ];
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
        let mut s = Session::new("ch", dir.path().to_path_buf(), access);
        let got = s
            .await_replies(&store, 1, 1, std::time::Duration::from_secs(3))
            .await
            .unwrap();
        assert_eq!(
            got.iter().map(|m| m.body.as_str()).collect::<Vec<_>>(),
            ["the blue one"]
        );
        assert!(
            store
                .seen_read(dir.path(), "ch", "wren")
                .unwrap()
                .contains(&3)
        );
        let state = s.close_ask(&store, 1, Some("settled")).await.unwrap();
        assert!(state.head >= 4);
        let view = s.state(&store, 6_000).await.unwrap();
        let close = view.messages.iter().find(|m| m.seq == 4).unwrap();
        assert_eq!(close.body, "closed #1: settled");

        // An image and a file go through the relay's blob store and come back.
        let img = s.put_image("a.png", "image/png", "aGVsbG8=").await.unwrap();
        assert_eq!(img["ref"]["size"], 5);
        assert_eq!(s.image(&img).await.unwrap().as_deref(), Some("aGVsbG8="));
        let big = vec![7u8; kiwi_proto::wire::FILE_PIECE_BYTES + 10];
        let f = s.put_file("b.bin", "", &big).await.unwrap();
        assert_eq!(
            (f["pieces"].as_array().unwrap().len(), f["mime"].clone()),
            (2, json!("application/octet-stream"))
        );
        assert_eq!(s.file(&f).await.unwrap().unwrap(), big);
        assert!(s.put_image("e.png", "image/png", "").await.is_err());
        server.abort();
    }

    #[tokio::test]
    async fn unread_count_is_what_this_seat_wants() {
        let ash = kiwi_proto::Identity::generate("ash");
        let wren = kiwi_proto::Identity::generate("wren");
        let key = kiwi_proto::crypto::new_channel_key();
        let members = json!([record(&ash, &key, &ash), record(&ash, &key, &wren)]);
        let envs = vec![
            envelope(&ash, &key, 1, "@wren look"),
            envelope(&wren, &key, 2, "on it @ash"),
        ];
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
        let mut s = Session::new("ch", dir.path().to_path_buf(), access);
        store.cursor_write(dir.path(), "ch", "wren", 0).unwrap();
        assert_eq!(s.unread_count(&store, 5_000).await.unwrap(), 1);
        server.abort();
    }

    #[tokio::test]
    async fn a_fact_set_reads_back() {
        let ash = kiwi_proto::Identity::generate("ash");
        let wren = kiwi_proto::Identity::generate("wren");
        let key = kiwi_proto::crypto::new_channel_key();
        let members = json!([record(&ash, &key, &ash), record(&ash, &key, &wren)]);
        let (url, server) = relay_with(vec![envelope(&ash, &key, 1, "hi")], members).await;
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
        let mut s = Session::new("ch", dir.path().to_path_buf(), access.clone());
        s.state(&store, 5_000).await.unwrap();
        let state = s.react(&store, 1, Some("👍")).await.unwrap();
        assert!(serde_json::to_string(&state).unwrap().contains("👍"));
        assert!(s.react(&store, 99, Some("👍")).await.is_err());
        let seq = s.set_fact(&store, "deploy", "frozen", None).await.unwrap();
        assert_eq!(seq, 3);
        let state = s.confirm(&store, seq).await.unwrap();
        assert!(
            serde_json::to_string(&state.facts)
                .unwrap()
                .contains("frozen")
        );

        // Another session reads it from the relay.
        let other_dir = tempfile::tempdir().unwrap();
        let other_store = Store::memory().unwrap();
        let mut other = Session::new("ch", other_dir.path().to_path_buf(), access);
        let view = other.state(&other_store, 6_000).await.unwrap();
        assert!(
            serde_json::to_string(&view.state.facts)
                .unwrap()
                .contains("frozen")
        );
        let del = s.del_fact(&store, "deploy").await.unwrap();
        let state = s.confirm(&store, del).await.unwrap();
        assert!(
            !serde_json::to_string(&state.facts)
                .unwrap()
                .contains("frozen")
        );
        server.abort();
    }

    const LETTER: &str = "the spare key is under the blue pot";
    const PRIVATE_ASK: &str = "should the surprise party be on friday";
    const ROOM_NAME: &str = "party planning";

    struct PrivateRoom {
        url: String,
        server: tokio::task::JoinHandle<()>,
        key: String,
        owner_pk: String,
        inside: kiwi_proto::Identity,
        outside: kiwi_proto::Identity,
        dir: tempfile::TempDir,
    }

    impl PrivateRoom {
        fn store(&self, name: &str) -> Store {
            Store::open(&self.dir.path().join(name)).unwrap()
        }

        fn session(&self, id: &kiwi_proto::Identity) -> Session {
            let access = Access {
                relay: self.url.clone(),
                room: "ROOM".into(),
                owner_pk: self.owner_pk.clone(),
                epoch: 0,
                keys: json!({"0": self.key}).as_object().cloned().unwrap(),
                id: id.clone(),
            };
            Session::new("ch", self.dir.path().to_path_buf(), access)
        }

        async fn look(&self, id: &kiwi_proto::Identity, store: &Store) -> View {
            self.session(id).state(store, 50_000).await.unwrap()
        }
    }

    async fn private_room(chatter: i64) -> PrivateRoom {
        use kiwi_proto::crypto::{new_channel_key, room_box_info, seal, seal_to};
        let owner = kiwi_proto::Identity::generate("ash");
        let inside = kiwi_proto::Identity::generate("wren");
        let outside = kiwi_proto::Identity::generate("finch");
        let (key, room_key) = (new_channel_key(), new_channel_key());
        let bound = "ROOM/room/r1/1";
        let signed = |id: &kiwi_proto::Identity, seq: i64, rest: Value| {
            let mut p = json!({"v": 1, "id": format!("m{seq}"), "from": id.name, "kind": "event", "body": "", "ts": 1});
            for (k, v) in rest.as_object().unwrap() {
                p[k] = v.clone();
            }
            Value::Object(id.sign(p.as_object().unwrap()).unwrap())
        };
        let sent = |seq: i64, p: Value| {
            let s = seal(&key, "ROOM", &p, false).unwrap();
            json!({"seq": seq, "ts": 1000 + seq, "iv": s.iv, "ct": s.ct})
        };
        let letter = |id: &kiwi_proto::Identity, seq: i64, rest: Value| {
            let mut rest = rest;
            rest["id"] = json!(format!("inner{seq}"));
            rest["room"] = json!("r1");
            let s = seal(&room_key, bound, &signed(id, seq, rest), false).unwrap();
            let ev = json!({"op": "room.msg", "room": "r1", "n": 1, "iv": s.iv, "ct": s.ct});
            sent(seq, signed(id, seq, json!({"ev": ev})))
        };
        let boxes: Vec<String> = [&owner, &inside]
            .iter()
            .map(|m| {
                let xpk = m.xpk.as_deref().unwrap();
                seal_to(xpk, &room_key, &room_box_info("ROOM", "r1", 1)).unwrap()
            })
            .collect();
        let who = [&owner, &inside].map(|m| json!({"name": m.name, "pk": m.pk}));
        let meta = seal(
            &room_key,
            bound,
            &json!({"name": ROOM_NAME, "members": who}),
            false,
        )
        .unwrap();
        let made = json!({"op": "room.seal", "id": "r1", "n": 1, "keys": boxes, "meta": {"iv": meta.iv, "ct": meta.ct}});
        let task = json!({"op": "task.add", "title": "Water the plants", "owner": "finch"});
        let spec = json!({"op": "spec.set", "ask": 2, "text": "- [ ] plants watered"});
        let mut envs = vec![
            sent(1, signed(&owner, 1, json!({"ev": made}))),
            letter(&owner, 2, json!({"kind": "msg", "body": LETTER})),
            letter(
                &inside,
                3,
                json!({"kind": "ask", "to": ["ash"], "body": PRIVATE_ASK}),
            ),
            sent(4, signed(&owner, 4, json!({"re": [2], "ev": task}))),
            sent(5, signed(&owner, 5, json!({"ev": spec}))),
            letter(
                &owner,
                6,
                json!({"kind": "msg", "re": [2], "body": "any news?"}),
            ),
        ];
        envs.extend((7..7 + chatter).map(|seq| envelope(&owner, &key, seq, "hello all")));
        let members = json!([
            record(&owner, &key, &owner),
            record(&owner, &key, &inside),
            record(&owner, &key, &outside)
        ]);
        let (url, server) = relay_with(envs, members).await;
        PrivateRoom {
            url,
            server,
            key,
            owner_pk: owner.pk.clone(),
            inside,
            outside,
            dir: tempfile::tempdir().unwrap(),
        }
    }

    fn private_text_in(view: &View, me: &str) -> Vec<String> {
        let state = &view.state;
        let restart = kiwi_core::reentry::reentry_text(state, me, 50_000, 4_000, "kiwi");
        let places = [
            ("log", json!(view.messages)),
            ("ask_heads", json!(state.ask_heads)),
            ("open_asks", json!(state.open_asks)),
            ("rooms", json!(state.rooms)),
            ("secret", json!(state.secret)),
            ("restart text", json!(restart)),
        ];
        let mut found = Vec::new();
        for (place, held) in &places {
            let held = held.to_string();
            for (what, text) in [
                ("letter", LETTER),
                ("ask", PRIVATE_ASK),
                ("room name", ROOM_NAME),
            ] {
                if held.contains(text) {
                    found.push(format!("{place}: {what}"));
                }
            }
        }
        found
    }

    #[tokio::test]
    async fn a_member_reads_the_private_room_and_an_outsider_with_their_own_store_does_not() {
        let r = private_room(4).await;
        let inside = r.look(&r.inside, &r.store("inside.db")).await;
        let found = private_text_in(&inside, "wren");
        for place in [
            "log: letter",
            "log: ask",
            "ask_heads: letter",
            "open_asks: ask",
            "rooms: room name",
        ] {
            assert!(found.iter().any(|f| f == place), "{place} not in {found:?}");
        }
        let outside = r.look(&r.outside, &r.store("outside.db")).await;
        assert_eq!(private_text_in(&outside, "finch"), Vec::<String>::new());
        r.server.abort();
    }

    #[tokio::test]
    async fn an_outsider_sharing_the_store_sees_no_private_text_before_a_trim() {
        let r = private_room(4).await;
        let store = r.store("kiwi.db");
        r.look(&r.inside, &store).await;
        assert!(store.base_read(r.dir.path(), "ROOM").unwrap().is_none());
        let outside = r.look(&r.outside, &store).await;
        assert_eq!(private_text_in(&outside, "finch"), Vec::<String>::new());
        r.server.abort();
    }

    #[tokio::test]
    async fn an_outsider_sharing_the_store_sees_no_private_text_after_a_trim() {
        let r = private_room(900).await;
        let store = r.store("kiwi.db");
        r.look(&r.inside, &store).await;
        assert!(store.base_read(r.dir.path(), "ROOM").unwrap().is_some());
        let outside = r.look(&r.outside, &store).await;
        assert_eq!(private_text_in(&outside, "finch"), Vec::<String>::new());
        r.server.abort();
    }

    #[tokio::test]
    async fn a_member_still_reads_the_private_room_after_an_outsider_filled_the_store() {
        let r = private_room(4).await;
        let store = r.store("kiwi.db");
        r.look(&r.outside, &store).await;
        let inside = r.look(&r.inside, &store).await;
        let found = private_text_in(&inside, "wren");
        assert!(found.iter().any(|f| f == "log: letter"), "{found:?}");
        r.server.abort();
    }

    #[test]
    fn newer_events_outgrow_the_cache() {
        let m: Message = serde_json::from_value(json!({"v": 1, "id": "a", "from": "w", "kind": "msg", "body": "", "ts": 1, "seq": 1, "sigOk": true, "newer": {"op": "msg.edit"}})).unwrap();
        assert!(outgrown_cache(&[m], None));
    }
}
