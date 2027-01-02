//! One seat's session on one channel: port of packages/cli/src/agent/state.ts
//! (SessionState). The daemon holds one per hosted seat; `cmd` and `hook` both read
//! through it. It keeps the decrypted log (cached in kiwi.db), the fold base, the
//! rooms and guard floors, and folds them with kiwi-core.

use super::behind::{Behind, Handed, Older, Range};
use super::cache::{Change, contradicts};
use super::dm_room::kept_from_agent;
use super::folds::{Inputs, Shared};
use super::history::{self, Access};
use super::http;
use super::receive::Reader;
use super::relay_api::Refusal;
use super::rows::{self, Pool, Row};
use super::turns::{End, Place, Turn, WAITS};
use super::unopened::{Owed, Rest, Unopened};
use super::unsaved::Unsaved;
use crate::store::Store;
use kiwi_core::ChannelState;
use kiwi_core::agent_state::Delivery;
use kiwi_core::public_base::{covers_sealed, public_board};
use kiwi_core::room_rules::public_view;
use kiwi_core::state::asks::AskLookup;
use kiwi_core::state::fold::fold_with_base;
use kiwi_core::state::outside::Outside;
use kiwi_core::state::types::{FoldBase, GuardFloor, MemberKind, Role, RoomsFloor, Roster};
use kiwi_core::wire::{Message, older_rules};
use serde_json::Value;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

/// state.ts CACHE_TRIM_AT, CACHE_KEEP, UNREAD_KEPT.
const CACHE_TRIM_AT: usize = 800;
const CACHE_KEEP: usize = 300;
const TRIMS_AT_EACH: i64 = 500;
const UNREAD_KEPT: usize = 800;

const ENDED_RESTS: Duration = Duration::from_secs(60);
const QUIET_RESTS: Duration = Duration::from_secs(15 * 60);
const WAITS_AGAIN: Duration = Duration::from_secs(30);

#[derive(Clone, Copy, PartialEq, Eq)]
enum WhenLate {
    Downloads,
    GoesOn,
}

const PRIVATE_KEPT: &str =
    "Some older private messages could not be loaded. They are still on this computer, set aside.";
const PRIVATE_GONE: &str =
    "Some older private messages could not be loaded: this channel's history here is partial.";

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

static BASES: Mutex<Vec<Weak<FoldBase>>> = Mutex::new(Vec::new());

fn one_copy(base: FoldBase) -> Arc<FoldBase> {
    let held = || BASES.lock().unwrap_or_else(|e| e.into_inner());
    let all: Vec<_> = held().iter().filter_map(Weak::upgrade).collect();
    if let Some(same) = all.into_iter().find(|b| **b == base) {
        return same;
    }
    let base = Arc::new(base);
    let mut held = held();
    held.retain(|b| b.strong_count() > 0);
    held.push(Arc::downgrade(&base));
    base
}

/// One seat's view of one channel.
pub struct Session {
    pub alias: String,
    pub home: PathBuf,
    pub access: Access,
    pub reader: Reader,
    pub(super) log: Option<Vec<Row>>,
    saved: i64,
    pub(super) held: i64,
    pub(super) owed: i64,
    pub(crate) base: Option<Arc<FoldBase>>,
    partial: bool,
    aside: bool,
    replayed: bool,
    outgrown: bool,
    loaded_at: u64,
    contradicted: bool,
    disk_differs: Option<u64>,
    not_whole: Option<i64>,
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
    head: Option<i64>,
    /// The stream's roster/info changes this session's roster and floors were read at.
    changes_at: Option<u64>,
    pub(super) numbering: Option<Option<i64>>,
    pub(super) behind: Behind,
    pub(super) unopened: Unopened,
    pub(super) unsaved: Unsaved,
    pub(super) owed_changes: Vec<Owed>,
    pub(super) pool: Arc<Pool>,
    pub(super) history: u64,
    keys: Option<PathBuf>,
    pub(super) start_missing: bool,
    floors_old: bool,
    pub(super) kept: Option<Shared>,
    ended: Option<Reading>,
    told: Option<(tokio::time::Instant, i64)>,
    pub(super) direct_told: Option<i64>,
    used: tokio::time::Instant,
    waits_from: Option<tokio::time::Instant>,
    pub(super) person: bool,
}

/// A look at the channel: the log as held and the state folded from it.
pub struct View {
    pub messages: Vec<Message>,
    pub state: ChannelState,
}

#[derive(Clone)]
pub(crate) struct Reading {
    pub(crate) head: i64,
    pub(crate) ends: kiwi_core::finished::Ends,
    pub(crate) began: Option<tokio::time::Instant>,
}

/// What `unread` found, and what to commit once it has been shown.
pub struct Unread {
    pub messages: Vec<Message>,
    pub linked: Vec<Message>,
    pub state: ChannelState,
    since: i64,
    held: Option<i64>,
    pub gone: Option<Range>,
    pub open: bool,
    pub direct: Option<i64>,
    delivery: Delivery,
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

    pub fn has_news(&self) -> bool {
        !self.messages.is_empty() || self.gone.is_some()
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
            pool: Pool::of(&access.room),
            alias: alias.to_string(),
            keys: Some(home.clone()),
            home,
            access,
            reader,
            log: None,
            saved: 0,
            held: 0,
            owed: 0,
            base: None,
            partial: false,
            aside: false,
            replayed: false,
            outgrown: false,
            loaded_at: 0,
            contradicted: false,
            disk_differs: None,
            not_whole: None,
            fetched: false,
            rooms_floor: None,
            guard_floor: None,
            marked_to: 0,
            marks_unknown: false,
            roster: None,
            members_at: 0,
            healed: false,
            numbering: None,
            person: false,
            rooms_checked_at: 0,
            roster_checked_at: 0,
            seen_marks: serde_json::Map::new(),
            packs: false,
            live: None,
            seen: None,
            head: None,
            changes_at: None,
            behind: Behind::default(),
            unopened: Unopened::default(),
            unsaved: Unsaved::default(),
            owed_changes: Vec::new(),
            history: 0,
            start_missing: false,
            floors_old: false,
            kept: None,
            ended: None,
            told: None,
            direct_told: None,
            used: tokio::time::Instant::now(),
            waits_from: None,
        }
    }

    #[cfg(test)]
    pub(crate) fn without_key_file(alias: &str, home: PathBuf, access: Access) -> Session {
        let mut session = Session::new(alias, home, access);
        session.keys = None;
        session
    }

    pub(crate) fn ended(&self) -> (&str, Option<&Reading>) {
        (&self.access.room, self.ended.as_ref())
    }

    pub(crate) fn rest(&mut self, store: &Store, ended: bool) -> bool {
        let wait = if ended { ENDED_RESTS } else { QUIET_RESTS };
        if self.log.is_none() || self.used.elapsed() < wait {
            return false;
        }
        self.let_go(store)
    }

    fn let_go(&mut self, store: &Store) -> bool {
        let saves = self.pool.turns.saves();
        if self.disk_differs == Some(saves) {
            return false;
        }
        match self.rests_with(store) {
            Rest::Stays => return false,
            Rest::Differs => {
                self.disk_differs = Some(saves);
                self.loaded_at = saves;
                self.keeps_its_own();
                return false;
            }
            Rest::Goes(unread) => unread.into_iter().for_each(|part| self.unsaved.keep(part)),
        }
        if self.covers_sealed() {
            self.reader = self.reader.fresh();
        }
        self.log = None;
        self.base = None;
        self.kept = None;
        self.reader.letters.clear();
        self.unopened.rested();
        self.behind.rebuilt();
        self.saved = 0;
        self.held = 0;
        self.partial = false;
        self.outgrown = false;
        self.not_whole = None;
        self.replayed = false;
        self.contradicted = false;
        self.disk_differs = None;
        self.healed = false;
        self.fetched = false;
        self.floors_old = true;
        self.pool.tidy();
        true
    }

    pub fn me(&self) -> &str {
        &self.access.id.name
    }

    #[cfg(test)]
    pub(crate) fn has_read(&self) -> bool {
        self.log.is_some()
    }

    #[cfg(test)]
    pub(crate) fn unused_for(&mut self, secs: u64) {
        self.used = tokio::time::Instant::now() - Duration::from_secs(secs);
    }

    /// The relay took a message of ours at `seq`: the next sync fetches up to it.
    pub fn owe(&mut self, seq: i64) {
        self.owed = self.owed.max(seq);
    }

    /// ch.onSent: a message of ours the relay took at `seq`. When it is the next one, it
    /// joins the log as it will read back; otherwise the next sync fetches up to it.
    pub(crate) fn sent(&mut self, store: &Store, seq: i64, opened: Option<history::Opened>) {
        let _ = store;
        let next = self.held + 1 == seq;
        let m = opened
            .filter(|_| next)
            .and_then(|o| self.reader.message(&o))
            .map(|m| self.reader.settle(&m));
        match m {
            Some(m) => {
                let log = self.log.get_or_insert_with(Vec::new);
                log.extend(self.pool.rows(vec![m]));
                self.held = seq;
            }
            None => self.owe(seq),
        }
    }

    /// A new look: the next sync asks the relay again.
    pub fn look_again(&mut self) {
        self.fetched = false;
    }

    pub async fn head(&mut self) -> Result<i64, Refusal> {
        match super::info::head(&self.access).await {
            Ok(head) => {
                self.head = Some(head);
                Ok(head)
            }
            Err(e) => self.head.ok_or(e),
        }
    }

    /// `store`, which keeps nothing more for this member once it left.
    fn ours(&self, store: &Store) -> Store {
        let keys = self.keys.as_deref();
        store.written_by(&self.access.room, &self.access.id, self.history, keys)
    }

    /// Where this member reads, kept until it leaves.
    pub(crate) fn positions(&self, store: &Store) -> super::cache::Positions {
        let keys = self.keys.as_deref();
        store.positions_of(&self.access.room, &self.access.id, self.history, keys)
    }

    fn room(&self) -> String {
        self.access.room.clone()
    }

    fn took(&mut self, messages: &[Message], head: i64) {
        let letter = self.reader.letters.range(..=head).next_back();
        let letter = letter.map_or(0, |(seq, _)| *seq);
        let closed = self.unopened.read_to(head);
        self.held = self.held.max(last_seq(messages)).max(letter).max(closed);
    }

    fn shared_form(&self, log: &[Message], above: i64) -> Vec<Value> {
        to_values(&self.shared_rows(log, above))
    }

    pub(super) fn shared_rows(&self, log: &[Message], above: i64) -> Vec<Message> {
        let start = log.partition_point(|m| m.seq <= above);
        let mut out = public_view(&log[start..]);
        out.extend(
            self.reader
                .letters
                .range(above + 1..=self.held.max(above + 1))
                .filter(|(seq, _)| **seq <= self.held)
                .map(|(_, m)| m.clone()),
        );
        out.sort_by_key(|m| m.seq);
        out
    }

    fn covers_sealed(&self) -> bool {
        self.base.as_deref().is_some_and(covers_sealed)
    }

    pub fn missing_private(&self) -> Option<&'static str> {
        if self.aside {
            Some(PRIVATE_KEPT)
        } else if self.covers_sealed() && !self.reader.rooms.room_keys.is_empty() {
            Some(PRIVATE_GONE)
        } else {
            None
        }
    }

    pub(super) fn cached(&mut self, store: &Store) -> Result<(), Refusal> {
        self.used = tokio::time::Instant::now();
        if self.log.is_some() {
            return Ok(());
        }
        self.loaded_at = self.pool.turns.saves();
        let room = self.room();
        let Ok(loaded) = store.log_load(&self.home, &room) else {
            self.log = Some(Vec::new());
            return Ok(());
        };
        self.history = loaded.history;
        let store = &self.ours(store);
        self.aside = loaded.aside;
        let read = |v: Vec<Value>| -> Vec<Message> {
            v.into_iter()
                .filter_map(|m| serde_json::from_value(m).ok())
                .collect()
        };
        let cached = read(loaded.log);
        let base: Option<FoldBase> = loaded
            .base
            .and_then(|b| kiwi_core::base_wire::base_from_wire(&b));
        self.outgrown = outgrown_cache(&cached, base.as_ref());
        if self.outgrown
            && let Ok(Some(history)) = store.log_clear(&room)
        {
            self.history = history;
            self.outgrown = false;
            self.log = Some(Vec::new());
            return Ok(());
        }
        self.saved = self.saved.max(last_seq(&cached));
        self.held = self.held.max(self.saved);
        if self.base.is_none() {
            self.base = base
                .map(|b| {
                    self.reader.rooms.learn_base(&self.reader.me, &b);
                    kiwi_core::private_room::open_base_rooms(&mut self.reader.rooms, &b)
                })
                .map(one_copy);
            self.partial |= self.covers_sealed();
        }
        let opened = self.open_rows(cached);
        self.log = Some(self.pool.rows(opened));
        self.recall_unopened(loaded.unopened);
        Ok(())
    }

    pub(super) fn open_rows(&mut self, rows: Vec<Message>) -> Vec<Message> {
        let mut settled: Vec<Message> = Vec::with_capacity(rows.len());
        for m in rows {
            if !m.op().is_some_and(|op| op.starts_with("room.")) {
                settled.push(m);
            } else if let Some(m) = self.reader.unseal(m) {
                settled.push(self.reader.settle(&m));
            }
        }
        settled
    }

    /// history.ts openRooms: a base's rooms learned, and its private rooms opened for us.
    fn open_rooms(&mut self, base: &FoldBase) -> FoldBase {
        self.reader.rooms.learn_base(&self.reader.me, base);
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
        kiwi_core::snapshot::open_snapshot(&a.room, &a.owner_pk, &a.keys, &sealed)
    }

    /// Opened envelopes as messages, settled into the room cache.
    fn read_page(&mut self, page: &history::Page) -> Vec<Message> {
        let mut out = Vec::with_capacity(page.opened.len());
        for o in &page.opened {
            if let Some(m) = self.reader.message(o) {
                out.push(self.reader.settle(&m));
            } else if !self.reader.letters.contains_key(&o.seq)
                && self.reader.malformed.contains(&o.seq)
            {
                self.unopened.skip([o.seq]);
            }
        }
        self.unopened.skip(page.malformed.iter().copied());
        for s in &page.malformed {
            self.reader.malformed.insert(*s);
        }
        self.unopened.add(&page.unopened, self.access.epoch);
        out
    }

    async fn whole_page(&mut self, base: i64, now: i64) -> Result<Option<history::Page>, Refusal> {
        if self.not_whole == Some(base) {
            return Ok(None);
        }
        if history::oldest(&self.access).await? != Some(1) {
            self.not_whole = Some(base);
            return Ok(None);
        }
        let page = history::history(&mut self.access, 0, now).await?;
        self.head = Some(page.head);
        if !page.whole() {
            self.not_whole = Some(base);
            self.read_page(&page);
            return Ok(None);
        }
        Ok(Some(page))
    }

    /// The whole log from seq 1, when the relay still has it all (wholeLog).
    async fn whole_log(
        &mut self,
        base: i64,
        now: i64,
    ) -> Result<Option<(Vec<Message>, i64)>, Refusal> {
        let page = self.whole_page(base, now).await?;
        Ok(page.map(|page| (self.read_page(&page), page.head)))
    }

    fn wants_whole(&self) -> bool {
        let base = self.base.as_deref();
        let old = self.outgrown || base.is_some_and(|b| older_rules(b.rules));
        let in_a_room = !self.reader.rooms.room_keys.is_empty();
        self.aside || old || self.covers_sealed() && in_a_room
    }

    fn lacks_whole(&mut self, store: &Store) -> bool {
        self.aside = self.aside && store.log_aside(&self.room()).unwrap_or(true);
        !self.replayed && self.wants_whole()
    }

    pub(super) fn holds(&self) -> Vec<Message> {
        let log = rows::messages(self.log.as_deref().unwrap_or_default());
        self.shared_rows(&log, self.base.as_ref().map_or(0, |b| b.n))
    }

    fn keeps_its_own(&mut self) {
        if !std::mem::replace(&mut self.contradicted, true) {
            crate::log(
                "an agent keeps the history it holds: another copy has \
                 something different under the same number",
            );
        }
    }

    fn load_again(&mut self, store: &Store) -> Result<(), Refusal> {
        match self.let_go(store) {
            true => self.cached(store),
            false => Ok(()),
        }
    }

    fn reads_on_top(&mut self, knew: &Reader, head: i64, held: i64) -> Option<Vec<Message>> {
        let log = self.log.clone().unwrap_or_default();
        let mut on_top = Vec::new();
        for seq in head + 1..=held {
            let at = log.binary_search_by_key(&seq, |m| m.seq).ok();
            let row = at.and_then(|at| log.get(at)).map(|m| Message::clone(m));
            let m = match knew.letters.get(&seq) {
                Some(letter) => match self.reader.unseal(letter.clone()) {
                    None if row.is_some() => return None,
                    read => read,
                },
                None => Some(row?),
            };
            on_top.extend(m.map(|m| self.reader.settle(&m)));
        }
        Some(on_top)
    }

    fn has_nothing(&self) -> bool {
        self.held == 0 && self.base.is_none() && self.log.as_ref().is_none_or(Vec::is_empty)
    }

    async fn replay_whole(&mut self, store: &Store, now: i64) -> End {
        let based = self.base.as_ref().map_or(0, |b| b.n);
        let page = match self.whole_page(based, now).await {
            Err(e) if !e.only_mine() => return End::Failed,
            Err(_) => return End::OnlyMine,
            Ok(page) => page,
        };
        tokio::task::yield_now().await;
        self.replayed = true;
        let Some(page) = page else {
            return End::OnlyMine;
        };
        let holds = self.holds();
        let fresh = self.reader.fresh();
        let knew = std::mem::replace(&mut self.reader, fresh);
        let (mut messages, head) = (self.read_page(&page), page.head);
        let room = self.room();
        let before = std::mem::replace(&mut self.held, 0);
        self.took(&messages, head);
        let rows = self.shared_rows(&messages, 0);
        let values = to_values(&rows);
        let rows = rows.into_iter().map(|m| (m.seq, m)).collect();
        let differs = contradicts(&holds, &rows, head);
        let on_top = match differs || based > head {
            true => None,
            false => self.reads_on_top(&knew, head, before),
        };
        let rows = &values;
        let change = Change::Replay { head, rows };
        let saves = || store.log_change(&room, change).unwrap_or(false);
        let Some(on_top) = on_top.filter(|_| saves()) else {
            self.held = before;
            self.reader = knew;
            self.aside = self.aside && store.log_aside(&room).unwrap_or(true);
            if differs {
                self.keeps_its_own();
            }
            return End::OnlyMine;
        };
        self.saved = self.held;
        self.held = self.held.max(before);
        self.start_missing = false;
        self.base = None;
        self.partial = false;
        self.behind.rebuilt();
        self.outgrown = false;
        self.aside = false;
        messages.extend(on_top);
        self.log = Some(self.pool.rows(messages));
        End::Saved
    }

    fn waits_until(&mut self) -> tokio::time::Instant {
        let from = self.waits_from.filter(|t| t.elapsed() < WAITS_AGAIN);
        let from = from.unwrap_or_else(tokio::time::Instant::now);
        self.waits_from = Some(from);
        from + WAITS
    }

    async fn renew(
        &mut self,
        store: &Store,
        now: i64,
        when_late: WhenLate,
    ) -> Result<Option<Turn>, Refusal> {
        let pool = self.pool.clone();
        let mut waited = None;
        if self.log.is_none() {
            let until = self.waits_until();
            let (loaded, place) = pool.turns.first_load(until, || self.cached(store)).await;
            loaded?;
            waited = place;
        }
        self.cached(store)?;
        let ours = self.ours(store);
        if self.wants_whole() && self.loaded_at != pool.turns.saves() {
            pool.turns.one_by_one(|| self.load_again(store)).await?;
        }
        if !self.lacks_whole(&ours) && !self.has_nothing() {
            return Ok(None);
        }
        let until = self.waits_until();
        let loaded_since = waited.is_some();
        let place = match waited {
            Some(place) => place,
            None if self.has_nothing() => pool.turns.place_with_nothing(until).await,
            None => pool.turns.place(until).await,
        };
        let (turn, saved, late) = match place {
            Place::First { turn, saved_before } => (Some(turn), saved_before, false),
            Place::Saved => (None, !loaded_since, false),
            Place::Late { saved } => (None, saved && !loaded_since, true),
            Place::Failed => return Ok(None),
        };
        if saved {
            pool.turns.one_by_one(|| self.load_again(store)).await?;
        }
        if !self.lacks_whole(&ours) {
            return Ok(turn.filter(|_| self.has_nothing()));
        }
        if late && when_late == WhenLate::GoesOn {
            return Ok(None);
        }
        let private = self.aside || self.covers_sealed();
        let replays = self.replay_whole(&ours, now);
        let end = match turn.as_ref().filter(|_| private) {
            Some(turn) => http::until_silent(turn.tells_of_moves(replays)).await,
            None => http::until_silent(replays).await,
        };
        if end == Some(End::OnlyMine) && self.has_nothing() {
            return Ok(turn);
        }
        let turn = pool.turns.end(turn, end.unwrap_or(End::Failed));
        if end.is_none() {
            http::pass_silence_on().await;
        }
        Ok(turn)
    }

    async fn catch_up(
        &mut self,
        store: &Store,
        now: i64,
        when_late: WhenLate,
    ) -> Result<(Vec<Message>, Option<Turn>), Refusal> {
        let turn = Box::pin(self.renew(store, now, when_late)).await?;
        let goes_first = self.has_nothing();
        let reads = Box::pin(self.read_on(store, now));
        let first = match turn {
            Some(first) if goes_first => first,
            turn => return Ok((reads.await?, turn)),
        };
        let read = first.tells_of_moves(reads).await;
        let kept = self.owed_changes.is_empty() && (self.saved > 0 || self.base.is_some());
        let end = match &read {
            Ok(_) if kept => End::Saved,
            Err(e) if e.only_mine() => End::OnlyMine,
            Ok(_) | Err(_) => End::Failed,
        };
        let turn = self.pool.turns.end(Some(first), end);
        Ok((read?, turn))
    }

    /// state.ts sync: the log brought up to the relay's head, cached in kiwi.db.
    pub async fn sync(&mut self, store: &Store, now: i64) -> Result<Vec<Message>, Refusal> {
        let (log, _turn) = self.catch_up(store, now, WhenLate::Downloads).await?;
        Ok(log)
    }

    async fn before(
        &mut self,
        first: i64,
        floor: i64,
        now: i64,
    ) -> Result<(rows::Beginning, Vec<Message>), Refusal> {
        let mut relay = history::oldest(&self.access).await?.unwrap_or(first);
        let since = floor.max(relay - 1);
        let mut lacked = Vec::new();
        if since < first - 1 {
            let page = history::range(&mut self.access, since, first - 1, now).await?;
            let sent = page.first.unwrap_or(first);
            relay = if sent > since + 1 { sent } else { relay };
            lacked = self.read_page(&page);
            self.start_missing |= !page.opened.is_empty();
        }
        let usable = self.unopened.usable_from(relay);
        let begins = rows::Beginning { relay, usable };
        self.pool.begins(begins);
        Ok((begins, lacked))
    }

    async fn read_on(&mut self, store: &Store, now: i64) -> Result<Vec<Message>, Refusal> {
        let store = &self.ours(store);
        self.read_again(store, now).await;
        let log = self.log.clone().unwrap_or_default();
        let floor = self.base.as_ref().map(|b| b.n).unwrap_or(0);
        let letter = self.reader.letters.range(floor + 1..).next();
        let letter = letter.filter(|(seq, _)| **seq <= self.held);
        let first = log
            .first()
            .map(|m| m.seq)
            .into_iter()
            .chain(letter.map(|(seq, _)| *seq))
            .min();
        let held_to = self.held;
        let passed = self.unopened.passed_from(floor, held_to);
        let start = first.into_iter().chain(passed).min();
        let holed = start.is_some_and(|f| f > floor + 1);
        // state.ts `current`: the room's head says the log already holds everything. Only
        // then is the log trusted without a /messages read; otherwise every command reads
        // history, and the relay answers "too many history reads" at 120 a minute. The
        // seat's live stream in this daemon knows the head without asking the relay (the
        // daemon's peek); a seat with none asks with one GET /, which no history read
        // counts against.
        let began = tokio::time::Instant::now();
        self.seen = match &self.live {
            Some(l) => l.peek().await,
            None => None,
        };
        let head = match self.seen {
            Some(p) => Some(p.head),
            None => super::info::head(&self.access).await.ok(),
        };
        self.told = head.map(|h| (began, h));
        self.head = head.or(self.head);
        let current = !holed && head.is_some_and(|h| h <= held_to) && held_to >= self.owed;
        if !current && (holed || !self.fetched || held_to < self.owed) {
            let offered = if self.base.is_none() && first.is_none_or(|f| f > 1) {
                self.snapshot(now).await
            } else {
                None
            };
            let whole = match &offered {
                Some(o) if older_rules(o.rules) || covers_sealed(o) => {
                    self.whole_log(o.n, now).await.ok().flatten()
                }
                _ => None,
            };
            let fetched = offered.filter(|_| whole.is_none()).map(|o| {
                if covers_sealed(&o) && o.public_only != Some(true) {
                    public_board(&o)
                } else {
                    o
                }
            });
            let floor = self
                .base
                .as_deref()
                .or(fetched.as_ref())
                .map(|b| b.n)
                .unwrap_or(0);
            let missing = start.filter(|f| *f > floor + 1);
            let known = self.pool.beginning();
            let known = known.filter(|b| missing.is_some_and(|f| f <= b.usable));
            let hole = missing.is_some() && known.is_none() && whole.is_some();
            let (known, lacked) = match missing.filter(|_| known.is_none() && !hole) {
                Some(first) => {
                    let (begins, lacked) = self.before(first, floor, now).await?;
                    (Some(begins), lacked)
                }
                None => (known, Vec::new()),
            };
            let from = if hole { floor } else { held_to.max(floor) };
            let page = match whole {
                Some((w, head)) if from == 0 => (w, None, head),
                _ => {
                    let p = history::history(&mut self.access, from, now).await?;
                    self.head = Some(p.head);
                    let messages = self.read_page(&p);
                    if let (0, Some(relay)) = (from, p.first) {
                        let usable = self.unopened.usable_from(relay);
                        self.pool.begins(rows::Beginning { relay, usable });
                    }
                    (messages, p.first, p.head)
                }
            };
            let (fresh_msgs, page_first, page_head) = page;
            self.took(&fresh_msgs, page_head);
            if let Some(first) = page_first.filter(|f| *f > from + 1) {
                self.partial = true;
                self.base = None;
                self.behind.rebuilt();
                self.owed_changes.push(Owed::Drop { first });
            } else if let Some(begins) = known.filter(|b| b.relay > floor + 1) {
                self.partial = true;
                if self.base.take().is_some() {
                    self.behind.rebuilt();
                    let first = begins.relay;
                    self.owed_changes.push(Owed::Drop { first });
                }
            } else if let Some(f) = fetched {
                let base = kiwi_core::base_wire::to_wire(&f);
                self.owed_changes.push(Owed::Keep { base });
                if self.base.is_none() {
                    self.partial |= covers_sealed(&f);
                    self.base = Some(one_copy(self.open_rooms(&f)));
                }
            }
            let mut next = self.pool.rows(lacked);
            next.extend(log);
            if hole {
                let mut by_seq: std::collections::BTreeMap<i64, Row> =
                    next.into_iter().map(|m| (m.seq, m)).collect();
                by_seq.extend(self.pool.rows(fresh_msgs).into_iter().map(|m| (m.seq, m)));
                next = by_seq.into_values().collect();
                self.start_missing = true;
            } else {
                let top = next.last().map_or(0, |m| m.seq);
                let newer = fresh_msgs.into_iter().filter(|m| m.seq > top).collect();
                next.extend(self.pool.rows(newer));
            }
            self.log = Some(next);
            self.fetched = true;
        }
        let log = rows::messages(self.log.as_deref().unwrap_or_default());
        if !self.settles_what_it_owes(store) {
            return Ok(log);
        }
        let above = match self.start_missing {
            true => self.base.as_ref().map_or(0, |b| b.n),
            false => self.saved,
        };
        let rows = self.shared_form(&log, above);
        let over = self.start_missing && !rows.is_empty();
        if !self.save_piece(store, &rows, over) {
            return Ok(log);
        }
        if !rows.is_empty() {
            self.saved = self.held;
        }
        self.start_missing = false;
        self.keep_reopened(store, &log);
        Ok(log)
    }

    pub(crate) fn saved_state(
        &mut self,
        store: &Store,
        roster: &Roster,
        now: i64,
    ) -> Option<ChannelState> {
        self.cached(store).ok()?;
        let log = rows::messages(self.log.as_deref()?);
        if log.is_empty() && self.base.is_none() {
            return None;
        }
        Some(self.fold(&log, roster, now))
    }

    pub(crate) fn holds_all_since(&self, head: i64) -> bool {
        let log = self.log.as_deref().unwrap_or_default();
        self.base.as_ref().is_none_or(|b| b.n <= head)
            && (head + 1..=self.held).all(|n| {
                log.binary_search_by_key(&n, |m| m.seq).is_ok()
                    || self.reader.letters.contains_key(&n)
            })
    }

    /// foldOnce: the channel's state from the log, the roster and the floors.
    pub fn fold(&mut self, messages: &[Message], roster: &Roster, now: i64) -> ChannelState {
        let inputs = Inputs {
            messages,
            roster,
            rooms_floor: self.rooms_floor.as_ref().and_then(Option::as_ref),
            guard_floor: self.guard_floor.as_ref().and_then(Option::as_ref),
            base: self.base.as_ref(),
        };
        let (fold, state) = self.pool.folds.state(&self.pool, &inputs, now);
        self.kept = Some(fold);
        state
    }

    /// state.ts cursor: where this seat has read to; a seat with none starts at the head.
    pub async fn cursor(&mut self, store: &Store) -> Result<i64, Refusal> {
        let me = self.me().to_string();
        if let Ok(Some(c)) = store.cursor_read(&self.home, &self.alias, &me) {
            return Ok(c);
        }
        let head = super::info::head(&self.access).await?;
        Ok(self
            .positions(store)
            .cursor_start(&self.home, &self.alias, &me, head)
            .unwrap_or(head))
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
            let _ = self
                .positions(store)
                .cursor_write(&self.home, &self.alias, &me, upto);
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

    pub(super) fn signed_by_member(&self, m: &Message) -> bool {
        self.roster
            .iter()
            .flatten()
            .any(|r| r.name == m.from && Some(r.pk.as_str()) == m.pk.as_deref())
    }

    pub(crate) fn is_lead_by_record(&self) -> bool {
        self.roster.iter().flatten().any(|r| {
            r.pk == self.access.id.pk
                && r.active
                && r.kind == Some(MemberKind::Agent)
                && r.persona.as_ref().is_some_and(|p| p.role == Role::Lead)
        })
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

    pub async fn newest_members(&mut self, store: &Store) -> Result<Roster, Refusal> {
        match self.members(store, true).await {
            Ok(roster) => Ok(roster),
            Err(e) => self.roster.clone().ok_or(e),
        }
    }

    /// settings.ts rooms() and guard(), from one `/info`. A floor the relay can't give
    /// stays unknown (None) and is asked for again next time.
    async fn floors(&mut self, again: bool) {
        let known = self.rooms_floor.is_some() && self.guard_floor.is_some();
        if !again && !self.floors_old && known {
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
        let told = self.seen_marks.contains_key("seenSettingsAt")
            || matches!(self.rooms_floor, Some(Some(_)))
            || matches!(self.guard_floor, Some(Some(_)));
        let unsure = self.floors_old && told && o.is_none();
        let renew = self.floors_old && !unsure;
        self.floors_old = unsure;
        if self.rooms_floor.is_none() || (again || renew) && !unsure {
            self.rooms_floor = Some(o.as_ref().and_then(kiwi_core::settings::rooms));
        }
        if renew || self.guard_floor.is_none() {
            self.guard_floor = Some(o.as_ref().and_then(kiwi_core::settings::guard));
        }
    }

    /// state.ts state: synced, with the roster and the floors, folded. A base that a
    /// newer roster shows was poisoned is dropped once and the log read again; a fold that
    /// meets rooms or members it doesn't know asks the relay again and folds once more.
    pub async fn state(&mut self, store: &Store, now: i64) -> Result<View, Refusal> {
        self.view(store, now, WhenLate::Downloads).await
    }

    pub(crate) async fn state_to_read(&mut self, store: &Store, now: i64) -> Result<View, Refusal> {
        self.view(store, now, WhenLate::GoesOn).await
    }

    async fn view(
        &mut self,
        store: &Store,
        now: i64,
        when_late: WhenLate,
    ) -> Result<View, Refusal> {
        let (mut messages, mut turn) = self.catch_up(store, now, when_late).await?;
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
            turn = None;
            let ours = self.ours(store);
            let wrong = |base: &Value| {
                kiwi_core::base_wire::base_from_wire(base)
                    .is_some_and(|b| kiwi_core::agent_state::poisoned(&b, &roster))
            };
            let _ = ours.log_change(&self.room(), Change::DropWrong { wrong: &wrong });
            self.base = None;
            self.behind.rebuilt();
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
        tokio::task::yield_now().await;
        if let Some(trimmed) = self.trim(store, &messages, &roster, since, now).await {
            messages = trimmed;
        }
        drop(turn);
        self.numbering = Some(state.numbered);
        let whole = self.told.filter(|(_, head)| self.held >= *head);
        self.ended = Some(Reading {
            head: whole.map_or(state.head, |(_, head)| head.max(state.head)),
            ends: kiwi_core::finished::all_ended(&state),
            began: whole.map(|(began, _)| began),
        });
        self.person = state
            .members
            .get(self.me())
            .is_some_and(kiwi_core::room_rules::is_person);
        Ok(View { messages, state })
    }

    /// state.ts: a cache past CACHE_TRIM_AT messages above its base folds all but its newest
    /// CACHE_KEEP into a local base, keeps that base, and drops what it covers (Cache.trim,
    /// keepTail). The seat's unread messages under the new base stay in the log held here,
    /// up to UNREAD_KEPT of them. Returns the log as held after the trim.
    async fn trim(
        &mut self,
        store: &Store,
        messages: &[Message],
        roster: &Roster,
        since: i64,
        now: i64,
    ) -> Option<Vec<Message>> {
        let above = messages.iter().filter(|m| m.seq > since);
        if above.clone().count() <= CACHE_TRIM_AT || self.partial {
            return None;
        }
        let pool = self.pool.clone();
        let one = tokio::time::timeout(WAITS, pool.turns.trims.lock()).await;
        let _one = one.ok()?;
        let above: Vec<Message> = above.cloned().collect();
        let sealed_at = messages
            .iter()
            .find(|m| m.op() == Some("room.seal"))
            .map(|m| m.seq)
            .into_iter()
            .chain(self.reader.letters.keys().next().copied())
            .chain(self.unopened.holds_trim(self.held))
            .min()
            .unwrap_or(i64::MAX);
        let cut = (above.len() - CACHE_KEEP).min(above.partition_point(|m| m.seq < sealed_at));
        if cut <= CACHE_TRIM_AT - CACHE_KEEP {
            return None;
        }
        let together = above[cut - 1].seq / TRIMS_AT_EACH * TRIMS_AT_EACH;
        let cut = above.partition_point(|m| m.seq <= together);
        if cut == 0 {
            return None;
        }
        let (roster, base) = (roster.clone(), self.base.clone());
        let (rooms, guard) = (self.rooms_floor.clone(), self.guard_floor.clone());
        let folds = move || {
            let mut older: Option<FoldBase> = None;
            let mut keep = |b: FoldBase| older = Some(b);
            fold_with_base(
                &above[..cut],
                &roster,
                now,
                rooms.as_ref().and_then(Option::as_ref),
                guard.as_ref().and_then(Option::as_ref),
                base.as_deref(),
                Some(&mut keep),
            );
            older.map(|older| (kiwi_core::base_wire::to_wire(&older), older))
        };
        let (base, older) = crate::codex_queue::on_blocking_pool(folds).await.ok()??;
        if kiwi_core::agent_state::strangers(
            older.rejected.iter().map(|(s, w)| (*s, w.as_str())),
            since,
        ) || older.n <= since
        {
            return None;
        }
        self.ours(store)
            .log_change(&self.room(), Change::Trim { base: &base })
            .ok()
            .filter(|done| *done)?;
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
        let unread: Vec<Row> = log
            .iter()
            .filter(|m| m.seq > read_to && m.seq <= older.n && !seen.contains(&m.seq))
            .cloned()
            .collect();
        let (dropped, kept) = unread.split_at(unread.len().saturating_sub(UNREAD_KEPT));
        let dropped = dropped.last().map(|m| m.seq);
        let dropped = dropped.max(self.unopened.trimmed(older.n));
        let kept = &kept[kept.partition_point(|m| Some(m.seq) <= dropped)..];
        self.behind.trimmed(since, read_to, dropped);
        let mut next: Vec<Row> = kept.to_vec();
        next.extend(log.into_iter().filter(|m| m.seq > older.n));
        self.base = Some(one_copy(older));
        let messages = rows::messages(&next);
        self.log = Some(next);
        self.kept = None;
        self.pool.tidy();
        Some(messages)
    }

    /// state.ts unread: what this seat hasn't read and wants, past its cursor and seen set.
    /// Nothing moves until `commit`.
    pub async fn unread(
        &mut self,
        store: &Store,
        now: i64,
        d: &Delivery,
    ) -> Result<Unread, Refusal> {
        self.look(store, now, d, true).await
    }

    async fn look(
        &mut self,
        store: &Store,
        now: i64,
        d: &Delivery,
        fetches: bool,
    ) -> Result<Unread, Refusal> {
        use kiwi_core::agent_state::{narrows, wants_with};
        let since = self.cursor(store).await?;
        let View { messages, state } = self.state_to_read(store, now).await?;
        let d = &Delivery {
            by_agent: Box::pin(self.read_by_an_agent(&state)).await,
            ..d.clone()
        };
        let Older {
            messages: older,
            held: held_below,
            direct,
            gone,
            open,
        } = self.older(store, &state, since, d, fetches);
        let me = self.me().to_string();
        let places = self.places_by_direct_rooms(&state);
        let wants = |m: &Message, d| wants_with(&me, m, Some(&state), d, Some(&places));
        let seen = store
            .seen_read(&self.home, &self.alias, &me)
            .unwrap_or_default();
        let fresh = |m: &&Message| m.seq > since && !seen.contains(&m.seq);
        let here = messages
            .iter()
            .filter(fresh)
            .filter(|m| wants(m, d))
            .cloned();
        let unread: Vec<Message> = older
            .into_iter()
            .chain(here)
            .map(|m| super::not_shown::as_kept(m, &state))
            .collect();
        let all = kiwi_core::agent_state::Delivery::default();
        let held = if narrows(d) {
            messages
                .iter()
                .filter(fresh)
                .find(|m| wants(m, &all) && !wants(m, d))
                .map(|m| m.seq)
        } else {
            None
        };
        let direct = direct.or_else(|| {
            let kept = |m: &&Message| kept_from_agent(&me, m, &state, d, &places);
            messages.iter().filter(fresh).find(kept).map(|m| m.seq)
        });
        let mut linked = match fetches {
            true => self.linked_messages(&unread, &messages, &state).await,
            false => Vec::new(),
        };
        if d.by_agent {
            let outside = Outside::of(&state, AskLookup::over(&state, &places), None);
            linked.retain(|m| !outside.hides(m));
        }
        Ok(Unread {
            messages: unread,
            linked,
            direct,
            state,
            since,
            held: held_below
                .into_iter()
                .chain(held)
                .chain(self.unopened.first_after(since))
                .min(),
            gone,
            open,
            delivery: d.clone(),
        })
    }

    /// state.ts unreadCount: how many messages this seat hasn't read and wants, with no
    /// delivery narrowing; nothing moves.
    pub async fn unread_count(
        &mut self,
        store: &Store,
        now: i64,
    ) -> Result<(usize, bool), Refusal> {
        let u = self.look(store, now, &Delivery::default(), false).await?;
        Ok((u.messages.len(), u.open))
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
        let kept = u.direct.map_or(i64::MAX, |first| first - 1);
        let last = shown.last().map(|m| m.seq.min(kept));
        let reach = shown_to.unwrap_or(u.state.head);
        let up_to = u.since.max(match u.held {
            Some(h) => reach.min(h - 1),
            None => reach,
        });
        let ahead: Vec<i64> = shown.iter().map(|m| m.seq).filter(|s| *s > up_to).collect();
        let me = self.me().to_string();
        let ours = self.positions(store);
        let _ = ours.cursor_write(&self.home, &self.alias, &me, up_to);
        if !ahead.is_empty() {
            let _ = ours.seen_mark(&self.home, &self.alias, &me, &ahead);
        }
        if let Some(l) = last {
            self.mark_read(l).await;
        }
        if shown_to.is_none_or(|t| t > 0) {
            self.handed_older(store, u.gone);
            self.fetch_next(&u.state, &u.delivery);
        }
    }

    pub fn handed(&self, u: &Unread, shown_to: Option<i64>) -> Handed {
        let reach = u.reach(shown_to);
        Handed {
            member: self.access.id.pk.clone(),
            seen: u
                .messages
                .iter()
                .map(|m| m.seq)
                .filter(|seq| *seq > reach && shown_to.is_none_or(|t| *seq <= t))
                .collect(),
            gone: u.gone,
        }
    }

    pub fn landed(&mut self, store: &Store, handed: &Handed) {
        let me = self.me().to_string();
        let _ = self
            .positions(store)
            .seen_mark(&self.home, &self.alias, &me, &handed.seen);
        self.handed_older(store, handed.gone);
        if self.has_more() {
            self.tell_older();
        }
    }

    #[cfg(test)]
    pub(super) fn saved(&self) -> i64 {
        self.saved
    }

    pub(super) fn log_first(&self) -> Option<i64> {
        self.log.as_ref()?.first().map(|m| m.seq)
    }

    /// Whether this session's view lost older messages to a gap the relay couldn't fill.
    pub fn partial(&self) -> bool {
        self.partial
    }
}

pub(super) fn to_values(ms: &[Message]) -> Vec<Value> {
    ms.iter()
        .filter_map(|m| serde_json::to_value(m).ok())
        .collect()
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::session::http::stopped_clock_stands_still;
    use serde_json::json;
    use std::path::Path;
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    pub(crate) fn envelope(id: &kiwi_proto::Identity, key: &str, seq: i64, body: &str) -> Value {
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

    pub(crate) fn record(
        owner: &kiwi_proto::Identity,
        key: &str,
        who: &kiwi_proto::Identity,
    ) -> Value {
        record_with(owner, key, who, json!({}))
    }

    pub(crate) fn record_with(
        owner: &kiwi_proto::Identity,
        key: &str,
        who: &kiwi_proto::Identity,
        more: Value,
    ) -> Value {
        let mut rec = json!({"room": "ROOM", "member": who.pk, "mxpk": who.xpk, "name": who.name, "kind": "agent", "at": 1});
        if who.pk == owner.pk {
            rec["owner"] = json!(true);
            rec["kind"] = json!("human");
        }
        for (k, v) in more.as_object().unwrap() {
            rec[k] = v.clone();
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

    pub(crate) async fn relay_with(
        envs: Vec<Value>,
        members: Value,
    ) -> (String, tokio::task::JoinHandle<()>) {
        relay_counting(envs, members, Arc::default()).await
    }

    pub(crate) async fn relay_counting(
        envs: Vec<Value>,
        members: Value,
        asked: Arc<Mutex<Vec<String>>>,
    ) -> (String, tokio::task::JoinHandle<()>) {
        relay_serving(envs, members, Value::Null, asked).await
    }

    async fn relay_serving(
        envs: Vec<Value>,
        members: Value,
        snapshot: Value,
        asked: Arc<Mutex<Vec<String>>>,
    ) -> (String, tokio::task::JoinHandle<()>) {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        let (mut envs, mut members) = (envs, members);
        let mut blobs: std::collections::HashMap<String, Vec<u8>> = Default::default();
        let mut cids: std::collections::HashMap<String, i64> = Default::default();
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
                asked
                    .lock()
                    .unwrap()
                    .push(req.lines().next().unwrap_or_default().to_string());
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
                let body = if req.starts_with("PUT /v1/rooms/ROOM/members") {
                    members = serde_json::from_slice(&buf[head_end..]).unwrap();
                    "{}".to_string()
                } else if req.starts_with("GET /v1/rooms/ROOM/info") {
                    json!({"blobs": true, "files": true}).to_string()
                } else if let Some(at) = req
                    .strip_prefix("POST /v1/rooms/ROOM/messages/after/")
                    .and_then(|r| r.split([' ', '?']).next())
                    .filter(|at| **at != *envs.len().to_string())
                    .filter(|_| !cids.keys().any(|cid| req.contains(cid)))
                {
                    let body = json!({ "error": format!("the channel moved past {at}"), "tag": "MovedOn" });
                    let body = body.to_string();
                    let res = format!(
                        "HTTP/1.1 412 Precondition Failed\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = s.write_all(res.as_bytes()).await;
                    continue;
                } else if req.starts_with("POST /v1/rooms/ROOM/messages") {
                    let sent: Value =
                        serde_json::from_str(req.split("\r\n\r\n").nth(1).unwrap_or("{}"))
                            .unwrap_or_default();
                    let cid = sent["cid"].as_str().map(str::to_string);
                    let before = cid.as_ref().and_then(|c| cids.get(c).copied());
                    let seq = before.unwrap_or(envs.len() as i64 + 1);
                    if before.is_none() {
                        cids.extend(cid.map(|c| (c, seq)));
                        envs.push(json!({"seq": seq, "ts": 2000 + seq, "e": sent["e"], "iv": sent["iv"], "ct": sent["ct"]}));
                    }
                    json!({"seq": seq, "ts": 2000 + seq}).to_string()
                } else {
                    let asked = |k: &str| -> Option<usize> {
                        req.split(k)
                            .nth(1)
                            .and_then(|r| r.split(['&', ' ']).next())
                            .and_then(|x| x.parse().ok())
                    };
                    let since = asked("since=").unwrap_or(0) as i64;
                    let limit = asked("limit=").unwrap_or(1_000);
                    let list: Vec<&Value> = envs
                        .iter()
                        .filter(|e| e["seq"].as_i64().unwrap() > since)
                        .take(limit)
                        .collect();
                    let head = envs.last().map_or(0, |e| e["seq"].as_i64().unwrap());
                    json!({"messages": list, "head": head, "members": members, "snapshot": snapshot})
                        .to_string()
                };
                let res = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = s.write_all(res.as_bytes()).await;
                if req.contains("since=0&limit=1&") {
                    envs.retain(|e| e["goes"] != true);
                }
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
        let mut s = Session::without_key_file("ch", dir.path().to_path_buf(), access.clone());
        let log = s.sync(&store, 5_000).await.unwrap();
        assert_eq!(log.iter().map(|m| m.seq).collect::<Vec<_>>(), vec![1, 2, 3]);
        assert_eq!(store.log_last("ROOM").unwrap(), 3);

        // A second session starts from the cache, and the relay has nothing newer.
        let mut again = Session::without_key_file("ch", dir.path().to_path_buf(), access);
        let log = again.sync(&store, 5_000).await.unwrap();
        assert_eq!(log.len(), 3);
        let state = again.fold(&log, &Roster::default(), 5_000);
        assert_eq!(state.head, 3);
        server.abort();
    }

    async fn resting() -> (Session, Store, tempfile::TempDir, Arc<Mutex<Vec<String>>>) {
        let id = kiwi_proto::Identity::generate("wren");
        let key = kiwi_proto::crypto::new_channel_key();
        let envs = (1..=3).map(|s| envelope(&id, &key, s, &format!("hi {s}")));
        let asked = Arc::new(Mutex::new(Vec::new()));
        let members = json!([record(&id, &key, &id)]);
        let (relay, _) = relay_counting(envs.collect(), members, asked.clone()).await;
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("kiwi.db")).unwrap();
        let access = Access {
            relay,
            room: "ROOM".into(),
            owner_pk: id.pk.clone(),
            epoch: 0,
            keys: json!({"0": key}).as_object().cloned().unwrap(),
            id,
        };
        let mut s = Session::without_key_file("ch", dir.path().to_path_buf(), access);
        s.state(&store, 5_000).await.unwrap();
        (s, store, dir, asked)
    }

    fn keep_older_base(store: &Store) {
        let mut base = None;
        let mut keep = |b: FoldBase| base = Some(b);
        let roster = Roster::default();
        fold_with_base(&[], &roster, 5_000, None, None, None, Some(&mut keep));
        let mut base: FoldBase = base.unwrap();
        base.n = 3;
        base.rules = Some(36);
        let wire = kiwi_core::base_wire::to_wire(&base);
        store
            .log_change("ROOM", Change::KeepBase { base: &wire })
            .unwrap();
    }

    pub(in crate::session) fn access_to(
        relay: String,
        id: &kiwi_proto::Identity,
        key: &str,
    ) -> Access {
        Access {
            relay,
            room: "ROOM".into(),
            owner_pk: id.pk.clone(),
            epoch: 0,
            keys: json!({"0": key}).as_object().cloned().unwrap(),
            id: id.clone(),
        }
    }

    fn crew(id: &kiwi_proto::Identity, key: &str, relay: String, dir: &Path) -> Vec<Session> {
        let access = access_to(relay, id, key);
        let pool: Arc<Pool> = Arc::default();
        let session = |_| {
            let mut s = Session::without_key_file("ch", dir.to_path_buf(), access.clone());
            s.pool = pool.clone();
            s
        };
        (0..5).map(session).collect()
    }

    #[tokio::test]
    async fn sessions_with_an_older_base_download_the_channel_once_between_them() {
        let id = kiwi_proto::Identity::generate("wren");
        let key = kiwi_proto::crypto::new_channel_key();
        let envs = (1..=6).map(|s| envelope(&id, &key, s, &format!("hi {s}")));
        let asked = Arc::new(Mutex::new(Vec::new()));
        let members = json!([record(&id, &key, &id)]);
        let (relay, server) = relay_counting(envs.collect(), members, asked.clone()).await;
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("kiwi.db")).unwrap();
        keep_older_base(&store);
        let mut crew = crew(&id, &key, relay, dir.path());
        let looks = crew.iter_mut().map(|s| s.state(&store, 5_000));
        for look in futures_util::future::join_all(looks).await {
            let seqs: Vec<i64> = look.unwrap().messages.iter().map(|m| m.seq).collect();
            assert_eq!(seqs, (1..=6).collect::<Vec<_>>());
        }
        let asked = asked.lock().unwrap();
        let from_start = asked.iter().filter(|a| a.contains("since=0&")).count();
        assert_eq!(from_start, 2);
        server.abort();
    }

    fn asked_for(asked: &Mutex<Vec<String>>, what: &str) -> usize {
        let asked = asked.lock().unwrap();
        asked.iter().filter(|a| a.contains(what)).count()
    }

    struct NothingSaved {
        store: Store,
        asked: Arc<Mutex<Vec<String>>>,
        crew: Vec<Session>,
        server: tokio::task::JoinHandle<()>,
        dir: tempfile::TempDir,
    }

    fn unusable(key: &str, seq: i64) -> Value {
        let s = kiwi_proto::crypto::seal(key, "ROOM", &json!([seq]), false).unwrap();
        json!({"seq": seq, "ts": 1000 + seq, "iv": s.iv, "ct": s.ct})
    }

    impl NothingSaved {
        async fn with(messages: i64) -> NothingSaved {
            NothingSaved::from(1, 1, messages).await
        }

        async fn from(first: i64, usable: i64, last: i64) -> NothingSaved {
            let id = kiwi_proto::Identity::generate("wren");
            let key = kiwi_proto::crypto::new_channel_key();
            let envs = (first..=last).map(|s| match s < usable {
                true => unusable(&key, s),
                false => envelope(&id, &key, s, &format!("hi {s}")),
            });
            let asked = Arc::new(Mutex::new(Vec::new()));
            let members = json!([record(&id, &key, &id)]);
            let (relay, server) = relay_counting(envs.collect(), members, asked.clone()).await;
            let dir = tempfile::tempdir().unwrap();
            NothingSaved {
                store: Store::open(&dir.path().join("kiwi.db")).unwrap(),
                asked,
                crew: crew(&id, &key, relay, dir.path()),
                server,
                dir,
            }
        }
    }

    fn seqs(look: Result<View, Refusal>) -> Vec<i64> {
        look.unwrap().messages.iter().map(|m| m.seq).collect()
    }

    #[tokio::test]
    async fn sessions_with_nothing_saved_download_the_channel_once_between_them() {
        let mut here = NothingSaved::with(6).await;
        let (store, dir) = (&here.store, here.dir.path());
        let (late, crew) = here.crew.split_first_mut().unwrap();
        let looks = crew.iter_mut().map(|s| s.state(store, 5_000));
        let comes_late = async {
            while store.log_load(dir, "ROOM").unwrap().log.is_empty() {
                tokio::task::yield_now().await;
            }
            late.state(store, 5_000).await
        };
        let looks = futures_util::future::join_all(looks);
        let (mut looks, comes_late) = tokio::join!(looks, comes_late);
        looks.push(comes_late);
        for look in looks {
            assert_eq!(seqs(look), (1..=6).collect::<Vec<_>>());
        }
        assert_eq!(asked_for(&here.asked, "since=0&"), 1);
        assert_eq!(asked_for(&here.asked, "/snapshot"), 1);
        here.server.abort();
    }

    #[tokio::test]
    async fn a_channel_whose_start_is_gone_or_unusable_is_downloaded_once_between_them() {
        for (first, usable) in [(4, 4), (1, 4), (3, 5)] {
            let mut here = NothingSaved::from(first, usable, 9).await;
            for _ in 0..2 {
                let looks = here.crew.iter_mut().map(|s| s.state(&here.store, 5_000));
                for look in futures_util::future::join_all(looks).await {
                    assert_eq!(seqs(look), (usable..=9).collect::<Vec<_>>());
                }
            }
            assert_eq!(asked_for(&here.asked, "since=0&"), 1, "{first} {usable}");
            assert!(asked_for(&here.asked, "since=9&") >= 4);
            let partial = here.crew.iter().filter(|s| s.partial()).count();
            assert_eq!(partial, if first > 1 { 5 } else { 0 });
            here.server.abort();
        }
    }

    #[tokio::test]
    async fn a_snapshot_that_covers_the_lost_start_is_still_taken_later() {
        let mut here = NothingSaved::from(4, 4, 9).await;
        let looks = here.crew.iter_mut().map(|s| s.state(&here.store, 5_000));
        for look in futures_util::future::join_all(looks).await {
            assert!(look.is_ok());
        }
        let owner = here.crew[0].access.id.clone();
        let key = here.crew[0].access.key(0).unwrap().to_string();
        let mut base = None;
        let mut keep = |b: FoldBase| base = Some(b);
        let roster = Roster::default();
        fold_with_base(&[], &roster, 5_000, None, None, None, Some(&mut keep));
        let mut base: FoldBase = base.unwrap();
        base.n = 5;
        let snapshot = sealed_by(&owner, &key, &base);
        let envs = (4..=9).map(|s| envelope(&owner, &key, s, &format!("hi {s}")));
        let members = json!([record(&owner, &key, &owner)]);
        let asked = here.asked.clone();
        asked.lock().unwrap().clear();
        let (relay, server) = relay_serving(envs.collect(), members, snapshot, asked).await;
        for s in &mut here.crew {
            s.access.relay = relay.clone();
            s.state(&here.store, 5_000).await.unwrap();
            assert_eq!(s.base.as_ref().map(|b| b.n), Some(5));
        }
        assert_eq!(asked_for(&here.asked, "since=0&"), 0);
        server.abort();
        here.server.abort();
    }

    async fn refuses_after_a_page(
        page: Value,
        refusal: &'static str,
    ) -> (
        String,
        Arc<Mutex<(usize, usize, usize)>>,
        tokio::task::JoinHandle<()>,
    ) {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let relay = format!("http://{}", l.local_addr().unwrap());
        let together = Arc::new(Mutex::new((0, 0, 0)));
        let counts = together.clone();
        let server = tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                let (counts, page) = (counts.clone(), page.to_string());
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let n = s.read(&mut buf).await.unwrap_or(0);
                    let asked = String::from_utf8_lossy(&buf[..n]).into_owned();
                    let fine = |body: &str| {
                        let len = body.len();
                        format!(
                            "HTTP/1.1 200 OK\r\ncontent-length: {len}\r\nconnection: close\r\n\r\n{body}"
                        )
                    };
                    let answer = if asked.contains("since=0&") {
                        fine(&page)
                    } else if asked.contains("since=2&") {
                        {
                            let mut now = counts.lock().unwrap();
                            now.0 += 1;
                            now.1 = now.1.max(now.0);
                            now.2 += 1;
                        }
                        tokio::time::sleep(Duration::from_millis(300)).await;
                        counts.lock().unwrap().0 -= 1;
                        refusal.to_string()
                    } else {
                        fine("{}")
                    };
                    let _ = s.write_all(answer.as_bytes()).await;
                });
            }
        });
        (relay, together, server)
    }

    const FOR_EVERYBODY: [&str; 2] = [
        "HTTP/1.1 429 Too Many Requests\r\ncontent-length: 29\r\n\
         connection: close\r\n\r\n{\"error\":\"too many requests\"}",
        "HTTP/1.1 404 Not Found\r\ncontent-length: 27\r\n\
         connection: close\r\n\r\n{\"error\":\"no such channel\"}",
    ];

    #[tokio::test]
    async fn after_a_restart_nobody_downloads_a_channel_whose_start_is_gone() {
        for (first, usable) in [(4, 4), (1, 4), (3, 5)] {
            let here = NothingSaved::from(first, usable, 9).await;
            let access = here.crew[0].access.clone();
            let again = || {
                let key = access.key(0).unwrap();
                crew(&access.id, key, access.relay.clone(), here.dir.path())
            };
            again()[0].state(&here.store, 5_000).await.unwrap();
            here.asked.lock().unwrap().clear();
            let mut restarted = again();
            for _ in 0..2 {
                let looks = restarted.iter_mut().map(|s| s.state(&here.store, 5_000));
                for look in futures_util::future::join_all(looks).await {
                    assert_eq!(seqs(look), (usable..=9).collect::<Vec<_>>());
                }
            }
            assert_eq!(
                asked_for(&here.asked, "since=0&pages"),
                0,
                "{first} {usable}"
            );
            let oldest = asked_for(&here.asked, "since=0&limit=1&");
            assert!((1..=5).contains(&oldest), "{first} {usable}: {oldest}");
            let partial = restarted.iter().filter(|s| s.partial()).count();
            assert_eq!(partial, if first > 1 { 5 } else { 0 });
            here.server.abort();
        }
    }

    #[tokio::test]
    async fn only_what_the_saved_history_lacks_at_its_start_is_fetched_and_kept() {
        let here = NothingSaved::from(6, 6, 9).await;
        let id = here.crew[0].access.id.clone();
        let key = here.crew[0].access.key(0).unwrap().to_string();
        let old = here.crew[0].access.relay.clone();
        let all = (3..=9).map(|s| envelope(&id, &key, s, &format!("hi {s}")));
        let members = json!([record(&id, &key, &id)]);
        let asked = Arc::new(Mutex::new(Vec::new()));
        let (relay, server) = relay_counting(all.collect(), members, asked.clone()).await;
        let look = |relay: &str| {
            let mut s = crew(&id, &key, relay.to_string(), here.dir.path()).remove(0);
            let store = &here.store;
            async move { seqs(s.state(store, 5_000).await) }
        };
        assert_eq!(look(&old).await, (6..=9).collect::<Vec<_>>());
        assert_eq!(look(&relay).await, (3..=9).collect::<Vec<_>>());
        assert_eq!(asked_for(&asked, "since=2&limit=3&"), 1);
        assert_eq!(asked_for(&asked, "since=0&pages"), 0);
        asked.lock().unwrap().clear();
        assert_eq!(look(&relay).await, (3..=9).collect::<Vec<_>>());
        assert_eq!(asked_for(&asked, "since=2&"), 0);
        server.abort();
        here.server.abort();
    }

    #[tokio::test]
    async fn what_the_relay_drops_between_the_two_questions_is_known_to_be_gone() {
        for start in [3, 6] {
            let here = NothingSaved::from(6, 6, 9).await;
            let access = here.crew[0].access.clone();
            let key = access.key(0).unwrap();
            let mut old = crew(&access.id, key, access.relay.clone(), here.dir.path());
            old[0].state(&here.store, 5_000).await.unwrap();
            let all = (1..=9).map(|seq| {
                let mut e = envelope(&access.id, key, seq, &format!("hi {seq}"));
                e["goes"] = json!(seq < start);
                e
            });
            let members = json!([record(&access.id, key, &access.id)]);
            let asked = Arc::new(Mutex::new(Vec::new()));
            let (relay, server) = relay_counting(all.collect(), members, asked.clone()).await;
            for s in &mut crew(&access.id, key, relay, here.dir.path())[..2] {
                let look = s.state(&here.store, 5_000).await;
                assert_eq!(seqs(look), (start..=9).collect::<Vec<_>>());
                assert!(s.partial(), "{start}");
            }
            assert_eq!(asked_for(&asked, "since=0&limit=1&"), 1, "{start}");
            server.abort();
            here.server.abort();
        }
    }

    #[tokio::test]
    async fn a_refusal_for_everybody_while_an_older_base_is_renewed_is_asked_for_once() {
        for refusal in FOR_EVERYBODY {
            let mut here = NothingSaved::with(1).await;
            keep_older_base(&here.store);
            let id = here.crew[0].access.id.clone();
            let key = here.crew[0].access.key(0).unwrap().to_string();
            let messages = [1, 2].map(|s| envelope(&id, &key, s, "hi"));
            let page = json!({"messages": messages, "head": 4});
            let (relay, asked, server) = refuses_after_a_page(page, refusal).await;
            here.crew
                .iter_mut()
                .for_each(|s| s.access.relay = relay.clone());
            let looks = here.crew.iter_mut();
            let looks = looks.map(|s| s.renew(&here.store, 5_000, WhenLate::Downloads));
            for look in futures_util::future::join_all(looks).await {
                assert!(look.is_ok_and(|turn| turn.is_none()));
            }
            assert_eq!(asked.lock().unwrap().2, 1);
            server.abort();
            here.server.abort();
        }
    }

    #[tokio::test]
    async fn a_refusal_that_is_for_everybody_ends_the_wait_for_all_at_once() {
        for refusal in FOR_EVERYBODY {
            let mut here = NothingSaved::with(1).await;
            let id = here.crew[0].access.id.clone();
            let key = here.crew[0].access.key(0).unwrap().to_string();
            let messages = [1, 2].map(|s| envelope(&id, &key, s, "hi"));
            let page = json!({"messages": messages, "head": 4});
            let (relay, together, server) = refuses_after_a_page(page, refusal).await;
            here.crew
                .iter_mut()
                .for_each(|s| s.access.relay = relay.clone());
            let looks = here.crew.iter_mut().map(|s| s.state(&here.store, 5_000));
            for look in futures_util::future::join_all(looks).await {
                let refused = look.err().unwrap();
                assert!(refusal.contains("429") == (refused.status() == Some(429)));
            }
            assert_eq!(together.lock().unwrap().1, 4);
            server.abort();
            here.server.abort();
        }
    }

    #[tokio::test]
    async fn the_others_load_what_the_first_saved_only_once_it_has_trimmed_too() {
        let mut here = NothingSaved::with(6).await;
        let [first, other, ..] = &mut here.crew[..] else {
            panic!("a crew of five");
        };
        let read = first.catch_up(&here.store, 5_000, WhenLate::Downloads);
        let (log, trims) = read.await.unwrap();
        assert_eq!(log.len(), 6);
        assert!(trims.is_some());
        let moment = Duration::from_millis(200);
        let waits = tokio::time::timeout(moment, other.sync(&here.store, 5_000)).await;
        assert!(waits.is_err() && other.log.is_none());
        drop(trims);
        assert_eq!(other.sync(&here.store, 5_000).await.unwrap().len(), 6);
        assert_eq!(asked_for(&here.asked, "since=0&"), 1);
        here.server.abort();
    }

    #[tokio::test]
    async fn who_goes_first_with_nothing_saved_and_is_stopped_or_removed_holds_nobody_back() {
        let refusal = "HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\n\
                       content-length: 42\r\nconnection: close\r\n\r\n\
                       {\"error\":\"not a member\",\"tag\":\"NotMember\"}";
        for answer in [None, Some((0, refusal))] {
            let mut here = NothingSaved::with(6).await;
            let (elsewhere, _, answering) = stand_in(answer).await;
            let (first, others) = here.crew.split_first_mut().unwrap();
            first.access.relay = elsewhere;
            let began = tokio::time::Instant::now();
            let stopped = Duration::from_millis(300);
            let first = tokio::time::timeout(stopped, first.state(&here.store, 5_000));
            let looks = others.iter_mut().map(|s| s.state(&here.store, 5_000));
            let (first, looks) = tokio::join!(first, futures_util::future::join_all(looks));
            assert!(first.map_or(answer.is_none(), |look| look.is_err()));
            for look in looks {
                assert_eq!(seqs(look), (1..=6).collect::<Vec<_>>());
            }
            assert!(began.elapsed() < WAITS);
            assert_eq!(asked_for(&here.asked, "since=0&"), 1);
            here.server.abort();
            answering.abort();
        }
    }

    #[tokio::test]
    async fn when_the_first_cannot_save_the_others_read_the_channel_without_a_queue() {
        let mut here = NothingSaved::with(6).await;
        let no_key = tempfile::tempdir().unwrap();
        here.crew[0].keys = Some(no_key.path().to_owned());
        let began = tokio::time::Instant::now();
        let looks = here.crew.iter_mut().map(|s| s.state(&here.store, 5_000));
        for look in futures_util::future::join_all(looks).await {
            assert_eq!(seqs(look), (1..=6).collect::<Vec<_>>());
        }
        assert!(began.elapsed() < WAITS);
        assert_eq!((here.crew[0].saved, here.crew[4].saved), (0, 6));
        assert_eq!(asked_for(&here.asked, "since=0&"), 5);
        here.server.abort();
    }

    #[tokio::test]
    async fn who_waited_in_vain_with_nothing_saved_reads_the_whole_channel() {
        let mut here = NothingSaved::with(6).await;
        let pool = here.crew[0].pool.clone();
        let now = tokio::time::Instant::now();
        let Place::First { turn, .. } = pool.turns.place_with_nothing(now).await else {
            panic!("somebody else is first");
        };
        let [reads, writes, ..] = &mut here.crew[..] else {
            panic!("a crew of five");
        };
        let store = &here.store;
        let (read, written) = tokio::join!(
            reads.state_to_read(store, 5_000),
            writes.state(store, 5_000)
        );
        let took = now.elapsed();
        assert!(took >= WAITS && took < WAITS * 2, "{took:?}");
        for look in [read, written] {
            assert_eq!(seqs(look), (1..=6).collect::<Vec<_>>());
        }
        assert_eq!(asked_for(&here.asked, "since=0&"), 2);
        assert_eq!(
            store.log_load(here.dir.path(), "ROOM").unwrap().log.len(),
            6
        );
        drop(turn);
        here.server.abort();
    }

    #[tokio::test]
    async fn sessions_with_nothing_saved_do_not_queue_for_a_relay_that_is_gone() {
        let mut here = NothingSaved::with(1).await;
        let (gone, asked, answering) = stand_in(Some((0, ""))).await;
        here.crew
            .iter_mut()
            .for_each(|s| s.access.relay = gone.clone());
        let began = tokio::time::Instant::now();
        assert!(here.crew[0].state(&here.store, 5_000).await.is_err());
        let one_took = began.elapsed();
        let alone = asked_for(&asked, "since=0&");
        let began = tokio::time::Instant::now();
        let looks = here.crew.iter_mut().map(|s| s.state(&here.store, 5_000));
        for look in futures_util::future::join_all(looks).await {
            assert!(look.is_err());
        }
        assert!(began.elapsed() < one_took * 4);
        assert_eq!(asked_for(&asked, "since=0&"), alone * 6);
        here.server.abort();
        answering.abort();
    }

    #[tokio::test]
    async fn sessions_load_their_saved_state_one_by_one_and_not_while_another_downloads() {
        let id = kiwi_proto::Identity::generate("wren");
        let key = kiwi_proto::crypto::new_channel_key();
        let (relay, _, server) = stand_in(Some((0, ""))).await;
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("kiwi.db")).unwrap();
        let mut crew = crew(&id, &key, relay, dir.path());
        let pool = crew[0].pool.clone();
        let mut loaded_after_one_poll = async || {
            let looks = crew
                .iter_mut()
                .map(|s| s.renew(&store, 5_000, WhenLate::Downloads));
            let mut looks = Box::pin(futures_util::future::join_all(looks));
            let polled = std::future::poll_fn(|cx| {
                std::task::Poll::Ready(looks.as_mut().poll(cx).is_pending())
            });
            assert!(polled.await);
            drop(looks);
            let loaded = crew.iter().filter(|s| s.log.is_some()).count();
            crew.iter_mut().for_each(|s| s.log = None);
            loaded
        };
        assert_eq!(loaded_after_one_poll().await, 1);
        let place = pool.turns.place(tokio::time::Instant::now()).await;
        let Place::First { turn, .. } = place else {
            panic!("somebody else is first");
        };
        assert_eq!(loaded_after_one_poll().await, 0);
        drop(turn);
        server.abort();
    }

    #[test]
    fn sessions_trim_beside_the_daemons_thread_and_one_at_a_time() {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .start_paused(true)
            .max_blocking_threads(1)
            .build()
            .unwrap()
            .block_on(trims_beside_the_daemons_thread_and_one_at_a_time());
    }

    async fn trims_beside_the_daemons_thread_and_one_at_a_time() {
        let id = kiwi_proto::Identity::generate("wren");
        let key = kiwi_proto::crypto::new_channel_key();
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("kiwi.db")).unwrap();
        let mut crew = crew(&id, &key, "http://127.0.0.1:9".into(), dir.path());
        let pool = crew[0].pool.clone();
        let message = |seq: i64| {
            serde_json::from_value(json!({
                "v": 1, "id": format!("m{seq}"), "from": "ann", "pk": "a", "kind": "msg",
                "body": "hi", "ts": seq, "rts": seq, "seq": seq, "sigOk": true,
            }))
            .unwrap()
        };
        let log: Vec<Message> = (1..=1_000).map(message).collect();
        let nobody = Roster::default();
        let other_thread_is_busy = stopped_clock_stands_still();
        let mut trims = Box::pin(crew[0].trim(&store, &log, &nobody, 0, 5_000));
        let waits =
            std::future::poll_fn(|cx| std::task::Poll::Ready(trims.as_mut().poll(cx).is_pending()));
        assert!(waits.await, "the daemon's thread did the work");
        let another = pool.turns.trims.try_lock();
        assert!(another.is_err(), "two could trim at once");
        drop(other_thread_is_busy);
        let _ = trims.await;

        let another = pool.turns.trims.lock().await;
        let began = tokio::time::Instant::now();
        let trimmed = crew[1].trim(&store, &log, &nobody, 0, 5_000).await;
        assert!(trimmed.is_none());
        assert_eq!(began.elapsed(), WAITS);
        drop(another);
        let began = tokio::time::Instant::now();
        let other_thread_is_busy = stopped_clock_stands_still();
        let mut trims = Box::pin(crew[1].trim(&store, &log, &nobody, 0, 5_000));
        let waits =
            std::future::poll_fn(|cx| std::task::Poll::Ready(trims.as_mut().poll(cx).is_pending()));
        assert!(waits.await, "it doesn't trim");
        assert!(pool.turns.trims.try_lock().is_err(), "it doesn't trim");
        drop(other_thread_is_busy);
        let _ = trims.await;
        assert_eq!(began.elapsed(), Duration::ZERO);
    }

    #[tokio::test]
    async fn sessions_with_an_older_base_do_not_queue_for_a_relay_that_is_gone() {
        let id = kiwi_proto::Identity::generate("wren");
        let key = kiwi_proto::crypto::new_channel_key();
        let (relay, asked, server) = stand_in(Some((0, ""))).await;
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("kiwi.db")).unwrap();
        keep_older_base(&store);
        let mut crew = crew(&id, &key, relay, dir.path());
        let from_start = || {
            let asked = std::mem::take(&mut *asked.lock().unwrap());
            asked.iter().filter(|a| a.contains("since=0&")).count()
        };
        let alone = crew[0].renew(&store, 5_000, WhenLate::Downloads).await;
        assert!(alone.is_ok_and(|turn| turn.is_none()));
        let once = from_start();
        assert!(once > 0);
        let looks = crew
            .iter_mut()
            .map(|s| s.renew(&store, 5_000, WhenLate::Downloads));
        for look in futures_util::future::join_all(looks).await {
            assert!(look.is_ok_and(|turn| turn.is_none()));
        }
        assert_eq!(from_start(), once);
        assert!(
            crew.iter()
                .all(|s| s.base.as_ref().is_some_and(|b| b.n == 3))
        );
        server.abort();
    }

    async fn stand_in(
        answer: Option<(u64, &'static str)>,
    ) -> (String, Arc<Mutex<Vec<String>>>, tokio::task::JoinHandle<()>) {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let relay = format!("http://{}", l.local_addr().unwrap());
        let asked = Arc::new(Mutex::new(Vec::new()));
        let heard = asked.clone();
        let server = tokio::spawn(async move {
            let mut open = Vec::new();
            while let Ok((mut s, _)) = l.accept().await {
                let mut buf = vec![0u8; 8192];
                let n = s.read(&mut buf).await.unwrap_or(0);
                let line = String::from_utf8_lossy(&buf[..n]).into_owned();
                heard.lock().unwrap().push(line);
                if let Some((after, answer)) = answer {
                    tokio::time::sleep(Duration::from_secs(after)).await;
                    let _ = s.write_all(answer.as_bytes()).await;
                } else {
                    open.push(s);
                }
            }
        });
        (relay, asked, server)
    }

    async fn hears_from_start(asked: &Mutex<Vec<String>>, wanted: usize) -> usize {
        let heard = || {
            let asked = asked.lock().unwrap();
            asked.iter().filter(|a| a.contains("since=0&")).count()
        };
        let mut looks = 0;
        while heard() < wanted && looks < 1_000 {
            looks += 1;
            let moment = || std::thread::sleep(Duration::from_millis(5));
            tokio::task::spawn_blocking(moment).await.unwrap();
        }
        let heard = heard();
        asked.lock().unwrap().clear();
        heard
    }

    #[tokio::test(start_paused = true)]
    async fn a_silent_relay_costs_everybody_one_wait_at_most() {
        let id = kiwi_proto::Identity::generate("wren");
        let key = kiwi_proto::crypto::new_channel_key();
        let (relay, asked, server) = stand_in(None).await;
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("kiwi.db")).unwrap();
        keep_older_base(&store);

        let mut single = crew(&id, &key, relay.clone(), dir.path());
        let began = tokio::time::Instant::now();
        let _ = single[0].state(&store, 5_000).await;
        let alone = began.elapsed().as_secs();
        assert_eq!(hears_from_start(&asked, 1).await, 1);

        let mut crew = crew(&id, &key, relay, dir.path());
        let [first, wakes, wakes_too, writes, comes_late] = &mut crew[..] else {
            panic!("a crew of five");
        };
        let began = tokio::time::Instant::now();
        let wake = async |s: &mut Session| {
            let look = s.renew(&store, 5_000, WhenLate::GoesOn);
            let renewed = http::until_silent(look).await;
            (renewed.is_some(), began.elapsed().as_secs())
        };
        let write = async |s: &mut Session, starts: u64| {
            tokio::time::sleep(Duration::from_secs(starts)).await;
            let _ = s.state(&store, 5_000).await;
            began.elapsed().as_secs() - starts
        };
        let ends = tokio::join!(
            wake(first),
            wake(wakes),
            wake(wakes_too),
            write(writes, 1),
            write(comes_late, 28),
        );
        let (cut_off, went_on) = ((false, 30), (true, 5));
        let without_its_own = alone - 30;
        let wrote = (alone + 5, without_its_own + 2);
        assert_eq!(ends, (cut_off, went_on, went_on, wrote.0, wrote.1));
        assert_eq!(hears_from_start(&asked, 2).await, 2);
        server.abort();
    }

    #[tokio::test]
    async fn a_removed_seat_that_goes_first_holds_nobody_back() {
        let refusal = "HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\n\
                       content-length: 42\r\nconnection: close\r\n\r\n\
                       {\"error\":\"not a member\",\"tag\":\"NotMember\"}";
        for after in [0, 7] {
            let id = kiwi_proto::Identity::generate("wren");
            let key = kiwi_proto::crypto::new_channel_key();
            let envs = (1..=6).map(|s| envelope(&id, &key, s, &format!("hi {s}")));
            let asked = Arc::new(Mutex::new(Vec::new()));
            let members = json!([record(&id, &key, &id)]);
            let (relay, server) = relay_counting(envs.collect(), members, asked.clone()).await;
            let (refuses, refused, refusing) = stand_in(Some((after, refusal))).await;
            let dir = tempfile::tempdir().unwrap();
            let store = Store::open(&dir.path().join("kiwi.db")).unwrap();
            keep_older_base(&store);
            let mut crew = crew(&id, &key, relay, dir.path());
            crew[0].access.relay = refuses;
            let began = tokio::time::Instant::now();
            let looks = crew.iter_mut().take(if after == 0 { 5 } else { 2 });
            let looks = looks.map(|s| async {
                let turn = s.renew(&store, 5_000, WhenLate::Downloads).await;
                assert!(turn.is_ok());
                drop(turn);
                (s.base.is_none(), began.elapsed().as_secs())
            });
            let ends = futures_util::future::join_all(looks).await;
            assert_eq!(refused.lock().unwrap().len(), 1);
            let (first, others) = ends.split_first().unwrap();
            assert!(!first.0);
            assert!(others.iter().all(|(renewed, took)| *renewed && *took < 7));
            let asked = asked.lock().unwrap();
            let from_start = asked.iter().filter(|a| a.contains("since=0&")).count();
            assert_eq!(from_start, 2);
            server.abort();
            refusing.abort();
        }
    }

    #[tokio::test]
    async fn a_long_download_holds_a_writer_and_a_reader_for_a_moment_only() {
        let id = kiwi_proto::Identity::generate("wren");
        let key = kiwi_proto::crypto::new_channel_key();
        let envs = (1..=6).map(|s| envelope(&id, &key, s, &format!("hi {s}")));
        let asked = Arc::new(Mutex::new(Vec::new()));
        let members = json!([record(&id, &key, &id)]);
        let (relay, server) = relay_counting(envs.collect(), members, asked.clone()).await;
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("kiwi.db")).unwrap();
        keep_older_base(&store);
        let mut crew = crew(&id, &key, relay, dir.path());
        let pool = crew[0].pool.clone();
        let place = pool.turns.place(tokio::time::Instant::now()).await;
        let Place::First { turn, .. } = place else {
            panic!("somebody else is first");
        };
        let [reads, writes, later, ..] = &mut crew[..] else {
            panic!("a crew of five");
        };
        let from_start = || {
            let asked = asked.lock().unwrap();
            asked.iter().filter(|a| a.contains("since=0&")).count()
        };
        {
            let began = tokio::time::Instant::now();
            assert!(reads.state_to_read(&store, 5_000).await.is_ok());
            assert!(reads.state_to_read(&store, 5_000).await.is_ok());
            let took = began.elapsed();
            assert!(took >= WAITS && took < WAITS * 2, "{took:?}");
            assert!(reads.base.is_some());
            assert_eq!(from_start(), 0);

            let began = tokio::time::Instant::now();
            let written = writes.state(&store, 5_000).await.unwrap();
            let took = began.elapsed();
            assert!(took >= WAITS && took < WAITS * 2, "{took:?}");
            assert_eq!(written.messages.len(), 6);
            assert_eq!(from_start(), 2);

            let read = later.state_to_read(&store, 5_000).await.unwrap();
            assert_eq!(read.messages.len(), 6);
            assert_eq!(from_start(), 2);
        }
        drop(turn);
        server.abort();
    }

    #[tokio::test]
    async fn an_older_base_asks_once_for_a_history_the_relay_no_longer_has() {
        let id = kiwi_proto::Identity::generate("wren");
        let key = kiwi_proto::crypto::new_channel_key();
        let all: Vec<Value> = (1..=6)
            .map(|s| envelope(&id, &key, s, &format!("hi {s}")))
            .collect();
        let members = json!([record(&id, &key, &id)]);
        let trimmed = all[2..].to_vec();
        let holed = [&all[..1], &all[3..]].concat();
        for (envs, first_look, replaced) in [(trimmed, 1, false), (holed, 2, false), (all, 2, true)]
        {
            let asked = Arc::new(Mutex::new(Vec::new()));
            let (relay, server) = relay_counting(envs, members.clone(), asked.clone()).await;
            let dir = tempfile::tempdir().unwrap();
            let store = Store::open(&dir.path().join("kiwi.db")).unwrap();
            let access = Access {
                relay,
                room: "ROOM".into(),
                owner_pk: id.pk.clone(),
                epoch: 0,
                keys: json!({"0": key}).as_object().cloned().unwrap(),
                id: id.clone(),
            };
            let mut s = Session::without_key_file("ch", dir.path().to_path_buf(), access);
            s.pool = Arc::default();
            keep_older_base(&store);
            let from_start = || {
                let asked = std::mem::take(&mut *asked.lock().unwrap());
                asked.iter().filter(|a| a.contains("since=0&")).count()
            };
            let log = s.sync(&store, 5_000).await.unwrap();
            let start = if replaced { 1 } else { 4 };
            let seqs: Vec<i64> = log.iter().map(|m| m.seq).collect();
            assert_eq!(seqs, (start..=6).collect::<Vec<_>>());
            assert_eq!(s.base.is_none(), replaced);
            assert_eq!(from_start(), first_look);
            for _ in 0..2 {
                s.look_again();
                assert_eq!(s.sync(&store, 5_000).await.unwrap().len(), log.len());
            }
            assert_eq!(from_start(), 0);
            server.abort();
        }
    }

    #[tokio::test]
    async fn a_session_that_rested_comes_back_as_after_a_restart() {
        let (mut s, store, _dir, asked) = resting().await;
        let before = s.state(&store, 5_000).await.unwrap();
        s.marked_to = 2;
        s.unused_for(61);
        assert!(s.rest(&store, true) && !s.has_read() && s.kept.is_none() && s.base.is_none());
        assert!(!s.rest(&store, true));
        assert_eq!(s.marked_to, 2);
        let asks = |asked: &Mutex<Vec<String>>| {
            let mut all = std::mem::take(&mut *asked.lock().unwrap());
            all.iter_mut()
                .for_each(|a| a.truncate(a.find("&").unwrap_or(a.len())));
            all
        };
        asks(&asked);
        let back = s.state(&store, 5_000).await.unwrap();
        let once = asks(&asked);
        assert!(back.messages == before.messages && back.state == before.state);
        let mut restarted = Session::without_key_file("ch", s.home.clone(), s.access.clone());
        restarted.state(&store, 5_000).await.unwrap();
        let restart = asks(&asked);
        assert!(once.iter().all(|ask| restart.contains(ask)) && once.len() <= restart.len());
    }

    #[tokio::test]
    async fn a_session_with_something_left_to_do_or_save_does_not_rest() {
        let (mut s, store, dir, _asked) = resting().await;
        s.unused_for(59);
        assert!(!s.rest(&store, true), "it was used a moment ago");
        s.unused_for(61);
        assert!(!s.rest(&store, false), "a quiet one stays longer");
        s.unused_for(15 * 60 + 1);
        s.owe(4);
        assert!(
            !s.rest(&store, false),
            "it still has to fetch its own message"
        );
        s.owed = 0;
        let empty = Store::open(&dir.path().join("other.db")).unwrap();
        assert!(!s.rest(&empty, false), "the save did not reach the disk");
        assert!(s.rest(&store, false));
    }

    #[test]
    fn agents_with_the_same_base_hold_it_once() {
        let base = |body: &str| {
            let m = json!({
                "v": 1, "id": "m1", "from": "ann", "pk": "a", "kind": "ask", "body": body,
                "ts": 1_000, "rts": 1_000, "seq": 1, "sigOk": true,
            });
            let log: Vec<Message> = vec![serde_json::from_value(m).unwrap()];
            let ann = json!([{ "name": "ann", "pk": "a", "owner": true, "at": 1, "active": true, "kind": "human" }]);
            let roster: Roster = serde_json::from_value(ann).unwrap();
            let mut base = None;
            let mut keep = |b| base = Some(b);
            fold_with_base(&log, &roster, 2_000, None, None, None, Some(&mut keep));
            base.unwrap()
        };
        let one = one_copy(base("for everyone"));
        assert!(Arc::ptr_eq(&one, &one_copy(base("for everyone"))));
        let other = one_copy(base("for one agent only"));
        assert!(!Arc::ptr_eq(&one, &other));
        let gone = Arc::downgrade(&other);
        drop(other);
        assert!(gone.upgrade().is_none());
    }

    #[test]
    fn a_kept_state_goes_on_only_while_nothing_under_it_changed() {
        let access = Access {
            relay: String::new(),
            room: "ROOM".into(),
            owner_pk: String::new(),
            epoch: 0,
            keys: serde_json::Map::new(),
            id: kiwi_proto::Identity::generate("wren"),
        };
        let session = |room: &str| {
            let room = room.to_string();
            Session::new(
                "ch",
                PathBuf::new(),
                Access {
                    room,
                    ..access.clone()
                },
            )
        };
        let log: Vec<Message> = (1..=9)
            .map(|seq| {
                let m = json!({
                    "v": 1, "id": format!("m{seq}"), "from": "ann", "pk": "a", "kind": "msg", "body": format!("hi {seq}"),
                    "ts": seq * 1_000, "rts": seq * 1_000, "seq": seq, "sigOk": true,
                });
                serde_json::from_value(m).unwrap()
            })
            .collect();
        let person = |scopes: &[&str]| -> Roster {
            serde_json::from_value(json!([{
                "name": "ann", "pk": "a", "owner": false, "at": 1, "active": true, "kind": "human", "scopes": scopes,
            }]))
            .unwrap()
        };
        let (reads, writes) = (person(&["ask"]), person(&["post"]));
        let mut base = None;
        let mut keep = |b| base = Some(b);
        fold_with_base(&log[..4], &writes, 4_000, None, None, None, Some(&mut keep));
        let mut edited = log.clone();
        edited[1].body = "other words".into();

        let mut s = session("GOES-ON");
        let look = |s: &mut Session, log: &[Message], roster: &Roster, goes_on: bool| {
            let now = last_seq(log) * 1_000;
            let mut fresh = session("WHOLE");
            fresh.base = s.base.clone();
            fresh.rooms_floor = s.rooms_floor.clone();
            let whole = fresh.fold(log, roster, now);
            let was = s.kept.clone();
            assert!(s.fold(log, roster, now) == whole);
            let went_on = was.is_some_and(|k| Arc::ptr_eq(&k, s.kept.as_ref().unwrap()));
            assert_eq!(went_on, goes_on);
        };
        look(&mut s, &log[..3], &writes, false);
        look(&mut s, &log[..3], &writes, true);
        look(&mut s, &log[..6], &writes, true);
        look(&mut s, &edited[..7], &writes, false);
        look(&mut s, &log[..7], &writes, false);
        look(&mut s, &log[..8], &reads, false);
        s.rooms_floor = Some(Some(RoomsFloor {
            list: vec![],
            since: 1,
        }));
        look(&mut s, &log[..8], &reads, false);
        look(&mut s, &log[..9], &reads, true);
        s.base = base.map(Arc::new);
        look(&mut s, &log[4..], &reads, false);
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
        let mut s = Session::without_key_file("ch", dir.path().to_path_buf(), access);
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

    pub(in crate::session) fn reply(
        id: &kiwi_proto::Identity,
        key: &str,
        seq: i64,
        body: &str,
        re: i64,
    ) -> Value {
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
        let mut s = Session::without_key_file("ch", dir.path().to_path_buf(), access);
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
        let mut s = Session::without_key_file("ch", dir.path().to_path_buf(), access);
        store.cursor_write(dir.path(), "ch", "wren", 0).unwrap();
        assert_eq!(s.unread_count(&store, 5_000).await.unwrap(), (1, false));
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
        let mut s = Session::without_key_file("ch", dir.path().to_path_buf(), access.clone());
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
        let mut other = Session::without_key_file("ch", other_dir.path().to_path_buf(), access);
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
        room_key: String,
        owner: kiwi_proto::Identity,
        envs: Vec<Value>,
        members: Value,
        inside: kiwi_proto::Identity,
        outside: kiwi_proto::Identity,
        dir: tempfile::TempDir,
    }

    fn sealed_by(owner: &kiwi_proto::Identity, key: &str, base: &FoldBase) -> Value {
        use kiwi_core::snapshot::{bound_to, snapshot_plain, statement};
        let hash = |b: &[u8]| {
            let hex = kiwi_proto::crypto::blob_id(b);
            let raw: Vec<u8> = (0..32)
                .map(|i| u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).unwrap())
                .collect();
            kiwi_proto::b64url(&raw)
        };
        let plain = snapshot_plain("ROOM", base).to_string().into_bytes();
        let blocks: Vec<&[u8]> = plain.chunks(60_000).collect();
        let mut packed = Vec::new();
        for (i, block) in blocks.iter().enumerate() {
            let len = block.len() as u16;
            packed.push(u8::from(i + 1 == blocks.len()));
            packed.extend(len.to_le_bytes());
            packed.extend((!len).to_le_bytes());
            packed.extend(*block);
        }
        let (n, hashed) = (base.n, hash(&plain));
        let s = kiwi_proto::crypto::seal_bytes(key, &packed, &bound_to("ROOM", n, 0)).unwrap();
        let over = hash(format!("{}.{}", s.iv, s.ct).as_bytes());
        let said = statement("ROOM", n, 0, &hashed, &over);
        let signed = owner.sign(said.as_object().unwrap()).unwrap();
        json!({"n": n, "e": 0, "iv": s.iv, "ct": s.ct, "hash": hashed, "sig": signed["sig"]})
    }

    impl PrivateRoom {
        fn store(&self, name: &str) -> Store {
            Store::open(&self.dir.path().join(name)).unwrap()
        }

        fn session(&self, id: &kiwi_proto::Identity) -> Session {
            let access = Access {
                relay: self.url.clone(),
                room: "ROOM".into(),
                owner_pk: self.owner.pk.clone(),
                epoch: 0,
                keys: json!({"0": self.key}).as_object().cloned().unwrap(),
                id: id.clone(),
            };
            Session::without_key_file("ch", self.dir.path().to_path_buf(), access)
        }

        async fn look(&self, id: &kiwi_proto::Identity, store: &Store) -> View {
            self.session(id).state(store, 50_000).await.unwrap()
        }

        async fn serve(&mut self, first: usize, snapshot: Value) {
            self.serve_only(self.envs[first - 1..].to_vec(), snapshot)
                .await;
        }

        async fn serve_only(&mut self, envs: Vec<Value>, snapshot: Value) {
            self.server.abort();
            (self.url, self.server) =
                relay_serving(envs, self.members.clone(), snapshot, Arc::default()).await;
        }

        async fn base(&self, private: bool, upto: i64) -> FoldBase {
            let store = Store::memory().unwrap();
            let mut s = self.session(&self.inside);
            let view = s.state(&store, 50_000).await.unwrap();
            let roster = s.members(&store, false).await.unwrap();
            let seen = match private {
                true => view.messages,
                false => public_view(&view.messages),
            };
            let covered: Vec<Message> = seen.into_iter().filter(|m| m.seq <= upto).collect();
            let mut base = None;
            let mut keep = |b: FoldBase| base = Some(b);
            fold_with_base(&covered, &roster, 50_000, None, None, None, Some(&mut keep));
            base.unwrap()
        }

        fn sealed(&self, base: &FoldBase) -> Value {
            sealed_by(&self.owner, &self.key, base)
        }

        async fn legacy(&self, store: &Store, trimmed: Option<i64>) {
            let view = self.look(&self.inside, &Store::memory().unwrap()).await;
            let base = match trimmed {
                Some(upto) => Some(kiwi_core::base_wire::to_wire(&self.base(true, upto).await)),
                None => None,
            };
            store
                .older_version_wrote("ROOM", &to_values(&view.messages), base.as_ref())
                .unwrap();
        }

        fn sealed_change(&self, id: &kiwi_proto::Identity, seq: i64, ev: Value) -> Value {
            use kiwi_proto::crypto::seal;
            let signed = |rest: Value| {
                let mut p = json!({"v": 1, "from": id.name, "kind": "event", "body": "", "ts": 1});
                p.as_object_mut()
                    .unwrap()
                    .extend(rest.as_object().unwrap().clone());
                Value::Object(id.sign(p.as_object().unwrap()).unwrap())
            };
            let inner = signed(json!({"id": format!("inner{seq}"), "room": "r1", "ev": ev}));
            let s = seal(&self.room_key, "ROOM/room/r1/1", &inner, false).unwrap();
            let ev = json!({"op": "room.msg", "room": "r1", "n": 1, "iv": s.iv, "ct": s.ct});
            let outer = signed(json!({"id": format!("m{seq}"), "ev": ev}));
            let s = seal(&self.key, "ROOM", &outer, false).unwrap();
            json!({"seq": seq, "ts": 1000 + seq, "iv": s.iv, "ct": s.ct})
        }

        fn on_disk(&self, name: &str) -> String {
            ["", "-wal"]
                .map(|end| std::fs::read(self.dir.path().join(format!("{name}{end}"))))
                .into_iter()
                .flatten()
                .map(|b| String::from_utf8_lossy(&b).into_owned())
                .collect()
        }
    }

    struct Head(i64);

    impl crate::live::Peek for Head {
        fn peek(
            &self,
        ) -> std::pin::Pin<
            Box<dyn std::future::Future<Output = Option<crate::live::Probe>> + Send + '_>,
        > {
            Box::pin(async {
                Some(crate::live::Probe {
                    head: self.0,
                    changes: 0,
                })
            })
        }
    }

    async fn private_room(before: i64, after: i64) -> PrivateRoom {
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
        let spec = json!({"op": "spec.set", "ask": before + 2, "text": "- [ ] plants watered"});
        let at = |seq: i64| before + seq;
        let mut envs: Vec<Value> = (1..=before)
            .map(|seq| envelope(&owner, &key, seq, "hello all"))
            .collect();
        envs.extend([
            sent(at(1), signed(&owner, at(1), json!({"ev": made}))),
            letter(&owner, at(2), json!({"kind": "msg", "body": LETTER})),
            letter(
                &inside,
                at(3),
                json!({"kind": "ask", "to": ["ash"], "body": PRIVATE_ASK}),
            ),
            sent(
                at(4),
                signed(&owner, at(4), json!({"re": [at(2)], "ev": task})),
            ),
            sent(at(5), signed(&owner, at(5), json!({"ev": spec}))),
            letter(
                &owner,
                at(6),
                json!({"kind": "msg", "re": [at(2)], "body": "any news?"}),
            ),
        ]);
        envs.extend((at(7)..at(7) + after).map(|seq| envelope(&owner, &key, seq, "hello all")));
        let members = json!([
            record(&owner, &key, &owner),
            record(&owner, &key, &inside),
            record(&owner, &key, &outside)
        ]);
        let (url, server) = relay_with(envs.clone(), members.clone()).await;
        PrivateRoom {
            url,
            server,
            key,
            room_key,
            owner,
            envs,
            members,
            inside,
            outside,
            dir: tempfile::tempdir().unwrap(),
        }
    }

    #[tokio::test]
    async fn a_letter_another_agent_here_recovered_is_opened_by_its_member() {
        use kiwi_proto::crypto::{new_channel_key, open, seal};
        let mut r = private_room(1, 1).await;
        let newer = new_channel_key();
        let part = |k: &str| r.envs[2][k].as_str().unwrap();
        let letter = open(&r.key, "ROOM", part("iv"), part("ct")).unwrap();
        let s = seal(&newer, "ROOM", &letter, false).unwrap();
        r.envs[2] = json!({"seq": 3, "ts": 1003, "e": 1, "iv": s.iv, "ct": s.ct});
        r.serve(1, Value::Null).await;
        let store = r.store("kiwi.db");
        let read = |view: &View| view.messages.iter().any(|m| m.body == LETTER);

        let mut wren = r.session(&r.inside);
        assert!(!read(&wren.state(&store, 50_000).await.unwrap()));
        let mut finch = r.session(&r.outside);
        finch.access.keys.insert("1".into(), json!(newer));
        finch.access.epoch = 1;
        assert!(!read(&finch.state(&store, 50_000).await.unwrap()));
        r.server.abort();
        assert!(read(&wren.state(&store, 50_000).await.unwrap()));
    }

    fn private_text_in(view: &View, me: &str) -> Vec<String> {
        let state = &view.state;
        let restart = kiwi_core::reentry::reentry_text(state, me, 50_000, 4_000, "kiwi", None);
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
        let r = private_room(0, 4).await;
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
        let r = private_room(0, 4).await;
        let store = r.store("kiwi.db");
        r.look(&r.inside, &store).await;
        assert!(store.base_read(r.dir.path(), "ROOM").unwrap().is_none());
        let outside = r.look(&r.outside, &store).await;
        assert_eq!(private_text_in(&outside, "finch"), Vec::<String>::new());
        r.server.abort();
    }

    #[tokio::test]
    async fn an_outsider_sharing_the_store_sees_no_private_text_after_a_trim() {
        let r = private_room(900, 4).await;
        let store = r.store("kiwi.db");
        r.look(&r.inside, &store).await;
        assert!(store.base_read(r.dir.path(), "ROOM").unwrap().is_some());
        let outside = r.look(&r.outside, &store).await;
        assert_eq!(private_text_in(&outside, "finch"), Vec::<String>::new());
        r.server.abort();
    }

    #[tokio::test]
    async fn a_member_still_reads_the_private_room_after_an_outsider_filled_the_store() {
        let r = private_room(0, 4).await;
        let store = r.store("kiwi.db");
        r.look(&r.outside, &store).await;
        let inside = r.look(&r.inside, &store).await;
        let found = private_text_in(&inside, "wren");
        assert!(found.iter().any(|f| f == "log: letter"), "{found:?}");
        r.server.abort();
    }

    #[tokio::test]
    async fn a_deleted_private_message_shows_no_text_and_its_room_none_to_an_outsider() {
        const EDITED: &str = "the spare key is under the red pot";
        for (before, after) in [(0, 900), (900, 4)] {
            let mut r = private_room(before, after).await;
            let store = r.store("kiwi.db");
            let was = r.look(&r.inside, &store).await;
            assert!(private_text_in(&was, "wren").contains(&"log: letter".to_owned()));
            clean(&r.look(&r.outside, &store).await);
            let trimmed =
                |r: &PrivateRoom| store.base_read(r.dir.path(), "ROOM").unwrap().is_some();
            assert_eq!(trimmed(&r), before > 0);

            let (letter, ask, top) = (before + 2, before + 3, r.envs.len() as i64);
            let edit = json!({"op": "msg.edit", "seq": letter, "body": EDITED});
            let more = [
                r.sealed_change(&r.owner, top + 1, edit),
                r.sealed_change(
                    &r.owner,
                    top + 2,
                    json!({"op": "msg.delete", "seq": letter}),
                ),
                r.sealed_change(&r.inside, top + 3, json!({"op": "msg.delete", "seq": ask})),
            ];
            r.envs.extend(more);
            r.serve(1, Value::Null).await;
            for id in [&r.inside, &r.outside, &r.inside] {
                let member = id.name == "wren";
                let mut s = r.session(id);
                store.cursor_write(r.dir.path(), "ch", &id.name, 0).unwrap();
                let unread = s
                    .unread(
                        &store,
                        50_000,
                        &kiwi_core::agent_state::Delivery {
                            all: true,
                            ..Default::default()
                        },
                    )
                    .await
                    .unwrap();
                let told = json!(unread.messages).to_string();
                for text in [LETTER, EDITED, PRIVATE_ASK] {
                    assert!(!told.contains(text), "{} was told {text}", id.name);
                }
                assert_eq!(told.contains("any news?"), member);
                assert_eq!(unread.state.deleted.contains_key(&letter), member);
                let view = s.state(&store, 50_000).await.unwrap();
                let shown = s
                    .message(letter, &view.messages, &view.state)
                    .await
                    .unwrap()
                    .map(|m| super::super::not_shown::as_kept(m, &view.state).body);
                assert_eq!(shown.as_deref(), member.then_some("[deleted]"));
            }
            clean(&r.look(&r.outside, &store).await);
            assert_eq!(trimmed(&r), before > 0);
            let left = r.on_disk("kiwi.db");
            for text in [LETTER, EDITED, PRIVATE_ASK] {
                assert!(!left.contains(text), "{text} is on the disk");
            }
            r.server.abort();
        }
    }

    fn clean(view: &View) {
        assert_eq!(private_text_in(view, "finch"), Vec::<String>::new());
    }

    fn reads_it(view: &View) {
        let found = private_text_in(view, "wren");
        for place in ["log: letter", "log: ask", "open_asks: ask"] {
            assert!(found.iter().any(|f| f == place), "{place} not in {found:?}");
        }
    }

    #[tokio::test]
    async fn a_member_restarts_offline_to_the_state_it_had_whoever_trims() {
        for (before, after) in [(0, 900), (900, 4)] {
            let r = private_room(before, after).await;
            let store = r.store("kiwi.db");
            let mut running = r.session(&r.inside);
            let had = running.state(&store, 50_000).await.unwrap();
            let roster = running.members(&store, false).await.unwrap();
            clean(&r.look(&r.outside, &store).await);
            clean(&r.look(&r.outside, &store).await);
            assert_eq!(
                store.base_read(r.dir.path(), "ROOM").unwrap().is_some(),
                before > 0
            );
            r.server.abort();
            let mut again = r.session(&r.inside);
            again.live = Some(Box::new(Head(before + after + 6)));
            again.roster = Some(roster);
            let now = again.state(&store, 50_000).await.unwrap();
            reads_it(&now);
            for (was, is) in [
                (json!(had.state.ask_heads), json!(now.state.ask_heads)),
                (json!(had.state.open_asks), json!(now.state.open_asks)),
                (json!(had.state.tasks), json!(now.state.tasks)),
                (json!(had.state.specs), json!(now.state.specs)),
                (json!(had.state.rooms), json!(now.state.rooms)),
            ] {
                assert_eq!(was, is);
            }
        }
    }

    #[tokio::test]
    async fn a_scan_in_flight_dies_when_the_channel_is_read_anew() {
        use super::super::behind::{ANSWER_WAIT, Way};
        use std::sync::{Arc, Weak};
        use tokio::sync::Mutex;

        let mut r = private_room(712, 300).await;
        let seed = r.store("seed.db");
        let mut running = r.session(&r.inside);
        running.state(&seed, 50_000).await.unwrap();
        let base = seed
            .base_read(r.dir.path(), "ROOM")
            .unwrap()
            .expect("no trim happened");
        let roster = running.members(&seed, false).await.unwrap();
        drop(running);
        let rows = seed.log_read(r.dir.path(), "ROOM").unwrap();
        let cache = r.dir.path().join("cache");
        std::fs::create_dir_all(&cache).unwrap();
        let text: String = rows
            .iter()
            .filter(|m| m["seq"].as_i64().unwrap() <= 720)
            .map(|m| format!("{m}\n"))
            .collect();
        std::fs::write(cache.join("ROOM.jsonl"), text).unwrap();
        let store = r.store("kiwi.db");
        store.log_append("ROOM", &rows).unwrap();
        assert!(
            store
                .log_change("ROOM", Change::KeepBase { base: &base })
                .unwrap()
        );
        store.cursor_write(r.dir.path(), "ch", "wren", 10).unwrap();
        r.server.abort();

        let mut session = r.session(&r.inside);
        session.live = Some(Box::new(Head(1_018)));
        session.roster = Some(roster);
        let seat = Arc::new_cyclic(|seat: &Weak<Mutex<Session>>| {
            session.reached_by(Way {
                seat: seat.clone(),
                shared: Weak::new(),
                patience: ANSWER_WAIT,
            });
            Mutex::new(session)
        });
        let all = kiwi_core::agent_state::Delivery::default();
        let seqs = |u: &Unread| u.messages.iter().map(|m| m.seq).collect::<Vec<_>>();
        let dir = r.dir.path().to_path_buf();
        let cursor = || store.cursor_read(&dir, "ch", "wren").unwrap().unwrap();

        let first = {
            let mut s = seat.lock().await;
            s.look_again();
            s.unread(&store, 50_000, &all).await.unwrap()
        };
        assert!(first.open, "a scan over the trimmed part should be open");
        let here = seqs(&first);
        assert!(
            here.iter().all(|s| *s > 500) && here.contains(&714),
            "the local part: {here:?}"
        );
        assert_eq!(
            first.messages.iter().filter(|m| m.body == LETTER).count(),
            1,
            "the letter above the trim shows"
        );
        seat.lock().await.commit(&store, &first, None).await;
        assert_eq!(cursor(), 10, "the gap was passed");

        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        r.serve(1, Value::Null).await;
        {
            let mut s = seat.lock().await;
            assert_eq!(s.behind.scans(), 1);
            s.access.relay = r.url.clone();
            s.replay_whole(&store, 50_000).await;
            assert_eq!(s.behind.scans(), 0, "the scan outlived the old log");
        }

        let mut got: Vec<i64> = vec![];
        for _ in 0..100 {
            let u = {
                let mut s = seat.lock().await;
                s.access.relay = r.url.clone();
                s.look_again();
                s.unread(&store, 50_000, &all).await.unwrap()
            };
            let done = !u.open;
            assert!(
                u.messages.iter().all(|m| m.body != LETTER),
                "the letter came twice"
            );
            got.extend(seqs(&u));
            seat.lock().await.commit(&store, &u, None).await;
            if done {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        got.sort_unstable();
        assert_eq!(got, (11..=500).collect::<Vec<_>>());
        assert_eq!(cursor(), 1_018);
        assert!(!store.log_aside("ROOM").unwrap());

        let last = {
            let mut s = seat.lock().await;
            s.look_again();
            s.unread(&store, 50_000, &all).await.unwrap()
        };
        assert!(last.messages.is_empty() && !last.open);
        r.server.abort();
    }

    #[tokio::test]
    async fn a_fresh_home_replays_a_sealed_channel_instead_of_starting_at_its_snapshot() {
        let mut r = private_room(17, 100).await;
        for marked in [true, false] {
            let mut base = r.base(false, 100).await;
            base.public_only = marked.then_some(true);
            let snapshot = r.sealed(&base);
            r.serve(1, snapshot).await;
            let store = r.store(&format!("{marked}.db"));
            clean(&r.look(&r.outside, &store).await);
            reads_it(&r.look(&r.inside, &store).await);
            reads_it(&r.look(&r.inside, &store).await);
            clean(&r.look(&r.outside, &store).await);
        }
        r.server.abort();
    }

    #[tokio::test]
    async fn a_channel_whose_start_is_gone_keeps_its_board_without_message_text() {
        let mut r = private_room(0, 100).await;
        let leaked = r.base(true, 100).await;
        let snapshot = r.sealed(&leaked);
        r.serve(50, snapshot).await;
        let store = r.store("kiwi.db");
        for id in [&r.outside, &r.inside, &r.outside] {
            let mut s = r.session(id);
            let view = s.state(&store, 50_000).await.unwrap();
            assert_eq!(view.state.tasks.get(&4).unwrap().title, "Water the plants");
            assert!(!view.state.specs.contains_key(&2));
            let told = json!([view.messages, view.state]).to_string();
            assert!(!told.contains(LETTER) && !told.contains(PRIVATE_ASK));
            assert!(!view.state.ask_heads.contains_key(&2));
            assert!(view.state.open_asks.is_empty());
            assert_eq!(told.contains(ROOM_NAME), id.name == "wren");
            assert_eq!(s.missing_private().is_some(), id.name == "wren");
        }
        r.server.abort();
    }

    #[tokio::test]
    async fn showing_an_older_private_message_leaves_the_shared_log_and_its_trims_alone() {
        let mut r = private_room(0, 0).await;
        let mut envs = r.envs[..2].to_vec();
        envs[0] = envelope(&r.owner, &r.key, 1, "hello all");
        envs.extend((3..=1_110).map(|seq| envelope(&r.owner, &r.key, seq, "hello all")));
        r.envs = envs.clone();
        r.serve(1, Value::Null).await;
        let base = r.base(false, 300).await;
        assert_eq!(base.n, 300);
        let snapshot = r.sealed(&base);
        for id in [&r.inside.clone(), &r.outside.clone()] {
            let store = r.store(&format!("{}.db", id.name));
            r.serve_only(envs[..300].to_vec(), snapshot.clone()).await;
            let mut s = r.session(id);
            let view = s.state(&store, 50_000).await.unwrap();
            assert_eq!(s.base.as_ref().map(|b| b.n), Some(300));
            let held = s.held;
            let found = s.message(2, &view.messages, &view.state).await.unwrap();
            assert!(found.is_none());
            s.earlier(vec![], &view.state, 10_000, 0, &|_| true).await;
            s.look_again();
            s.state(&store, 50_000).await.unwrap();
            assert_eq!(s.held, held);
            assert!(store.log_read(r.dir.path(), "ROOM").unwrap().is_empty());

            r.serve_only(envs.clone(), snapshot.clone()).await;
            s.access.relay = r.url.clone();
            s.look_again();
            s.state(&store, 50_000).await.unwrap();
            assert_eq!(s.held, 1_110);
            assert_eq!(s.base.as_ref().map(|b| b.n), Some(500));
        }
        r.server.abort();
    }

    #[tokio::test]
    async fn older_private_messages_are_shown_to_their_member_only_and_never_saved_open() {
        use super::super::post::EscalateAsk;
        use kiwi_core::send::SendOptions;
        let mut r = private_room(0, 100).await;
        let snapshot = r.sealed(&r.base(false, 100).await);
        r.serve(2, snapshot).await;
        let store = r.store("kiwi.db");
        for id in [&r.inside, &r.outside, &r.inside] {
            let member = id.name == "wren";
            let mut s = r.session(id);
            let View {
                mut messages,
                state,
            } = s.state(&store, 50_000).await.unwrap();
            messages.retain(|m| m.seq > 100);
            let before = store.log_read(r.dir.path(), "ROOM").unwrap();
            let letter = s.message(2, &messages, &state).await.unwrap();
            assert_eq!(
                letter.as_ref().map(|m| m.body.as_str()),
                member.then_some(LETTER)
            );
            let task = s.message(4, &messages, &state).await.unwrap().unwrap();
            let thread = s.with_thread(&task, &messages, &state).await;
            let all = s.earlier(messages, &state, 10_000, 0, &|_| true).await;
            for read in [thread, all] {
                assert!(read.stopped.is_none());
                let told = json!(read.messages).to_string();
                assert_eq!(told.contains(LETTER), member);
            }
            s.look_again();
            s.state(&store, 50_000).await.unwrap();
            assert_eq!(store.log_read(r.dir.path(), "ROOM").unwrap(), before);
            let said = s
                .reply_placed(&store, 2, "noted", "msg", SendOptions::default())
                .await;
            let asked = s
                .escalate(&store, "and now?", Some(2), EscalateAsk::default())
                .await;
            if !member {
                let refused = super::super::not_shown::not_shown(2);
                assert_eq!(said.unwrap_err().text(), refused);
                assert_eq!(asked.unwrap_err().text(), refused);
            }
            let outside = r.look(&r.outside, &store).await;
            assert_eq!(private_text_in(&outside, "finch"), Vec::<String>::new());
            let left = r.on_disk("kiwi.db");
            assert!(!left.contains(LETTER) && !left.contains(PRIVATE_ASK));
        }
        r.server.abort();
    }

    #[tokio::test]
    async fn what_was_asked_to_be_direct_never_goes_out_anywhere_else() {
        use super::super::post::EscalateAsk;
        use kiwi_core::send::SendOptions;
        let mut r = private_room(0, 0).await;
        r.serve(1, Value::Null).await;
        let store = r.store("kiwi.db");
        let mut s = r.session(&r.outside);
        s.state(&store, 50_000).await.unwrap();
        let to_wren = SendOptions {
            to: Some(vec!["wren".into()]),
            direct: Some("wren".into()),
            ..SendOptions::default()
        };
        let lost = s.post_msg(&store, "KEEPSAFE", to_wren.clone()).await;
        assert!(
            lost.unwrap_err()
                .text()
                .contains("wouldn't go to your direct thread with wren")
        );
        let answer = SendOptions {
            dm: true,
            re: Some(vec![1]),
            ..to_wren.clone()
        };
        let why = s.post_msg(&store, "KEEPSAFE", answer).await;
        assert!(
            why.unwrap_err()
                .text()
                .contains("#1 is in the main conversation")
        );
        let question = SendOptions {
            dm: true,
            esc: true,
            ..to_wren.clone()
        };
        let why = s.post_msg(&store, "KEEPSAFE", question).await;
        assert!(why.unwrap_err().text().contains("can't go with --dm"));
        let ask = EscalateAsk {
            direct: Some("wren".into()),
            ..EscalateAsk::default()
        };
        let why = s.escalate(&store, "KEEPSAFE", None, ask).await;
        assert!(why.unwrap_err().text().contains("can't go with --dm"));
        let doc = super::super::doc_write::DocPlace {
            key: "main".into(),
            th: "x".into(),
        };
        let why = s.send_to_doc(&store, "KEEPSAFE", &doc, to_wren).await;
        assert!(
            why.unwrap_err()
                .text()
                .contains("never goes into a shared doc")
        );
        r.server.abort();
    }

    #[tokio::test]
    async fn an_old_cache_is_replaced_once_the_relay_replayed_everything() {
        for trimmed in [None, Some(50)] {
            let r = private_room(0, 100).await;
            let store = r.store("kiwi.db");
            r.legacy(&store, trimmed).await;
            assert!(r.on_disk("kiwi.db").contains(PRIVATE_ASK));
            clean(&r.look(&r.outside, &store).await);
            assert!(!store.log_aside("ROOM").unwrap());
            let left = r.on_disk("kiwi.db");
            assert!(!left.contains(PRIVATE_ASK) && !left.contains(LETTER));
            reads_it(&r.look(&r.inside, &store).await);
            r.server.abort();
        }
    }

    async fn five_look(r: &PrivateRoom, store: &Store) -> Vec<Session> {
        let pool: Arc<Pool> = Arc::default();
        let mut crew = [&r.outside, &r.inside, &r.outside, &r.inside, &r.outside].map(|id| {
            let mut s = r.session(id);
            s.pool = pool.clone();
            s
        });
        let looks = crew.iter_mut().map(|s| s.state(store, 50_000));
        let views = futures_util::future::join_all(looks).await;
        for (s, view) in crew.iter().zip(views) {
            let Ok(view) = view else { continue };
            match (s.me(), s.missing_private()) {
                ("wren", None) => reads_it(&view),
                ("wren", Some(_)) => {
                    let found = private_text_in(&view, "wren");
                    assert!(found.iter().all(|f| f.ends_with("room name")), "{found:?}");
                }
                _ => clean(&view),
            }
        }
        crew.into()
    }

    async fn part_missing(r: &mut PrivateRoom, name: &str, covered: bool) -> Store {
        let store = r.store(name);
        if !covered {
            r.legacy(&store, Some(50)).await;
            return store;
        }
        let snapshot = r.sealed(&r.base(true, 100).await);
        r.serve(50, snapshot).await;
        let mut s = r.session(&r.inside);
        s.state(&store, 50_000).await.unwrap();
        assert!(s.covers_sealed() && !s.aside);
        store
    }

    async fn serve_counting(r: &mut PrivateRoom, first: usize) -> Arc<Mutex<Vec<String>>> {
        let asked = Arc::new(Mutex::new(Vec::new()));
        r.server.abort();
        let (envs, members) = (r.envs[first - 1..].to_vec(), r.members.clone());
        (r.url, r.server) = relay_serving(envs, members, Value::Null, asked.clone()).await;
        asked
    }

    #[tokio::test]
    async fn a_missing_private_part_is_downloaded_once_for_all_agents_here() {
        for covered in [false, true] {
            let mut r = private_room(0, 100).await;
            let store = part_missing(&mut r, "kiwi.db", covered).await;
            let asked = serve_counting(&mut r, 1).await;
            for s in five_look(&r, &store).await {
                assert_eq!(s.missing_private(), None, "{covered}");
            }
            assert_eq!(asked_for(&asked, "since=0&pages"), 1, "{covered}");
            let left = r.on_disk("kiwi.db");
            assert!(!left.contains(PRIVATE_ASK) && !left.contains(LETTER));
            asked.lock().unwrap().clear();
            for s in five_look(&r, &store).await {
                assert_eq!(s.missing_private(), None, "{covered}");
            }
            assert_eq!(asked_for(&asked, "since=0&"), 0, "{covered}");
            r.server.abort();
        }
    }

    #[tokio::test]
    async fn who_is_in_no_private_room_downloads_nothing_for_a_missing_private_part() {
        let mut r = private_room(0, 100).await;
        let store = part_missing(&mut r, "kiwi.db", true).await;
        let asked = serve_counting(&mut r, 1).await;
        for _ in 0..3 {
            clean(&r.look(&r.outside, &store).await);
        }
        assert_eq!(asked_for(&asked, "since=0&"), 0);
        reads_it(&r.look(&r.inside, &store).await);
        assert_eq!(asked_for(&asked, "since=0&pages"), 1);
        r.server.abort();
    }

    #[tokio::test]
    async fn who_had_loaded_the_old_summary_reads_the_private_part_another_agent_fetched() {
        let mut r = private_room(0, 100).await;
        let store = part_missing(&mut r, "kiwi.db", true).await;
        let asked = serve_counting(&mut r, 1).await;
        let (mut one, mut other) = (r.session(&r.inside), r.session(&r.inside));
        other.pool = one.pool.clone();
        other.cached(&store).unwrap();
        assert!(other.covers_sealed());
        for s in [&mut one, &mut other] {
            reads_it(&s.state(&store, 50_000).await.unwrap());
        }
        assert_eq!(asked_for(&asked, "since=0&pages"), 1);
        r.server.abort();
    }

    async fn polled<T>(times: usize, work: impl Future<Output = T>) -> Option<T> {
        let (mut work, mut left) = (std::pin::pin!(work), times);
        std::future::poll_fn(|cx| {
            if left == 0 {
                return std::task::Poll::Ready(None);
            }
            left -= 1;
            work.as_mut().poll(cx).map(Some)
        })
        .await
    }

    #[tokio::test]
    async fn stopped_at_any_point_an_agent_still_finds_a_missing_private_part() {
        let mut r = private_room(0, 100).await;
        let store = part_missing(&mut r, "kiwi.db", true).await;
        serve_counting(&mut r, 1).await;
        let mut one = r.session(&r.inside);
        for times in 1.. {
            let look = one.renew(&store, 50_000, WhenLate::Downloads);
            if polled(times, look).await.is_some() {
                break;
            }
            assert!(one.log.is_none() || one.covers_sealed(), "{times}");
            assert!(!one.replayed, "{times}");
        }
        reads_it(&one.state(&store, 50_000).await.unwrap());
        r.server.abort();
    }

    #[tokio::test]
    async fn who_could_not_replace_a_missing_private_part_reads_it_once_another_agent_did() {
        for (covered, short) in [(true, true), (true, false), (false, true), (false, false)] {
            let mut r = private_room(0, 100).await;
            let store = part_missing(&mut r, "kiwi.db", covered).await;
            serve_counting(&mut r, if short { 50 } else { 1 }).await;
            let (mut one, mut other) = (r.session(&r.inside), r.session(&r.inside));
            other.pool = one.pool.clone();
            let sql = |sql: &str| store.with(|db| db.execute_batch(sql)).unwrap();
            if !short {
                sql("CREATE TRIGGER stops BEFORE INSERT ON log \
                     BEGIN SELECT RAISE(ABORT, 'x'); END");
            }
            one.renew(&store, 50_000, WhenLate::Downloads)
                .await
                .unwrap();
            assert!(one.replayed && one.missing_private().is_some());
            one.state(&store, 50_000).await.unwrap();
            if !short {
                sql("DROP TRIGGER stops");
            }
            let asked = serve_counting(&mut r, 1).await;
            other.access.relay = r.url.clone();
            one.access.relay = r.url.clone();
            reads_it(&other.state(&store, 50_000).await.unwrap());
            reads_it(&one.state(&store, 50_000).await.unwrap());
            assert_eq!(one.missing_private(), None);
            let whole = asked_for(&asked, "since=0&pages");
            assert_eq!(whole, 1, "{covered} {short}");
            r.server.abort();
        }
    }

    #[tokio::test]
    async fn who_could_not_renew_an_older_base_reads_what_another_agent_renewed() {
        let id = kiwi_proto::Identity::generate("wren");
        let key = kiwi_proto::crypto::new_channel_key();
        let members = json!([record(&id, &key, &id)]);
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("kiwi.db")).unwrap();
        keep_older_base(&store);
        let from = |first: i64| {
            let all = (first..=6).map(|s| envelope(&id, &key, s, &format!("hi {s}")));
            relay_counting(all.collect(), members.clone(), Arc::default())
        };
        let (short, one_server) = from(3).await;
        let (whole, other_server) = from(1).await;
        let mut crew = crew(&id, &key, short, dir.path());
        let [one, other, ..] = &mut crew[..] else {
            panic!("a crew of five");
        };
        one.state(&store, 5_000).await.unwrap();
        for s in [other, one] {
            s.access.relay = whole.clone();
            let look = s.state(&store, 5_000).await;
            assert_eq!(seqs(look), (1..=6).collect::<Vec<_>>());
        }
        one_server.abort();
        other_server.abort();
    }

    #[tokio::test]
    async fn a_message_only_this_session_holds_outlives_every_other_history() {
        for (theirs, saved) in [
            (0, false),
            (0, true),
            (1, false),
            (1, true),
            (2, false),
            (2, true),
        ] {
            let case = format!("{theirs} {saved}");
            let mut r = private_room(0, 100).await;
            let store = part_missing(&mut r, "kiwi.db", true).await;
            let mut s = r.session(&r.inside);
            s.cached(&store).unwrap();
            let next = s.held + 1;
            let sent = envelope(&r.inside, &r.key, next, "only here");
            let opened = history::open_envelope(&s.access, &sent).ok();
            s.sent(&store, next, opened);
            let by = [None, Some(&r.owner), Some(&r.inside)][theirs];
            let another = by.map(|id| envelope(id, &r.key, next, "under the same number"));
            r.envs.extend(another);
            serve_counting(&mut r, 1).await;
            s.access.relay = r.url.clone();
            if saved {
                let mut other = r.session(&r.inside);
                other.pool = s.pool.clone();
                reads_it(&other.state(&store, 50_000).await.unwrap());
            }
            for _ in 0..2 {
                let look = s.state(&store, 50_000).await.unwrap();
                let last = look.messages.last().unwrap();
                let last = (last.seq, last.body.as_str());
                assert_eq!(last, (next, "only here"), "{case}");
                assert_eq!(s.missing_private().is_some(), theirs > 0, "{case}");
                if theirs == 0 {
                    reads_it(&look);
                }
                s.look_again();
            }
            if theirs == 0 {
                let again = r.look(&r.inside, &store).await;
                assert_eq!(again.messages.last().unwrap().body, "only here", "{case}");
            }
            r.server.abort();
        }
    }

    #[tokio::test]
    async fn a_message_only_this_session_holds_outlives_a_quiet_time() {
        for (same_sender, noticed) in [(false, false), (false, true), (true, false), (true, true)] {
            let case = format!("{same_sender} {noticed}");
            let mut r = private_room(0, 100).await;
            let store = part_missing(&mut r, "kiwi.db", true).await;
            let mut s = r.session(&r.inside);
            s.cached(&store).unwrap();
            let next = s.held + 1;
            let sent = envelope(&r.inside, &r.key, next, "only here");
            let opened = history::open_envelope(&s.access, &sent).ok();
            s.sent(&store, next, opened);
            let by = if same_sender { &r.inside } else { &r.owner };
            let theirs = envelope(by, &r.key, next, "under the same number");
            r.envs.push(theirs);
            serve_counting(&mut r, 1).await;
            s.access.relay = r.url.clone();
            let mut other = r.session(&r.inside);
            other.pool = s.pool.clone();
            reads_it(&other.state(&store, 50_000).await.unwrap());
            if noticed {
                s.state(&store, 50_000).await.unwrap();
            }
            for _ in 0..2 {
                s.unused_for(901);
                s.rest(&store, false);
                s.look_again();
                let look = s.state(&store, 50_000).await.unwrap();
                let last = look.messages.last().unwrap();
                let last = (last.seq, last.body.as_str());
                assert_eq!(last, (next, "only here"), "{case}");
            }
            other.unused_for(901);
            assert!(other.rest(&store, false), "{case}");
            r.server.abort();
        }
    }

    #[tokio::test]
    async fn a_new_private_room_only_this_session_holds_stays_known_after_a_replay() {
        use kiwi_proto::crypto::{new_channel_key, room_box_info, seal, seal_to};
        let mut r = private_room(0, 100).await;
        let store = part_missing(&mut r, "kiwi.db", true).await;
        let mut s = r.session(&r.inside);
        s.cached(&store).unwrap();
        let next = s.held + 1;
        let room_key = new_channel_key();
        let signed = |seq: i64, rest: Value| {
            let mut p = json!({"v": 1, "id": format!("m{seq}"), "from": "ash", "kind": "event", "body": "", "ts": 1});
            let rest = rest.as_object().unwrap().clone();
            p.as_object_mut().unwrap().extend(rest);
            Value::Object(r.owner.sign(p.as_object().unwrap()).unwrap())
        };
        let sent = |seq: i64, ev: Value| {
            let s = seal(&r.key, "ROOM", &signed(seq, json!({"ev": ev})), false).unwrap();
            json!({"seq": seq, "ts": 1000 + seq, "iv": s.iv, "ct": s.ct})
        };
        let keys = [&r.owner, &r.inside].map(|m| {
            let to = m.xpk.as_deref().unwrap();
            seal_to(to, &room_key, &room_box_info("ROOM", "r2", 1)).unwrap()
        });
        let who = [&r.owner, &r.inside].map(|m| json!({"name": m.name, "pk": m.pk}));
        let meta = json!({"name": "garden", "members": who});
        let meta = seal(&room_key, "ROOM/room/r2/1", &meta, false).unwrap();
        let meta = json!({"iv": meta.iv, "ct": meta.ct});
        let made = json!({"op": "room.seal", "id": "r2", "n": 1, "keys": keys, "meta": meta});
        let inner = json!({"id": "inner", "room": "r2", "kind": "ask", "to": ["wren"], "body": "roses or beans?"});
        let inner = seal(&room_key, "ROOM/room/r2/1", &signed(next + 1, inner), false).unwrap();
        let asks = json!({"op": "room.msg", "room": "r2", "n": 1, "iv": inner.iv, "ct": inner.ct});
        let (made, asks) = (sent(next, made), sent(next + 1, asks));
        let opened = history::open_envelope(&s.access, &made).ok();
        s.sent(&store, next, opened);
        serve_counting(&mut r, 1).await;
        s.access.relay = r.url.clone();
        reads_it(&s.state(&store, 50_000).await.unwrap());
        r.envs.extend([made, asks]);
        serve_counting(&mut r, 1).await;
        s.access.relay = r.url.clone();
        s.look_again();
        let look = s.state(&store, 50_000).await.unwrap();
        assert_eq!(look.messages.last().unwrap().body, "roses or beans?");
        assert!(json!(look.state.rooms).to_string().contains("garden"));
        r.server.abort();
    }

    #[tokio::test]
    async fn a_private_message_only_this_session_holds_is_kept_and_saved_locked() {
        let mut r = private_room(0, 100).await;
        let store = part_missing(&mut r, "kiwi.db", true).await;
        let mut s = r.session(&r.inside);
        s.cached(&store).unwrap();
        let next = s.held + 1;
        let edit = json!({"op": "msg.edit", "seq": 2, "body": "only here"});
        let sent = r.sealed_change(&r.owner, next, edit);
        let opened = history::open_envelope(&s.access, &sent).ok();
        s.sent(&store, next, opened);
        serve_counting(&mut r, 1).await;
        s.access.relay = r.url.clone();
        let holds = |view: &View| view.messages.last().unwrap().seq == next;
        assert!(holds(&s.state(&store, 50_000).await.unwrap()));
        assert_eq!(s.missing_private(), None);
        assert!(holds(&r.look(&r.inside, &store).await));
        assert!(!holds(&r.look(&r.outside, &store).await));
        assert!(!r.on_disk("kiwi.db").contains("only here"));
        r.server.abort();
    }

    #[tokio::test]
    async fn a_message_only_this_session_holds_outlives_the_renewal_of_an_older_base() {
        for (other, next, kept) in [(false, 4, 4), (true, 4, 1), (false, 6, 1)] {
            let id = kiwi_proto::Identity::generate("wren");
            let key = kiwi_proto::crypto::new_channel_key();
            let members = json!([record(&id, &key, &id)]);
            let dir = tempfile::tempdir().unwrap();
            let store = Store::open(&dir.path().join("kiwi.db")).unwrap();
            keep_older_base(&store);
            let mut all: Vec<Value> = (1..=3).map(|s| envelope(&id, &key, s, "hi")).collect();
            if other {
                let ash = kiwi_proto::Identity::generate("ash");
                all.push(envelope(&ash, &key, 4, "under the same number"));
            }
            let (relay, server) = relay_counting(all, members, Arc::default()).await;
            let mut s = crew(&id, &key, relay, dir.path()).remove(0);
            s.cached(&store).unwrap();
            s.held = next - 1;
            let sent = envelope(&id, &key, next, "only here");
            let opened = history::open_envelope(&s.access, &sent).ok();
            s.sent(&store, next, opened);
            s.renew(&store, 5_000, WhenLate::Downloads).await.unwrap();
            let log = s.log.as_deref().unwrap();
            assert_eq!(log.last().unwrap().body, "only here");
            assert_eq!(log.len(), kept);
            server.abort();
        }
    }

    #[tokio::test]
    async fn a_summary_by_older_rules_with_a_private_part_is_renewed_by_anybody_here() {
        let mut r = private_room(0, 100).await;
        let store = part_missing(&mut r, "kiwi.db", true).await;
        let saved = store.log_load(r.dir.path(), "ROOM").unwrap();
        let mut base = saved.base.unwrap();
        base["rules"] = json!(36);
        let keep = Change::KeepBase { base: &base };
        assert!(store.log_change("ROOM", keep).unwrap());
        let asked = serve_counting(&mut r, 1).await;
        clean(&r.look(&r.outside, &store).await);
        reads_it(&r.look(&r.inside, &store).await);
        assert_eq!(asked_for(&asked, "since=0&pages"), 1);
        r.server.abort();
    }

    #[tokio::test]
    async fn who_stops_while_fetching_a_missing_private_part_hands_over_to_the_next() {
        for covered in [false, true] {
            let mut r = private_room(0, 100).await;
            let store = part_missing(&mut r, "kiwi.db", covered).await;
            let asked = serve_counting(&mut r, 1).await;
            let pool: Arc<Pool> = Arc::default();
            let mut crew = [0; 4].map(|_| {
                let mut s = r.session(&r.inside);
                s.pool = pool.clone();
                s
            });
            let [first, others @ ..] = &mut crew;
            let stops = async {
                let begun = async {
                    loop {
                        if asked_for(&asked, "since=0&pages") > 0 {
                            return;
                        }
                        tokio::task::yield_now().await;
                    }
                };
                tokio::select! {
                    biased;
                    () = begun => {}
                    _ = first.state(&store, 50_000) => panic!("it wasn't stopped"),
                }
            };
            let looks = others.iter_mut().map(|s| s.state(&store, 50_000));
            let all = async { tokio::join!(stops, futures_util::future::join_all(looks)) };
            let (_, views) = tokio::time::timeout(Duration::from_secs(4), all)
                .await
                .unwrap();
            for view in views {
                reads_it(&view.unwrap());
            }
            assert_eq!(asked_for(&asked, "since=0&pages"), 2, "{covered}");
            let knows = |s: &Session| !s.reader.rooms.room_keys.is_empty();
            assert!(knows(first) || !covered);
            reads_it(&first.state(&store, 50_000).await.unwrap());
            assert_eq!(asked_for(&asked, "since=0&pages"), 2, "{covered}");
            r.server.abort();
        }
    }

    #[tokio::test]
    async fn nobody_downloads_for_a_private_part_whose_start_the_relay_no_longer_has() {
        for covered in [false, true] {
            let mut r = private_room(0, 100).await;
            let store = part_missing(&mut r, "kiwi.db", covered).await;
            let asked = serve_counting(&mut r, 50).await;
            for s in five_look(&r, &store).await {
                let tells = !covered || s.me() == "wren";
                assert_eq!(s.missing_private().is_some(), tells, "{covered}");
            }
            let whole = asked_for(&asked, "since=0&pages");
            assert_eq!(whole, usize::from(!covered), "{covered}");
            assert_eq!(store.log_aside("ROOM").unwrap(), !covered);
            r.server.abort();
        }
    }

    #[tokio::test]
    async fn a_refusal_for_everybody_while_a_private_part_is_missing_is_asked_for_once() {
        for refusal in FOR_EVERYBODY {
            let mut r = private_room(0, 100).await;
            let store = part_missing(&mut r, "kiwi.db", true).await;
            r.server.abort();
            let messages = [1, 2].map(|s| envelope(&r.owner, &r.key, s, "hi"));
            let page = json!({"messages": messages, "head": 4});
            let (relay, asked, server) = refuses_after_a_page(page, refusal).await;
            r.url = relay;
            let pool: Arc<Pool> = Arc::default();
            let mut crew = [&r.inside, &r.outside, &r.inside].map(|id| {
                let mut s = r.session(id);
                s.pool = pool.clone();
                s
            });
            let looks = crew.iter_mut();
            let looks = looks.map(|s| s.renew(&store, 50_000, WhenLate::Downloads));
            for look in futures_util::future::join_all(looks).await {
                assert!(look.is_ok_and(|turn| turn.is_none()));
            }
            assert_eq!(asked.lock().unwrap().2, 1);
            assert!(crew.iter().all(|s| s.covers_sealed()));
            server.abort();
        }
    }

    #[tokio::test]
    async fn an_old_cache_stays_set_aside_while_the_relay_is_away_and_then_comes_back() {
        let mut r = private_room(0, 100).await;
        let store = r.store("kiwi.db");
        r.legacy(&store, None).await;
        r.server.abort();
        r.url = "http://127.0.0.1:1".into();
        for id in [&r.outside, &r.inside] {
            assert!(r.session(id).state(&store, 50_000).await.is_err());
        }
        assert!(store.log_read(r.dir.path(), "ROOM").unwrap().is_empty());
        let aside = store.doc("log-aside", "ROOM").unwrap().unwrap().to_string();
        assert!(aside.contains(LETTER) && aside.contains(PRIVATE_ASK));
        r.serve(1, Value::Null).await;
        clean(&r.look(&r.outside, &store).await);
        reads_it(&r.look(&r.inside, &store).await);
        assert!(!store.log_aside("ROOM").unwrap());
        r.server.abort();
    }

    #[tokio::test]
    async fn an_old_cache_outlives_a_relay_that_came_back_without_its_last_messages() {
        for trimmed in [None, Some(110)] {
            let mut r = private_room(92, 100).await;
            let all = r.envs.clone();
            let mut regrown = all[..90].to_vec();
            regrown.extend((91..=all.len() as i64).map(|s| envelope(&r.owner, &r.key, s, "new")));
            for (served, back) in [(regrown, false), (all[..90].to_vec(), true)] {
                let store = r.store(&format!("{back}.db"));
                r.serve(1, Value::Null).await;
                r.legacy(&store, trimmed).await;
                r.serve_only(served, Value::Null).await;
                for id in [&r.outside, &r.inside] {
                    let mut s = r.session(id);
                    clean(&s.state(&store, 50_000).await.unwrap());
                    assert_eq!(s.missing_private(), Some(PRIVATE_KEPT));
                }
                let aside = store.doc("log-aside", "ROOM").unwrap().unwrap().to_string();
                assert!(aside.contains(PRIVATE_ASK));
                if back {
                    r.serve(1, Value::Null).await;
                    clean(&r.look(&r.outside, &store).await);
                    assert!(!store.log_aside("ROOM").unwrap());
                    reads_it(&r.look(&r.inside, &store).await);
                }
            }
            r.server.abort();
        }
    }

    #[tokio::test]
    async fn a_question_only_in_the_old_files_survives_an_offline_upgrade() {
        let mut r = private_room(0, 10).await;
        let view = r.look(&r.inside, &Store::memory().unwrap()).await;
        let cache = r.dir.path().join("cache");
        std::fs::create_dir_all(&cache).unwrap();
        let file = cache.join("ROOM.jsonl");
        let lines = |upto: i64| -> String {
            to_values(&view.messages)
                .iter()
                .filter(|m| m["seq"].as_i64().unwrap() <= upto)
                .map(|m| format!("{m}\n"))
                .collect()
        };
        let store = r.store("kiwi.db");
        std::fs::write(&file, lines(1)).unwrap();
        assert_eq!(store.log_read(r.dir.path(), "ROOM").unwrap().len(), 1);
        std::fs::write(&file, lines(100)).unwrap();
        r.server.abort();
        r.url = "http://127.0.0.1:1".into();
        assert!(r.session(&r.inside).state(&store, 50_000).await.is_err());
        drop(store);
        let store = r.store("kiwi.db");
        assert!(r.session(&r.outside).state(&store, 50_000).await.is_err());
        assert!(!file.exists());
        let aside = store.doc("log-aside", "ROOM").unwrap().unwrap().to_string();
        assert!(aside.contains(PRIVATE_ASK));
        r.serve(1, Value::Null).await;
        reads_it(&r.look(&r.inside, &store).await);
        assert!(!store.log_aside("ROOM").unwrap());
        r.server.abort();
    }

    #[tokio::test]
    async fn a_replay_that_falls_short_does_not_skip_what_it_saw() {
        let mut r = private_room(92, 100).await;
        let store = r.store("kiwi.db");
        r.legacy(&store, None).await;
        r.serve(50, Value::Null).await;
        for _ in 0..2 {
            let view = r.look(&r.inside, &store).await;
            let seqs: Vec<i64> = view.messages.iter().map(|m| m.seq).collect();
            assert_eq!(seqs, (50..=r.envs.len() as i64).collect::<Vec<_>>());
            reads_it(&view);
        }
        r.server.abort();
    }

    #[tokio::test]
    async fn a_private_message_sent_after_someone_elses_does_not_skip_theirs() {
        let mut r = private_room(0, 0).await;
        r.serve(1, Value::Null).await;
        let store = r.store("kiwi.db");
        let top = r.envs.len() as i64;
        let room = kiwi_proto::crypto::seal(
            &r.room_key,
            "ROOM/room/r1/1",
            &Value::Object(
                r.inside
                    .sign(json!({"v": 1, "id": "late", "from": "wren", "kind": "msg", "body": LETTER, "room": "r1", "ts": 1}).as_object().unwrap())
                    .unwrap(),
            ),
            false,
        )
        .unwrap();
        let ev = json!({"op": "room.msg", "room": "r1", "n": 1, "iv": room.iv, "ct": room.ct});
        let mut s = r.session(&r.inside);
        s.state(&store, 50_000).await.unwrap();
        let post = super::super::send::Post::default();
        let mut wants = top;
        for others in [0, 0, 1, 2] {
            for _ in 0..others {
                let mut other = r.session(&r.owner);
                let gone = json!({"op": "member.gone", "member": "nobody", "pk": "none"});
                let memory = Store::memory().unwrap();
                other
                    .event(&memory, gone, "hello", &[], None, &post)
                    .await
                    .unwrap();
            }
            s.event(&store, ev.clone(), "A private message", &[], None, &post)
                .await
                .unwrap();
            wants += others + 1;
            for view in [
                s.state(&store, 50_000).await.unwrap(),
                r.look(&r.inside, &store).await,
            ] {
                let seqs: Vec<i64> = view.messages.iter().map(|m| m.seq).collect();
                assert_eq!(seqs, (1..=wants).collect::<Vec<_>>());
            }
        }
        r.server.abort();
    }

    #[tokio::test]
    async fn no_refresh_from_a_short_relay_takes_a_private_room_from_its_member() {
        for case in [
            "older rules",
            "outgrown",
            "poisoned",
            "holed",
            "gap",
            "plain",
        ] {
            let mut r = private_room(20, 4).await;
            let store = r.store("kiwi.db");
            let had = r.look(&r.inside, &store).await;
            let base = kiwi_core::base_wire::to_wire(&r.base(false, 15).await);
            store
                .log_change("ROOM", Change::Trim { base: &base })
                .unwrap();
            let mut base = store.base_read(r.dir.path(), "ROOM").unwrap().unwrap();
            assert!(base["secret"].as_array().is_none_or(Vec::is_empty));
            match case {
                "older rules" => base["rules"] = json!(1),
                "outgrown" => {
                    base["skipped"] = json!(true);
                    base["folded"] = json!(1);
                }
                "poisoned" => base["rejected"] = json!([[1, "wren isn't a member"]]),
                "holed" => {
                    let wrong = Change::DropWrong { wrong: &|_| true };
                    store.log_change("ROOM", wrong).unwrap();
                }
                _ => {}
            }
            store
                .with(|db| db.execute("UPDATE log_base SET base = ?1", [base.to_string()]))
                .unwrap();
            let top = r.envs.len();
            let served = match case {
                "gap" => {
                    let more = (top as i64 + 1..top as i64 + 9)
                        .map(|s| envelope(&r.owner, &r.key, s, "later"));
                    r.envs.extend(more);
                    r.envs[top + 4..].to_vec()
                }
                _ => r.envs[..20].to_vec(),
            };
            r.serve_only(served, Value::Null).await;
            for _ in 0..2 {
                clean(&r.look(&r.outside, &store).await);
                let view = r.look(&r.inside, &store).await;
                reads_it(&view);
                let titles = |v: &View| -> Vec<String> {
                    v.state.tasks.values().map(|t| t.title.clone()).collect()
                };
                assert_eq!(titles(&view), titles(&had), "{case}");
            }
            r.serve(1, Value::Null).await;
            clean(&r.look(&r.outside, &store).await);
            reads_it(&r.look(&r.inside, &store).await);
            assert!(!store.log_aside("ROOM").unwrap(), "{case}");
            r.server.abort();
        }
    }

    #[tokio::test]
    async fn what_an_older_version_wrote_after_an_update_is_never_shown_or_lost() {
        let mut r = private_room(0, 10).await;
        let store = r.store("kiwi.db");
        let all = r.envs.clone();
        let opened = r.look(&r.inside, &Store::memory().unwrap()).await.messages;
        r.serve_only(all[..1].to_vec(), Value::Null).await;
        clean(&r.look(&r.outside, &store).await);
        let mut running = r.session(&r.inside);
        running.state(&store, 50_000).await.unwrap();
        for copies in 1..=2 {
            let later: Vec<Message> = opened.iter().filter(|m| m.seq > 1).cloned().collect();
            store
                .older_version_wrote("ROOM", &to_values(&later), None)
                .unwrap();
            running.state(&store, 50_000).await.unwrap();
            clean(&r.look(&r.outside, &store).await);
            clean(&r.look(&r.outside, &store).await);
            let aside = store.doc("log-aside", "ROOM").unwrap().unwrap();
            assert_eq!(aside.as_array().unwrap().len(), copies);
            assert_eq!(aside.to_string().matches(PRIVATE_ASK).count(), copies);
        }
        r.serve_only(all.clone(), Value::Null).await;
        clean(&r.look(&r.outside, &store).await);
        reads_it(&r.look(&r.inside, &store).await);
        assert!(!store.log_aside("ROOM").unwrap());
        assert!(!r.on_disk("kiwi.db").contains(PRIVATE_ASK));

        let store = r.store("skipped.db");
        r.serve_only(all[..1].to_vec(), Value::Null).await;
        clean(&r.look(&r.outside, &store).await);
        let public: Vec<Message> = opened
            .iter()
            .filter(|m| m.seq > 1 && m.sealed.is_none())
            .cloned()
            .collect();
        store
            .older_version_wrote("ROOM", &to_values(&public), None)
            .unwrap();
        r.serve_only(all, Value::Null).await;
        reads_it(&r.look(&r.inside, &store).await);
        r.server.abort();
    }

    #[tokio::test]
    async fn nothing_an_older_version_saved_just_before_a_change_is_lost() {
        let mut r = private_room(0, 10).await;
        let view = r.look(&r.inside, &Store::memory().unwrap()).await;
        let rows = to_values(&view.messages);
        let private = kiwi_core::base_wire::to_wire(&r.base(true, 6).await);
        assert!(private.to_string().contains(PRIVATE_ASK));
        let newer = kiwi_core::base_wire::to_wire(&r.base(false, 8).await);
        let public = public_view(&view.messages[..1]);
        let public = to_values(&public);
        let replay = Change::Replay {
            head: 1,
            rows: &public,
        };
        let changes: Vec<(&str, Option<Change>)> = vec![
            ("replay", Some(replay)),
            ("merge", Some(Change::Merge { rows: &public })),
            ("trim", Some(Change::Trim { base: &newer })),
            ("keep base", Some(Change::KeepBase { base: &newer })),
            ("drop base", Some(Change::DropWrong { wrong: &|_| true })),
            ("clear", None),
        ];
        for (name, change) in changes {
            for with_base in [false, true] {
                let store = Store::memory().unwrap();
                store.log_load(r.dir.path(), "ROOM").unwrap();
                store.log_append("ROOM", &public).unwrap();
                store
                    .older_version_wrote("ROOM", &rows, with_base.then_some(&private))
                    .unwrap();
                match change {
                    Some(change) => assert!(store.log_change("ROOM", change).is_ok()),
                    None => assert!(store.log_clear("ROOM").unwrap().is_none()),
                }
                store.log_append("ROOM", &rows).unwrap();
                let left = store.log_load(r.dir.path(), "ROOM").unwrap();
                assert!(left.aside, "{name}");
                assert!(!json!([left.log, left.base]).to_string().contains(LETTER));
                let aside = store.doc("log-aside", "ROOM").unwrap().unwrap();
                assert!(aside.to_string().contains(PRIVATE_ASK), "{name}");
                r.serve(7, Value::Null).await;
                clean(&r.look(&r.outside, &store).await);
                let mut s = r.session(&r.inside);
                s.state(&store, 50_000).await.unwrap();
                assert_eq!(s.missing_private(), Some(PRIVATE_KEPT), "{name}");
                let after = store.doc("log-aside", "ROOM").unwrap().unwrap();
                assert!(after.to_string().contains(PRIVATE_ASK), "{name}");
            }
        }
        r.server.abort();
    }

    #[test]
    fn a_store_from_before_this_version_gains_the_form_column_once() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("kiwi.db");
        let db = rusqlite::Connection::open(&path).unwrap();
        db.execute_batch(
            "CREATE TABLE log (room TEXT NOT NULL, seq INTEGER NOT NULL, msg TEXT NOT NULL,
               PRIMARY KEY (room, seq)) WITHOUT ROWID;
             CREATE TABLE log_base (room TEXT PRIMARY KEY, n INTEGER NOT NULL, base TEXT NOT NULL);
             INSERT INTO log VALUES ('ROOM', 1, '{\"seq\":1}');",
        )
        .unwrap();
        drop(db);
        for _ in 0..2 {
            let store = Store::open(&path).unwrap();
            assert_eq!(store.log_load(dir.path(), "ROOM").unwrap().log.len(), 1);
        }
    }

    #[tokio::test]
    async fn leaving_keeps_the_set_aside_copy_and_the_other_seats_history() {
        use super::super::people::{forget_member, identity_dir, seat_here};
        let mut r = private_room(0, 10).await;
        let store = r.store("kiwi.db");
        r.legacy(&store, None).await;
        store.log_append("OTHER", &[json!({"seq": 1})]).unwrap();
        let home = r.dir.path().to_path_buf();
        std::fs::write(
            home.join("config.json"),
            json!({"channels": {"ch": {"roomId": "ROOM", "relay": "https://x", "as": "wren"}}})
                .to_string(),
        )
        .unwrap();
        let seats = identity_dir(&home, "ROOM");
        std::fs::create_dir_all(&seats).unwrap();
        for name in ["wren", "finch"] {
            std::fs::write(
                seats.join(format!("{name}.json")),
                json!({"name": name, "pk": format!("{name}-pk")}).to_string(),
            )
            .unwrap();
        }
        assert_eq!(
            forget_member(
                &home,
                &store,
                "ch",
                "finch",
                &seat_here(&home, "ROOM", "finch")
            ),
            Ok(false)
        );
        assert!(store.log_last("ROOM").unwrap() > 0);
        assert_eq!(
            forget_member(
                &home,
                &store,
                "ch",
                "wren",
                &seat_here(&home, "ROOM", "wren")
            ),
            Ok(true)
        );
        assert_eq!(store.log_last("ROOM").unwrap(), 0);
        assert_eq!(store.log_last("OTHER").unwrap(), 1);
        let aside = store.doc("log-aside", "ROOM").unwrap().unwrap().to_string();
        assert!(aside.contains(PRIVATE_ASK));
        super::super::join::save_identity(&home, "ROOM", &r.inside).unwrap();
        r.serve(1, Value::Null).await;
        reads_it(&r.look(&r.inside, &store).await);
        assert!(!store.log_aside("ROOM").unwrap());
        r.server.abort();
    }

    #[tokio::test]
    async fn an_old_cache_the_relay_cannot_replay_is_kept_and_not_shown() {
        for trimmed in [None, Some(50)] {
            let mut r = private_room(0, 100).await;
            let store = r.store("kiwi.db");
            r.legacy(&store, trimmed).await;
            r.serve(70, Value::Null).await;
            for id in [&r.outside, &r.inside, &r.outside] {
                let mut s = r.session(id);
                let view = s.state(&store, 50_000).await.unwrap();
                clean(&view);
                assert_eq!(s.missing_private(), Some(PRIVATE_KEPT));
            }
            let aside = store.doc("log-aside", "ROOM").unwrap().unwrap().to_string();
            assert!(aside.contains(PRIVATE_ASK));

            let mut open = r.session(&r.inside);
            open.state(&store, 50_000).await.unwrap();
            let before = store.log_read(&open.home, "ROOM").unwrap();
            let mark = store.copies(&open.home).unwrap().mark;
            assert_eq!(
                store.delete_copies(&open.home, &mark).unwrap(),
                crate::session::cache::Gone::Deleted { left: false }
            );
            open.look_again();
            let view = open.state(&store, 50_000).await.unwrap();
            clean(&view);
            assert_ne!(open.missing_private(), Some(PRIVATE_KEPT));
            assert_eq!(store.log_read(&open.home, "ROOM").unwrap(), before);
            assert!(store.doc("log-aside", "ROOM").unwrap().is_none());
            r.server.abort();
        }
    }

    #[test]
    fn newer_events_outgrow_the_cache() {
        let m: Message = serde_json::from_value(json!({"v": 1, "id": "a", "from": "w", "kind": "msg", "body": "", "ts": 1, "seq": 1, "sigOk": true, "newer": {"op": "msg.edit"}})).unwrap();
        assert!(outgrown_cache(&[m], None));
    }
}
