//! Following a hosted seat's shared docs: port of src/daemon/doc-follow.ts and the wake
//! rules of packages/core/src/doc/agent.ts. Each seat follows `#general`'s doc and the docs
//! of the open tasks it owns, works, posted on or reviews (at most 32), over its own relay
//! socket (`doc.sub`). When someone else's line in one of them settles and is meant for
//! the agent (it owns the task's doc, or the line `@`-mentions it), a doc wake is queued
//! for the hooks ([`DocWakes`]) and the agent is woken.
//!
//! The follower only reads: it never writes to a doc, so it keeps no unsent updates and
//! starts each doc from the relay's backlog. Which blocks it already looked at is kept in
//! `.seen.json`, the TypeScript daemon's file, so a restart doesn't wake for old lines.

use crate::SeatSession;
use crate::agent::{AgentHandle, Ctl};
use crate::doc_wakes::{DocWakes, Seen, SeenDoc};
use crate::relay::{RelayHub, SeatKey};
use crate::store::Store;
use kiwi_core::hook_text::docs::DocWakeItem;
use kiwi_core::state::ChannelState;
use kiwi_core::wire::TaskState;
use kiwi_proto::doc::yrs::Doc;
use kiwi_proto::doc::{Block, BlockKind, apply_update, blocks_of, open_update};
use kiwi_proto::wire::MAX_DOC_THREADS;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::PathBuf;
use std::time::Duration;
use tokio::sync::broadcast::error::RecvError;
use tokio::time::Instant;

/// After the channel changes, look at which docs to follow this much later (REFRESH_MS).
const REFRESH: Duration = Duration::from_secs(2);
/// Look again this often anyway: settings change, a refused subscription is tried again.
const SWEEP: Duration = Duration::from_secs(30);
/// Blocks remembered by id per doc before older ones fold into its cut (KEEP_SEEN).
const KEEP_SEEN: usize = 2_000;

/// A doc the seat follows: its key in the channel's docs (`main`, `task:<n>`), its doc
/// thread id, and whether the seat owns it (every line in it is for the agent).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Follow {
    pub key: String,
    pub th: String,
    pub owns: bool,
}

/// `docFollows`: `main`, then the open tasks' docs this agent owns, works on, posted on or
/// reviews; owned ones first, at most [`MAX_DOC_THREADS`].
pub fn doc_follows(state: &ChannelState, agent: &str) -> Vec<Follow> {
    let mut out = vec![];
    for (key, th) in state.docs.0.iter() {
        if key == "main" {
            out.push(Follow {
                key: key.clone(),
                th: th.clone(),
                owns: false,
            });
            continue;
        }
        let Some(n) = key
            .strip_prefix("task:")
            .filter(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
            .and_then(|n| n.parse::<i64>().ok())
        else {
            continue;
        };
        let Some(task) = state.tasks.0.get(&n) else {
            continue;
        };
        if task.state == TaskState::Done {
            continue;
        }
        let owns = task.owner.as_deref() == Some(agent);
        if owns
            || task.worked_by.iter().any(|w| w == agent)
            || task
                .posters
                .as_ref()
                .is_some_and(|p| p.iter().any(|w| w == agent))
            || task.review.as_deref() == Some(agent)
        {
            out.push(Follow {
                key: key.clone(),
                th: th.clone(),
                owns,
            });
        }
    }
    let rank = |f: &Follow| {
        if f.owns {
            0
        } else if f.key == "main" {
            1
        } else {
            2
        }
    };
    out.sort_by_key(rank);
    out.truncate(MAX_DOC_THREADS);
    out
}

fn js_blank(s: &str) -> bool {
    s.trim().is_empty()
}

/// `laterLines` (packages/core/src/doc/ends.ts): a line is finished once its author (as
/// the same writer, `by`) has a later line.
#[derive(Default)]
struct LaterLines {
    seen: HashMap<String, HashSet<String>>,
}

impl LaterLines {
    fn add(&mut self, b: &Block) {
        if !(b.sent || b.posted || !js_blank(&b.text)) {
            return;
        }
        self.seen
            .entry(b.author.clone())
            .or_default()
            .insert(b.by.clone().unwrap_or_default());
    }

    fn finish(&self, b: &Block) -> bool {
        let Some(by) = self.seen.get(&b.author) else {
            return false;
        };
        match b.by.as_deref() {
            None | Some("") => true,
            Some(w) => by.contains("") || by.contains(w),
        }
    }
}

/// `settledBlocks`: the blocks that are done being written, in order.
pub fn settled_blocks(blocks: &[Block]) -> Vec<&Block> {
    let mut later = LaterLines::default();
    let mut out = vec![];
    for b in blocks.iter().rev() {
        if b.sent || b.posted || (!b.back && later.finish(b)) {
            out.push(b);
        }
        later.add(b);
    }
    out.reverse();
    out
}

/// `wakesMe`: someone else's text, comment or agent line, for this agent (it owns the
/// doc, or the line `@`-mentions it).
pub fn wakes_me(b: &Block, me: &str, owns: bool) -> bool {
    if b.author == me
        || !matches!(
            b.kind,
            BlockKind::Text | BlockKind::Comment | BlockKind::Agent
        )
        || js_blank(&b.text)
    {
        return false;
    }
    owns || kiwi_core::changes::mentions_of(&b.text).contains(&me.to_lowercase())
}

/// `remember`: note a block as looked at; past [`KEEP_SEEN`], the oldest fold into `cut`.
fn remember(d: &mut SeenDoc, b: &Block) {
    d.at.insert(b.id.clone(), b.at);
    if d.at.len() <= KEEP_SEEN {
        return;
    }
    let mut all: Vec<(String, f64)> = d.at.iter().map(|(k, v)| (k.clone(), *v)).collect();
    all.sort_by(|x, y| x.1.total_cmp(&y.1));
    let drop = all.len() - KEEP_SEEN;
    for (id, at) in all.into_iter().take(drop) {
        d.cut = d.cut.max(at);
        d.at.remove(&id);
    }
}

/// `wakeItem`: the queued wake for `block`, with the settled line before it as context.
fn wake_item(
    key: &str,
    th: &str,
    blocks: &[Block],
    ready: &HashSet<&str>,
    b: &Block,
) -> DocWakeItem {
    let at = blocks.iter().position(|x| x.id == b.id).unwrap_or(0);
    let prev = blocks[..at]
        .iter()
        .rev()
        .find(|p| ready.contains(p.id.as_str()) && !js_blank(&p.text));
    DocWakeItem {
        key: key.to_string(),
        th: th.to_string(),
        block: b.id.clone(),
        author: b.author.clone(),
        text: b.text.clone(),
        context: prev.map_or(String::new(), |p| format!("{}: {}", p.author, p.text)),
        selection: None,
        at: b.at as i64,
        clock: None,
    }
}

/// One followed doc: the Yjs doc as the relay's updates build it, and how far it got.
struct Open {
    key: String,
    owns: bool,
    doc: Doc,
    head: u64,
    seen: BTreeSet<u64>,
    ready: bool,
    asked: Instant,
    done: HashSet<String>,
}

impl Open {
    /// `saw`: count `dseq` as received; `head` moves over every update without a gap.
    fn saw(&mut self, dseq: u64, head: u64) {
        if dseq > self.head {
            self.seen.insert(dseq);
        }
        self.head = self.head.max(head);
        let h = self.head;
        self.seen.retain(|d| *d > h);
        while self.seen.remove(&(self.head + 1)) {
            self.head += 1;
        }
    }
}

/// A seat's doc follower.
pub struct Follower {
    home: PathBuf,
    alias: String,
    agent: String,
    seat: SeatKey,
    hub: RelayHub,
    session: SeatSession,
    store: Store,
    wakes: DocWakes,
    seen: Seen,
    legacy: BTreeMap<String, f64>,
    floor: f64,
    open: BTreeMap<String, Open>,
    wanted: Box<dyn Fn() -> bool + Send>,
}

fn now_f() -> f64 {
    crate::store::now_ms() as f64
}

impl Follower {
    pub fn new(
        home: PathBuf,
        alias: &str,
        agent: &str,
        seat: SeatKey,
        hub: RelayHub,
        session: SeatSession,
        store: Store,
    ) -> Follower {
        let wakes = DocWakes::new(&home, alias, agent);
        let seen = wakes.seen();
        let legacy = wakes.legacy_since();
        let floor = seen.alive.unwrap_or_else(now_f);
        Follower {
            home,
            alias: alias.into(),
            agent: agent.into(),
            seat,
            hub,
            session,
            store,
            wakes,
            seen,
            legacy,
            floor,
            open: BTreeMap::new(),
            wanted: Box::new(|| true),
        }
    }

    /// Follow docs only while `wanted` says something can wake the seat.
    pub fn when(mut self, wanted: impl Fn() -> bool + Send + 'static) -> Follower {
        self.wanted = Box::new(wanted);
        self
    }

    fn save(&mut self) {
        self.seen.alive = Some(now_f());
        let _ = self.wakes.set_seen(&self.seen);
    }

    fn send(&self, frame: Value) {
        self.hub.send(&self.seat, frame.to_string());
    }

    fn subscribe(&mut self, th: &str) {
        let Some(o) = self.open.get_mut(th) else {
            return;
        };
        o.ready = false;
        o.seen.clear();
        o.asked = Instant::now();
        let since = o.head;
        self.send(json!({ "t": "doc.sub", "th": th, "since": since }));
    }

    fn close(&mut self, th: &str) {
        if self.open.remove(th).is_some() {
            self.send(json!({ "t": "doc.unsub", "th": th }));
        }
    }

    pub fn close_all(&mut self) {
        for th in self.open.keys().cloned().collect::<Vec<_>>() {
            self.close(&th);
        }
    }

    /// The socket opened again: every doc picks up from where it got to.
    pub fn reconnected(&mut self) {
        for th in self.open.keys().cloned().collect::<Vec<_>>() {
            self.subscribe(&th);
        }
    }

    /// `refresh`: follow the docs the channel says this seat should, and stop following
    /// the rest. Returns false when the settings or the seat's session can't be read.
    pub async fn refresh(&mut self) -> bool {
        if !(self.wanted)() {
            self.close_all();
            return true;
        }
        let on = crate::settings::read(&self.home)
            .map(|now| crate::hooks::reach::wake_on(&now.cfg, &self.alias, &self.agent));
        let Some(on) = on else {
            return false;
        };
        if !on {
            self.close_all();
            return true;
        }
        let state = {
            let mut s = self.session.lock().await;
            match s.state_to_read(&self.store, crate::store::now_ms()).await {
                Ok(v) => v.state,
                Err(_) => return false,
            }
        };
        let want: BTreeMap<String, Follow> = doc_follows(&state, &self.agent)
            .into_iter()
            .map(|f| (f.key.clone(), f))
            .collect();
        let live: HashSet<&String> = state.docs.0.values().collect();
        self.seen.docs.retain(|th, _| live.contains(th));
        self.save();
        let stale: Vec<String> = self
            .open
            .iter()
            .filter(|(th, o)| want.get(&o.key).is_none_or(|f| &f.th != *th))
            .map(|(th, _)| th.clone())
            .collect();
        for th in stale {
            self.close(&th);
        }
        let mut added = false;
        for f in want.values() {
            if self.open.contains_key(&f.th) {
                continue;
            }
            if !self.seen.docs.contains_key(&f.th) {
                let cut = self.legacy.get(&f.th).copied().unwrap_or(self.floor);
                self.seen.docs.insert(
                    f.th.clone(),
                    SeenDoc {
                        cut: cut.min(self.floor),
                        at: BTreeMap::new(),
                    },
                );
                added = true;
            }
            self.open.insert(
                f.th.clone(),
                Open {
                    key: f.key.clone(),
                    owns: f.key != "main",
                    doc: Doc::new(),
                    head: 0,
                    seen: BTreeSet::new(),
                    ready: false,
                    asked: Instant::now(),
                    done: HashSet::new(),
                },
            );
            self.subscribe(&f.th);
        }
        if added {
            self.save();
        }
        // A subscription the relay refused (too many at once) is asked for again.
        let retry: Vec<String> = self
            .open
            .iter()
            .filter(|(_, o)| !o.ready && o.asked.elapsed() >= SWEEP)
            .map(|(th, _)| th.clone())
            .collect();
        for th in retry {
            self.subscribe(&th);
        }
        true
    }

    /// A doc frame from the seat's socket. Returns how many wakes it queued.
    pub async fn take(&mut self, f: &Value) -> usize {
        let Some(th) = f.get("th").and_then(Value::as_str) else {
            return 0;
        };
        if !self.open.contains_key(th) {
            return 0;
        }
        match f.get("t").and_then(Value::as_str) {
            Some("doc.ready") => {
                let o = self.open.get_mut(th).expect("open");
                o.ready = true;
                self.look(th)
            }
            Some("doc") => {
                let snap = f.get("snap").and_then(Value::as_bool) == Some(true);
                let Some(dseq) = f.get("dseq").and_then(Value::as_u64) else {
                    return 0;
                };
                {
                    let o = &self.open[th];
                    if !snap && (dseq <= o.head || o.seen.contains(&dseq)) {
                        return 0;
                    }
                }
                let (key, room) = {
                    let s = self.session.lock().await;
                    let e = f.get("e").and_then(Value::as_i64).unwrap_or(s.access.epoch);
                    (s.access.key(e).map(str::to_string), s.access.room.clone())
                };
                let Some(key) = key else {
                    // No key for that epoch on this computer yet: ask for the doc again on
                    // the next sweep, from before this update.
                    self.open.get_mut(th).expect("open").ready = false;
                    return 0;
                };
                let (iv, ct) = (
                    f.get("iv").and_then(Value::as_str).unwrap_or_default(),
                    f.get("ct").and_then(Value::as_str).unwrap_or_default(),
                );
                let opened = open_update(&key, &room, th, iv, ct);
                let o = self.open.get_mut(th).expect("open");
                if snap {
                    o.saw(0, dseq);
                } else {
                    o.saw(dseq, 0);
                }
                if let Some(u) = opened {
                    apply_update(&o.doc, &u.update);
                }
                if o.ready { self.look(th) } else { 0 }
            }
            Some("err") => {
                // A refused subscription: the sweep asks again.
                self.open.get_mut(th).expect("open").ready = false;
                0
            }
            _ => 0,
        }
    }

    /// `watchWakes`'s look: queue a wake for each newly settled line meant for this agent.
    fn look(&mut self, th: &str) -> usize {
        let Some(o) = self.open.get_mut(th) else {
            return 0;
        };
        let blocks = blocks_of(&o.doc);
        let settled = settled_blocks(&blocks);
        let d = self.seen.docs.entry(th.to_string()).or_insert(SeenDoc {
            cut: self.floor,
            at: BTreeMap::new(),
        });
        let fresh: Vec<&Block> = settled
            .iter()
            .copied()
            .filter(|b| !o.done.contains(&b.id) && !(b.at <= d.cut || d.at.contains_key(&b.id)))
            .collect();
        if fresh.is_empty() {
            return 0;
        }
        let ready: HashSet<&str> = settled.iter().map(|b| b.id.as_str()).collect();
        let mut queued = 0;
        for b in &fresh {
            o.done.insert(b.id.clone());
            if !b.posted && wakes_me(b, &self.agent, o.owns) {
                let w = wake_item(&o.key, th, &blocks, &ready, b);
                if self.wakes.add(&w).unwrap_or(false) {
                    queued += 1;
                }
            }
        }
        for b in &fresh {
            remember(d, b);
        }
        self.save();
        queued
    }
}

/// Follow a hosted seat's docs until its agent stops. Wakes go to the agent's task.
pub async fn run(mut f: Follower, h: AgentHandle) {
    let mut docs = h.docs.subscribe();
    let mut feed = h.feed.subscribe();
    let mut done = h.done.clone();
    let mut refresh_at = Some(Instant::now());
    let mut sweep = tokio::time::interval(SWEEP);
    sweep.tick().await;
    loop {
        let refresh = async {
            match refresh_at {
                Some(t) => tokio::time::sleep_until(t).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            _ = done.changed() => break,
            got = docs.recv() => match got {
                Ok(frame) if frame.get("t").and_then(Value::as_str) == Some("open") => f.reconnected(),
                Ok(frame) if frame.get("t").and_then(Value::as_str) == Some("wanted") => {
                    refresh_at = Some(Instant::now());
                }
                Ok(frame) => {
                    if f.take(&frame).await > 0 {
                        h.tell(Ctl::DocWake);
                    }
                }
                Err(RecvError::Lagged(_)) => f.reconnected(),
                Err(RecvError::Closed) => break,
            },
            got = feed.recv() => match got {
                Ok(_) | Err(RecvError::Lagged(_)) => {
                    refresh_at.get_or_insert(Instant::now() + REFRESH);
                }
                Err(RecvError::Closed) => break,
            },
            _ = refresh => {
                refresh_at = None;
                f.refresh().await;
            }
            _ = sweep.tick() => {
                f.refresh().await;
            }
        }
    }
    f.close_all();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn block(id: &str, author: &str, text: &str, sent: bool) -> Block {
        Block {
            id: id.into(),
            kind: BlockKind::Text,
            author: author.into(),
            at: 10.0,
            by: None,
            sent,
            posted: false,
            back: false,
            re: None,
            quote: None,
            text: text.into(),
        }
    }

    #[test]
    fn settles_on_a_later_line_or_sent() {
        let blocks = vec![
            block("a", "ana", "first", false),
            block("b", "bo", "@wren hi", false),
            block("c", "ana", "second", false),
            block("d", "bo", "typing", false),
            block("e", "cy", "done", true),
        ];
        let ids: Vec<&str> = settled_blocks(&blocks)
            .iter()
            .map(|b| b.id.as_str())
            .collect();
        assert_eq!(ids, ["a", "b", "e"]);
    }

    #[test]
    fn wakes_for_mentions_or_owned_docs() {
        let b = block("b", "bo", "@Wren look at this", true);
        assert!(wakes_me(&b, "wren", false));
        assert!(!wakes_me(&b, "bo", true));
        let plain = block("p", "bo", "no mention", true);
        assert!(!wakes_me(&plain, "wren", false));
        assert!(wakes_me(&plain, "wren", true));
        assert!(!wakes_me(&block("x", "bo", "  ", true), "wren", true));
    }

    #[test]
    fn remember_folds_the_oldest_into_the_cut() {
        let mut d = SeenDoc::default();
        for i in 0..(KEEP_SEEN + 3) {
            let mut b = block(&format!("b{i}"), "a", "t", true);
            b.at = i as f64;
            remember(&mut d, &b);
        }
        assert_eq!(d.at.len(), KEEP_SEEN);
        assert_eq!(d.cut, 2.0);
    }

    #[test]
    fn context_is_the_settled_line_before() {
        let blocks = vec![
            block("a", "ana", "the plan", true),
            block("b", "bo", "@wren ok?", true),
        ];
        let settled = settled_blocks(&blocks);
        let ready: HashSet<&str> = settled.iter().map(|b| b.id.as_str()).collect();
        let w = wake_item("main", "th", &blocks, &ready, &blocks[1]);
        assert_eq!(w.context, "ana: the plan");
        assert_eq!(w.block, "b");
    }

    #[test]
    fn head_moves_over_contiguous_updates() {
        let mut o = Open {
            key: "main".into(),
            owns: false,
            doc: Doc::new(),
            head: 0,
            seen: BTreeSet::new(),
            ready: false,
            asked: Instant::now(),
            done: HashSet::new(),
        };
        o.saw(2, 0);
        assert_eq!(o.head, 0);
        o.saw(1, 0);
        assert_eq!(o.head, 2);
        o.saw(0, 5);
        assert_eq!(o.head, 5);
        assert!(o.seen.is_empty());
    }
}
