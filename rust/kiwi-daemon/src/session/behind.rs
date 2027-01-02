use super::dm_room::kept_from_agent;
use super::history::{self, Access, Opened};
use super::relay_api::Refusal;
use super::state::Session;
use crate::store::Store;
use kiwi_core::ChannelState;
use kiwi_core::agent_state::{Delivery, Standing, narrows, standing, wants_with};
use kiwi_core::wire::{Message, ignored};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Weak};
use std::time::Duration;
use tokio::sync::{Mutex, Semaphore};
use tokio::task::JoinHandle;
use tokio::time::Instant;

const CHUNK: i64 = if cfg!(test) { 250 } else { 500 };
const FOUND_KEPT: usize = 200;
const SMALLEST_CHUNK: i64 = 25;
const SCAN_KEPT_FOR: Duration = Duration::from_secs(600);
pub(crate) const ANSWER_WAIT: Duration = Duration::from_secs(30);
const FIRST_PAUSE: Duration = Duration::from_millis(if cfg!(test) { 50 } else { 5_000 });
const LONGEST_PAUSE: Duration = Duration::from_secs(300);
static FETCHES: Semaphore = Semaphore::const_new(4);

pub type Range = (i64, i64);

#[derive(Default)]
pub(super) struct Behind {
    whole_from: Option<i64>,
    scans: Vec<(Delivery, Scan)>,
    started: u64,
    way: Option<Way>,
}

pub(crate) struct Way {
    pub seat: Weak<Mutex<Session>>,
    pub shared: Weak<crate::Shared>,
    pub patience: Duration,
}

struct Scan {
    standing: Standing,
    from: i64,
    to: i64,
    held: Option<i64>,
    direct: Option<i64>,
    found: Vec<Message>,
    waits: BTreeMap<i64, i64>,
    gone: Option<Range>,
    running: Option<(u64, JoinHandle<()>)>,
    looked: Instant,
    chunk: i64,
}

impl Drop for Scan {
    fn drop(&mut self) {
        if let Some((_, task)) = self.running.take() {
            task.abort();
        }
    }
}

#[derive(Default)]
pub(super) struct Older {
    pub messages: Vec<Message>,
    pub held: Option<i64>,
    pub direct: Option<i64>,
    pub gone: Option<Range>,
    pub open: bool,
}

#[derive(Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Handed {
    pub member: String,
    pub seen: Vec<i64>,
    pub gone: Option<Range>,
}

struct Piece {
    opened: Vec<Opened>,
    waits: Vec<(i64, i64)>,
    gone: Option<Range>,
    to: i64,
}

struct Read {
    messages: Vec<Message>,
    waits: Vec<(i64, i64)>,
    gone: Option<Range>,
    to: i64,
    most: usize,
}

enum Next {
    Fetch { to: i64, end: i64 },
    Ready,
    Over,
}

pub fn gone_note((first, last): Range) -> String {
    let which = match first == last {
        true => format!("Message #{first} was"),
        false => format!("Messages #{first} to #{last} were"),
    };
    format!("{which} dropped by the relay before you read them, so they can't be shown.")
}

pub const STILL_FETCHING: &str = "Older messages are still being fetched from the relay, so there may be more unread: look again in a moment.";

impl Scan {
    fn new(state: &ChannelState, me: &str, since: i64) -> Scan {
        Scan {
            standing: standing(state, me, since),
            from: since,
            to: since,
            held: None,
            direct: None,
            found: vec![],
            waits: BTreeMap::new(),
            gone: None,
            running: None,
            looked: Instant::now(),
            chunk: CHUNK,
        }
    }

    fn runs(&self) -> bool {
        self.running.as_ref().is_some_and(|(_, t)| !t.is_finished())
    }

    fn still_holds(&self, state: &ChannelState, me: &str, since: i64) -> bool {
        (self.from..=self.to).contains(&since)
            && self.held.is_none_or(|h| h > since)
            && self.standing == standing(state, me, self.to)
    }
}

impl Behind {
    fn whole_from(&self, base_n: i64) -> i64 {
        self.whole_from.unwrap_or(base_n).min(base_n)
    }

    pub(super) fn trimmed(&mut self, base_n: i64, read_to: i64, dropped: Option<i64>) {
        self.whole_from = Some(
            self.whole_from(base_n)
                .max(read_to)
                .max(dropped.unwrap_or(0)),
        );
    }

    pub(super) fn waits_for_a_key(&self) -> bool {
        self.scans.iter().any(|(_, scan)| !scan.waits.is_empty())
    }

    pub(super) fn owes(&self) -> bool {
        self.scans.iter().any(|(_, scan)| {
            scan.runs() || !scan.found.is_empty() || !scan.waits.is_empty() || scan.gone.is_some()
        })
    }

    pub(super) fn rebuilt(&mut self) {
        self.whole_from = None;
        self.scans.clear();
    }

    #[cfg(test)]
    pub(super) fn scans(&self) -> usize {
        self.scans.len()
    }

    fn scan(&mut self, d: &Delivery) -> Option<&mut Scan> {
        self.scans
            .iter_mut()
            .find(|(of, _)| of == d)
            .map(|(_, scan)| scan)
    }

    fn put(&mut self, d: &Delivery, scan: Scan) {
        self.scans
            .retain(|(of, scan)| of != d && (scan.runs() || scan.looked.elapsed() < SCAN_KEPT_FOR));
        self.scans.push((d.clone(), scan));
    }
}

#[derive(Clone, Copy)]
struct Ask {
    to: i64,
    end: i64,
    chunk: i64,
}

async fn piece(a: &mut Access, ask: Ask) -> Result<Option<Piece>, Refusal> {
    let Ask { to, end, chunk } = ask;
    let upto = end.min(to + chunk);
    let page = history::range(a, to, upto, crate::store::now_ms()).await?;
    if page.through > to {
        let to = page.through;
        let opened = page.opened.into_iter().filter(|o| o.seq <= to).collect();
        return Ok(Some(Piece {
            opened,
            waits: page.unopened,
            gone: None,
            to,
        }));
    }
    let oldest = history::oldest(a).await?;
    Ok(oldest
        .filter(|q| *q > to + 1 && page.first.is_none_or(|first| first == *q))
        .map(|q| {
            let last = end.min(q - 1);
            Piece {
                opened: vec![],
                waits: vec![],
                gone: Some((to + 1, last)),
                to: last,
            }
        }))
}

async fn fetch_older(
    way: Way,
    id: u64,
    mut access: Access,
    state: ChannelState,
    d: Delivery,
    mut ask: Ask,
) {
    let mut pause = FIRST_PAUSE;
    loop {
        let got = {
            let Ok(_permit) = FETCHES.acquire().await else {
                return;
            };
            tokio::time::timeout(way.patience, piece(&mut access, ask)).await
        };
        if got.is_err() {
            ask.chunk = (ask.chunk / 2).max(SMALLEST_CHUNK);
        }
        let Some(seat) = way.seat.upgrade() else {
            return;
        };
        let mut s = seat.lock().await;
        if !way.hosts(&seat, &s) {
            return;
        }
        let next = match got {
            Ok(Ok(Some(piece))) => s.take_older(id, &d, &state, piece),
            Ok(Err(Refusal::Gone(_))) => return,
            _ if s.still_fetches(id, &d) => {
                if let Some(scan) = s.behind.scan(&d) {
                    scan.chunk = ask.chunk;
                }
                drop(s);
                drop(seat);
                tokio::time::sleep(pause).await;
                pause = (pause * 2).min(LONGEST_PAUSE);
                continue;
            }
            _ => return,
        };
        pause = FIRST_PAUSE;
        match next {
            Next::Fetch { to, end } => ask = Ask { to, end, ..ask },
            Next::Ready => return s.tell_older(),
            Next::Over => return,
        }
    }
}

impl Way {
    fn hosts(&self, seat: &Arc<Mutex<Session>>, s: &Session) -> bool {
        self.shared.upgrade().is_none_or(|shared| {
            let key = (s.alias.clone(), s.me().to_owned());
            shared
                .sessions
                .lock()
                .is_ok_and(|all| all.get(&key).is_some_and(|now| Arc::ptr_eq(now, seat)))
        })
    }
}

impl Session {
    pub(crate) fn reached_by(&mut self, way: Way) {
        self.behind.way = Some(way);
    }

    pub(super) fn tell_older(&self) {
        let shared = self.behind.way.as_ref().and_then(|w| w.shared.upgrade());
        if let Some(h) = shared.and_then(|s| s.agent(&self.alias, self.me())) {
            h.older_ready();
        }
    }

    pub(super) fn open_through(&self) -> i64 {
        match &self.base {
            Some(base) => self.behind.whole_from(base.n),
            None if self.partial() => self.log_first().map_or(0, |first| first - 1),
            None => 0,
        }
    }

    pub(super) fn older(
        &mut self,
        store: &Store,
        state: &ChannelState,
        since: i64,
        d: &Delivery,
        fetches: bool,
    ) -> Older {
        if !self.unsaved.is_empty()
            && let Ok(Some(read_to)) = store.cursor_read(&self.home, &self.alias, self.me())
        {
            self.unsaved.read_to(read_to.min(since));
        }
        let end = self.open_through();
        if since >= end {
            self.behind.scans.retain(|(of, _)| of != d);
            return Older::default();
        }
        let me = self.me().to_string();
        let access = &self.access;
        let holds = self.behind.scan(d).is_some_and(|scan| {
            scan.waits
                .retain(|_, e| *e > access.epoch || access.key(*e).is_some());
            scan.still_holds(state, &me, since)
                && scan.waits.values().all(|e| access.key(*e).is_none())
        });
        if !holds {
            self.behind.put(d, Scan::new(state, &me, since));
        }
        let seen = store
            .seen_read(&self.home, &self.alias, &me)
            .unwrap_or_default();
        self.unsaved.seen(&seen);
        let places = self.places_by_direct_rooms(state);
        let wants = |m: &Message| wants_with(&me, m, Some(state), d, Some(&places));
        let Some(scan) = self.behind.scan(d) else {
            return Older::default();
        };
        scan.looked = Instant::now();
        scan.found
            .retain(|m| m.seq > since && !seen.contains(&m.seq) && wants(m));
        scan.gone = scan.gone.filter(|(_, last)| *last > since);
        self.take_unsaved(state, d, end);
        let Some(scan) = self.behind.scan(d) else {
            return Older::default();
        };
        let open = scan.to < end;
        let older = Older {
            messages: scan.found.clone(),
            held: scan
                .held
                .or(open.then_some(scan.to + 1))
                .into_iter()
                .chain(scan.waits.keys().next().copied())
                .min(),
            direct: scan
                .direct
                .filter(|seq| *seq > since && !seen.contains(seq)),
            gone: scan.gone,
            open,
        };
        if fetches {
            self.fetch_more(state, d, end);
        }
        older
    }

    fn fetch_more(&mut self, state: &ChannelState, d: &Delivery, end: i64) {
        let Some(way) = self.behind.way.as_ref().map(|w| Way {
            seat: w.seat.clone(),
            shared: w.shared.clone(),
            patience: w.patience,
        }) else {
            return;
        };
        self.behind.started += 1;
        let id = self.behind.started;
        let Some(scan) = self.behind.scan(d) else {
            return;
        };
        let waits = !scan.found.is_empty() || scan.gone.is_some() || scan.runs();
        if scan.to >= end || waits {
            return;
        }
        let ask = Ask {
            to: scan.to,
            end: self.unsaved.next_from(scan.to).unwrap_or(end).min(end),
            chunk: scan.chunk,
        };
        let task = tokio::spawn(fetch_older(
            way,
            id,
            self.access.clone(),
            state.clone(),
            d.clone(),
            ask,
        ));
        if let Some(scan) = self.behind.scan(d) {
            scan.running = Some((id, task));
        }
    }

    fn still_fetches(&mut self, id: u64, d: &Delivery) -> bool {
        self.behind
            .scan(d)
            .is_some_and(|s| s.running.as_ref().is_some_and(|(now, _)| *now == id))
    }

    fn take_older(&mut self, id: u64, d: &Delivery, state: &ChannelState, got: Piece) -> Next {
        if !self.still_fetches(id, d) {
            return Next::Over;
        }
        let messages: Vec<Message> = got
            .opened
            .iter()
            .filter_map(|o| self.reader.older(o))
            .collect();
        let read = Read {
            messages,
            waits: got.waits,
            gone: got.gone,
            to: got.to,
            most: FOUND_KEPT,
        };
        self.take_read(state, d, read);
        let end = self.open_through();
        self.take_unsaved(state, d, end);
        let Some(scan) = self.behind.scan(d) else {
            return Next::Over;
        };
        let to = scan.to;
        if scan.found.is_empty() && scan.gone.is_none() && to < end {
            let end = self.unsaved.next_from(to).unwrap_or(end).min(end);
            return Next::Fetch { to, end };
        }
        drop(scan.running.take());
        match scan.found.is_empty() && scan.gone.is_none() && scan.waits.is_empty() {
            true => Next::Over,
            false => Next::Ready,
        }
    }

    fn take_unsaved(&mut self, state: &ChannelState, d: &Delivery, end: i64) {
        while let Some(scan) = self.behind.scan(d) {
            let after = scan.to;
            if after >= end || !scan.found.is_empty() || scan.gone.is_some() {
                return;
            }
            let Some(part) = self.unsaved.after(after) else {
                return;
            };
            let to = part.to.min(end);
            let rows = part.rows.iter().filter(|m| m.seq > after && m.seq <= to);
            let read = Read {
                messages: rows.map(|m| Message::clone(m)).collect(),
                waits: vec![],
                gone: None,
                to,
                most: usize::MAX,
            };
            self.take_read(state, d, read);
        }
    }

    fn take_read(&mut self, state: &ChannelState, d: &Delivery, got: Read) {
        let me = self.me().to_string();
        let read: Vec<Message> = got
            .messages
            .into_iter()
            .filter(|m| self.shown_by(state, m))
            .collect();
        let all = Delivery::default();
        let places = self.places_by_direct_rooms(state);
        let wants = |m: &Message, d| wants_with(&me, m, Some(state), d, Some(&places));
        let Some(scan) = self.behind.scan(d) else {
            return;
        };
        let mut to = got.to;
        for m in read {
            if wants(&m, d) {
                if scan.found.len() == got.most {
                    to = m.seq - 1;
                    break;
                }
                scan.found.push(m);
                continue;
            }
            if scan.direct.is_none() && kept_from_agent(&me, &m, state, d, &places) {
                scan.direct = Some(m.seq);
            }
            if scan.held.is_none() && narrows(d) && wants(&m, &all) {
                scan.held = Some(m.seq);
            }
        }
        scan.waits
            .extend(got.waits.into_iter().filter(|(seq, _)| *seq <= to));
        scan.to = to;
        scan.gone = got.gone;
        scan.standing = standing(state, &me, to);
    }

    pub(super) fn handed_older(&mut self, store: &Store, gone: Option<Range>) {
        let me = self.me().to_string();
        let seen: BTreeSet<i64> = store
            .seen_read(&self.home, &self.alias, &me)
            .unwrap_or_default();
        let read_to = store
            .cursor_read(&self.home, &self.alias, &me)
            .ok()
            .flatten()
            .unwrap_or(0);
        self.unsaved.seen(&seen);
        for (_, scan) in &mut self.behind.scans {
            scan.found
                .retain(|m| m.seq > read_to && !seen.contains(&m.seq));
        }
        self.gone_told(gone);
    }

    pub(crate) fn gone_told(&mut self, gone: Option<Range>) {
        for (_, scan) in &mut self.behind.scans {
            scan.gone = scan.gone.filter(|g| Some(*g) != gone);
        }
    }

    pub(super) fn has_more(&self) -> bool {
        let end = self.open_through();
        self.behind
            .scans
            .iter()
            .any(|(_, scan)| scan.to < end && scan.found.is_empty() && !scan.runs())
    }

    pub(super) fn fetch_next(&mut self, state: &ChannelState, d: &Delivery) {
        let end = self.open_through();
        let nothing = |s: &mut Session| s.behind.scan(d).is_some_and(|scan| scan.found.is_empty());
        let empty = nothing(self);
        self.take_unsaved(state, d, end);
        if empty && !nothing(self) {
            self.tell_older();
        }
        self.fetch_more(state, d, end);
    }

    fn shown_by(&self, state: &ChannelState, m: &Message) -> bool {
        match state.trust.get(&m.seq).copied() {
            Some(t) => !ignored(Some(t)),
            None => m.sig_ok && self.signed_by_member(m),
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::super::cache::Change;
    use super::super::state::Unread;
    use super::super::state::tests::{envelope, record};
    use super::*;
    use kiwi_core::state::types::Persona;
    use kiwi_proto::Identity;
    use serde_json::{Value, json};
    use std::sync::Mutex as Plain;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[derive(Clone, Copy, PartialEq)]
    pub(crate) enum Mood {
        Fine,
        Refuses,
        Hangs,
        HangsOver(i64),
    }

    #[derive(Clone, Copy, PartialEq)]
    pub(crate) enum Posts {
        Unread,
        Kept,
        Refused,
        AnswerLost,
    }

    pub(crate) struct Kept {
        pub posts: Posts,
        pub refuses_leaving: bool,
        pub left: usize,
        pub envs: Vec<Value>,
        pub members: Value,
        pub mood: Mood,
        pub down: Option<(u16, &'static str)>,
        pub oldest: i64,
        pub without: Range,
        pub reads: Vec<Range>,
    }

    impl Kept {
        fn take(&mut self, method: &str, path: &str, sent: &str) -> Option<(u16, Value)> {
            if let Some((status, why)) = self.down {
                return Some((status, json!({ "error": why })));
            }
            let busy = Some((503, json!({ "error": "the disk is full" })));
            if method == "DELETE" && path.contains("/members/me") {
                if self.refuses_leaving {
                    return busy;
                }
                self.left += 1;
                return Some((200, json!({ "left": true })));
            }
            if method != "POST" || !path.contains("/messages") || self.posts == Posts::Unread {
                return None;
            }
            if self.posts == Posts::Refused {
                return busy;
            }
            let seq = self.envs.len() as i64 + 1;
            let ts = 1 + self.envs.last().map_or(1000, |e| e["ts"].as_i64().unwrap());
            let post: Value = serde_json::from_str(sent).unwrap();
            self.envs
                .push(json!({"seq": seq, "ts": ts, "iv": post["iv"], "ct": post["ct"], "e": 0}));
            match self.posts {
                Posts::AnswerLost => busy,
                _ => Some((200, json!({ "seq": seq, "ts": ts }))),
            }
        }

        fn answer(&mut self, path: &str, first: bool) -> Option<(u16, Value)> {
            let head = self.envs.len();
            let asked = |k: &str| -> Option<i64> {
                let from = path.split_once(k)?.1;
                from.split('&').next()?.parse().ok()
            };
            if path.contains("/info") {
                return Some((200, json!({ "blobs": true })));
            }
            if path.contains("/messages") && asked("since=").is_none() {
                return Some((200, json!({ "seq": head + 1, "ts": 2_000 })));
            }
            let since = asked("since=").unwrap_or(0);
            let limit = asked("limit=");
            if let Some(limit) = limit {
                if first {
                    self.reads.push((since, limit));
                }
                match self.mood {
                    Mood::Fine => {}
                    Mood::Refuses => return Some((503, json!({ "error": "busy" }))),
                    Mood::HangsOver(most) if limit <= most => {}
                    Mood::Hangs | Mood::HangsOver(_) => return None,
                }
            }
            let list: Vec<&Value> = self
                .envs
                .iter()
                .filter(|e| {
                    let seq = e["seq"].as_i64().unwrap();
                    let lost = (self.without.0..=self.without.1).contains(&seq);
                    seq > since && seq >= self.oldest && !lost
                })
                .take(limit.unwrap_or(1_000) as usize)
                .collect();
            Some((
                200,
                json!({ "messages": list, "head": head, "members": self.members }),
            ))
        }
    }

    pub(crate) async fn relay(kept: Arc<Plain<Kept>>) -> String {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                let kept = kept.clone();
                tokio::spawn(async move {
                    let mut raw = vec![];
                    let mut chunk = [0u8; 4096];
                    while !raw.windows(4).any(|w| w == b"\r\n\r\n") {
                        match s.read(&mut chunk).await {
                            Ok(n) if n > 0 => raw.extend_from_slice(&chunk[..n]),
                            _ => return,
                        }
                    }
                    let text = String::from_utf8_lossy(&raw).to_string();
                    let (head, sent) = text.split_once("\r\n\r\n").unwrap();
                    let size = head
                        .to_lowercase()
                        .split_once("content-length:")
                        .and_then(|(_, n)| n.lines().next()?.trim().parse::<usize>().ok());
                    let mut sent = sent.to_string();
                    while sent.len() < size.unwrap_or(0) {
                        match s.read(&mut chunk).await {
                            Ok(n) if n > 0 => sent.push_str(&String::from_utf8_lossy(&chunk[..n])),
                            _ => return,
                        }
                    }
                    let mut words = text.split_whitespace();
                    let method = words.next().unwrap_or("").to_string();
                    let path = words.next().unwrap_or("").to_string();
                    let mut first = true;
                    let taken = kept.lock().unwrap().take(&method, &path, &sent);
                    let (status, body) = loop {
                        if let Some(answer) = taken {
                            break answer;
                        }
                        let answer = kept.lock().unwrap().answer(&path, first);
                        first = false;
                        if let Some(answer) = answer {
                            break answer;
                        }
                        tokio::time::sleep(Duration::from_millis(20)).await;
                    };
                    let body = body.to_string();
                    let head = format!(
                        "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = s.write_all(head.as_bytes()).await;
                    let _ = s.write_all(body.as_bytes()).await;
                });
            }
        });
        url
    }

    pub(crate) struct Channel {
        pub ash: Identity,
        pub wren: Identity,
        pub crow: Identity,
        pub key: String,
        pub kept: Arc<Plain<Kept>>,
        url: String,
        pub store: Store,
        dir: tempfile::TempDir,
    }

    impl Channel {
        pub(crate) async fn new(sent: i64, by: impl Fn(i64) -> (&'static str, String)) -> Channel {
            let [ash, wren, crow] = ["ash", "wren", "crow"].map(Identity::generate);
            let key = kiwi_proto::crypto::new_channel_key();
            let envs = (1..=sent)
                .map(|seq| {
                    let (from, body) = by(seq);
                    let from = if from == "wren" { &wren } else { &ash };
                    envelope(from, &key, seq, &body)
                })
                .collect();
            let members = [&ash, &wren, &crow].map(|who| record(&ash, &key, who));
            let kept = Arc::new(Plain::new(Kept {
                posts: Posts::Unread,
                refuses_leaving: false,
                left: 0,
                envs,
                members: json!(members),
                mood: Mood::Fine,
                down: None,
                oldest: 1,
                without: (0, 0),
                reads: vec![],
            }));
            let url = relay(kept.clone()).await;
            let dir = tempfile::tempdir().unwrap();
            let store = Store::open(&dir.path().join("kiwi.db")).unwrap();
            Channel {
                ash,
                wren,
                crow,
                key,
                kept,
                url,
                store,
                dir,
            }
        }

        async fn chatter(sent: i64, to_wren: &'static [i64]) -> Channel {
            let ch = Channel::new(sent, move |seq| {
                let body = match to_wren.contains(&seq) {
                    true => format!("@wren look {seq}"),
                    false => format!("said {seq}"),
                };
                ("ash", body)
            })
            .await;
            ch.read_to(10);
            ch
        }

        pub(crate) fn event(&self, seq: i64, ev: Value) -> Value {
            self.event_at(seq, ev, 1, 1000 + seq)
        }

        pub(crate) fn event_at(&self, seq: i64, ev: Value, signed: i64, ts: i64) -> Value {
            use kiwi_proto::crypto::seal;
            let p = json!({"v": 1, "id": format!("m{seq}"), "from": "ash", "kind": "event", "body": "", "ev": ev, "ts": signed});
            let p = self.ash.sign(p.as_object().unwrap()).unwrap();
            let s = seal(&self.key, "ROOM", &Value::Object(p), false).unwrap();
            json!({"seq": seq, "ts": ts, "iv": s.iv, "ct": s.ct})
        }

        pub(crate) fn config(&self) -> Value {
            json!({
                "roomId": "ROOM", "relay": self.url, "ownerPk": self.ash.pk,
                "epoch": 0, "keys": { "0": self.key },
            })
        }

        pub(crate) async fn daemon(&self) -> (tempfile::TempDir, crate::Daemon) {
            let home = tempfile::tempdir().unwrap();
            let h = home.path();
            for who in [&self.wren, &self.crow] {
                crate::session::join::save_identity(h, "ROOM", who).unwrap();
            }
            let config = json!({ "channels": { "main": self.config() } });
            std::fs::write(h.join("config.json"), config.to_string()).unwrap();
            let d = crate::Daemon::start(h, crate::Plugins::default())
                .await
                .unwrap();
            let store = &d.shared.store;
            store.cursor_write(h, "main", "wren", 10).unwrap();
            let crow = d.shared.session("main", "crow").unwrap();
            crow.lock().await.state(store, 5_000).await.unwrap();
            (home, d)
        }

        pub(crate) fn seat(&self, who: &Identity) -> Arc<Mutex<Session>> {
            let access = Access::from_channel(self.config().as_object().unwrap(), who.clone());
            let mut session =
                Session::without_key_file("ch", self.dir.path().to_path_buf(), access.unwrap());
            Arc::new_cyclic(|seat| {
                session.reached_by(Way {
                    seat: seat.clone(),
                    shared: Weak::new(),
                    patience: ANSWER_WAIT,
                });
                Mutex::new(session)
            })
        }

        async fn trimmed(&self) -> i64 {
            let seat = self.seat(&self.crow);
            let mut s = seat.lock().await;
            s.state(&self.store, 5_000).await.unwrap();
            s.base.as_ref().unwrap().n
        }

        fn read_to(&self, seq: i64) {
            self.store
                .cursor_write(self.dir.path(), "ch", "wren", seq)
                .unwrap();
        }

        fn cursor(&self) -> i64 {
            let at = self.store.cursor_read(self.dir.path(), "ch", "wren");
            at.unwrap().unwrap()
        }

        async fn look(&self, seat: &Mutex<Session>, d: &Delivery) -> Unread {
            let mut s = seat.lock().await;
            s.look_again();
            s.unread(&self.store, 5_000, d).await.unwrap()
        }

        async fn once(
            &self,
            seat: &Mutex<Session>,
            d: &Delivery,
            ready: impl Fn(&Unread) -> bool,
        ) -> Unread {
            for _ in 0..600 {
                let u = self.look(seat, d).await;
                if ready(&u) {
                    return u;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            panic!("the older messages never came");
        }

        async fn take(&self, seat: &Mutex<Session>, u: &Unread, shown_to: Option<i64>) {
            seat.lock().await.commit(&self.store, u, shown_to).await;
        }

        fn mood(&self, mood: Mood) {
            self.kept.lock().unwrap().mood = mood;
        }

        fn stored(&self) -> Vec<i64> {
            let rows = self.store.log_read(self.dir.path(), "ROOM").unwrap();
            rows.iter().map(|m| m["seq"].as_i64().unwrap()).collect()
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

    #[tokio::test]
    async fn a_message_another_agent_trimmed_is_still_unread() {
        let ch = Channel::chatter(850, &[11]).await;
        ch.trimmed().await;
        let wren = ch.seat(&ch.wren);
        let first = ch.look(&wren, &for_me()).await;
        assert!(first.messages.is_empty() && first.open);
        let u = ch.once(&wren, &for_me(), |u| u.has_news()).await;
        assert_eq!(seqs(&u), [11]);
    }

    impl Channel {
        async fn rests(&self, seat: &Mutex<Session>) -> bool {
            let mut s = seat.lock().await;
            s.unused_for(16 * 60);
            s.rest(&self.store, true)
        }

        async fn rests_in_the_end(&self, seat: &Mutex<Session>) -> bool {
            for _ in 0..200 {
                if self.rests(seat).await {
                    return true;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            false
        }
    }

    #[tokio::test]
    async fn two_agents_in_a_channel_hold_each_message_once() {
        let ch = Channel::chatter(5, &[]).await;
        let (wren, crow) = (ch.seat(&ch.wren), ch.seat(&ch.crow));
        for seat in [&wren, &crow] {
            seat.lock().await.state(&ch.store, 5_000).await.unwrap();
        }
        let (wren, crow) = (wren.lock().await, crow.lock().await);
        let pairs = wren.log.iter().flatten().zip(crow.log.iter().flatten());
        assert_eq!(pairs.filter(|(a, b)| Arc::ptr_eq(a, b)).count(), 5);
    }

    #[tokio::test]
    async fn a_session_that_rests_keeps_the_unread_messages_another_agent_trimmed() {
        let ch = Channel::chatter(700, &[11]).await;
        let wren = ch.seat(&ch.wren);
        assert_eq!(seqs(&ch.look(&wren, &for_me()).await), [11]);
        assert!(wren.lock().await.base.is_none());
        let more = (701..=850).map(|seq| envelope(&ch.ash, &ch.key, seq, "said more"));
        ch.kept.lock().unwrap().envs.extend(more);
        let n = ch.trimmed().await;
        assert!(n > 11);
        ch.kept.lock().unwrap().oldest = n;
        let table = |sql: &str| ch.store.with(|db| db.execute_batch(sql)).unwrap();
        table("ALTER TABLE log_base RENAME TO away");
        assert!(!ch.rests(&wren).await, "nobody knows what the disk has");
        table("ALTER TABLE away RENAME TO log_base");
        assert!(ch.rests(&wren).await && !wren.lock().await.has_read());
        table("ALTER TABLE cursors RENAME TO away");
        let counted = wren.lock().await.unread_count(&ch.store, 5_000).await;
        assert_eq!(counted.unwrap().0, 0);
        table("ALTER TABLE away RENAME TO cursors");
        let u = ch.look(&wren, &for_me()).await;
        assert_eq!((seqs(&u), u.open), (vec![11], false));
        ch.take(&wren, &u, None).await;
        assert!(ch.rests_in_the_end(&wren).await);
        let u = ch.look(&wren, &Delivery::default()).await;
        assert_eq!(seqs(&u), (12..=850).collect::<Vec<_>>());
        ch.take(&wren, &u, None).await;
        assert!(ch.rests_in_the_end(&wren).await);
        assert!(
            ch.look(&wren, &Delivery::default())
                .await
                .messages
                .is_empty()
        );
        assert_eq!(wren.lock().await.unsaved.len(), 0);
    }

    impl Channel {
        fn says(&self, upto: i64) {
            let from = self.kept.lock().unwrap().envs.len() as i64 + 1;
            let more = (from..=upto).map(|seq| envelope(&self.ash, &self.key, seq, "said more"));
            self.kept.lock().unwrap().envs.extend(more);
        }

        async fn moves_on(&self, upto: i64) -> i64 {
            self.says(upto);
            self.trimmed().await
        }

        async fn reads_all(&self, seat: &Mutex<Session>) -> Vec<i64> {
            let all = Delivery::default();
            let mut got = vec![];
            loop {
                let u = self.once(seat, &all, |u| u.has_news() || !u.open).await;
                if !u.has_news() {
                    return got;
                }
                assert!(seqs(&u).is_sorted());
                got.extend(seqs(&u));
                self.take(seat, &u, None).await;
            }
        }

        async fn sleeps(&self, seat: &Mutex<Session>) {
            seat.lock().await.state(&self.store, 5_000).await.unwrap();
            assert!(self.rests_in_the_end(seat).await);
        }
    }

    fn newest_first(got: &[i64], base: i64, last: i64) {
        let (new, older): (Vec<i64>, Vec<i64>) = got.iter().partition(|seq| **seq > base);
        assert_eq!(older, (11..=base).collect::<Vec<_>>());
        assert_eq!(new, (base + 1..=last).collect::<Vec<_>>());
    }

    #[tokio::test]
    async fn unread_messages_arrive_once_and_in_order_after_others_moved_the_base_on() {
        for (sent, kept, dropped) in [(1_000, (0, 500), 500), (1_300, (200, 1_000), 0)] {
            let ch = Channel::chatter(sent, &[]).await;
            let wren = ch.seat(&ch.wren);
            ch.sleeps(&wren).await;
            let base = ch.moves_on(sent + 900).await;
            assert_eq!(base, 1_500);
            {
                let mut relay = ch.kept.lock().unwrap();
                relay.oldest = dropped + 1;
                relay.reads.clear();
            }
            newest_first(&ch.reads_all(&wren).await, base, sent + 900);
            assert_eq!(ch.cursor(), sent + 900);
            let reads = std::mem::take(&mut ch.kept.lock().unwrap().reads);
            let here = kept.0..kept.1;
            assert!(reads.iter().all(|(since, _)| !here.contains(since)));
        }
    }

    #[tokio::test]
    async fn unread_messages_arrive_once_and_in_order_after_two_rests() {
        let ch = Channel::chatter(1_000, &[]).await;
        let wren = ch.seat(&ch.wren);
        ch.sleeps(&wren).await;
        ch.moves_on(1_900).await;
        wren.lock().await.state(&ch.store, 5_000).await.unwrap();
        let base = ch.moves_on(2_800).await;
        assert!(ch.rests_in_the_end(&wren).await);
        assert_eq!(wren.lock().await.unsaved.len(), 490 + 400);
        newest_first(&ch.reads_all(&wren).await, base, 2_800);
        assert_eq!(ch.cursor(), 2_800);
    }

    #[tokio::test]
    async fn a_kept_message_shown_ahead_of_the_cursor_does_not_come_again() {
        let ch = Channel::chatter(700, &[12]).await;
        let wren = ch.seat(&ch.wren);
        wren.lock().await.state(&ch.store, 5_000).await.unwrap();
        let base = ch.moves_on(850).await;
        ch.kept.lock().unwrap().oldest = base;
        assert!(ch.rests(&wren).await);
        let u = ch.look(&wren, &for_me()).await;
        assert_eq!(seqs(&u), [12]);
        ch.take(&wren, &u, None).await;
        assert_eq!(ch.cursor(), 10);
        let mut got = ch.reads_all(&wren).await;
        got.sort();
        let left: Vec<i64> = (11..=850).filter(|seq| *seq != 12).collect();
        assert_eq!(got, left);
    }

    #[tokio::test]
    async fn a_saved_message_nobody_can_read_back_keeps_a_session_awake() {
        let ch = Channel::chatter(700, &[]).await;
        let saves = ch.seat(&ch.wren);
        saves.lock().await.state(&ch.store, 5_000).await.unwrap();
        assert!(ch.moves_on(850).await < 600);
        let table = |sql: &str| ch.store.with(|db| db.execute_batch(sql)).unwrap();
        table(r#"UPDATE log SET msg = replace(msg, 'said', '\ud83d said') WHERE seq = 600"#);
        table("CREATE TABLE was AS SELECT msg FROM log WHERE seq = 600");
        assert!(!ch.rests(&saves).await, "it holds other words");
        ch.read_to(599);
        let wren = ch.seat(&ch.wren);
        wren.lock().await.state(&ch.store, 5_000).await.unwrap();
        for damaged in ["'{}'", "'{'", "(SELECT msg FROM log WHERE seq = 601)"] {
            table(&format!("UPDATE log SET msg = {damaged} WHERE seq = 600"));
            assert!(!ch.rests(&wren).await, "{damaged}");
        }
        assert!(seqs(&ch.look(&wren, &Delivery::default()).await).contains(&600));
        table("UPDATE log SET msg = (SELECT msg FROM was) WHERE seq = 600");
        assert!(ch.rests_in_the_end(&wren).await);
        let u = ch.look(&wren, &Delivery::default()).await;
        let half = u.messages.iter().find(|m| m.seq == 600);
        assert_eq!(half.unwrap().body, "\u{fffd} said 600");
    }

    #[tokio::test]
    async fn a_session_with_too_many_unread_messages_to_keep_stays_awake() {
        let ch = Channel::chatter(1_000, &[]).await;
        let wren = ch.seat(&ch.wren);
        ch.sleeps(&wren).await;
        for (upto, rests) in [(1_800, true), (2_600, false)] {
            ch.says(upto);
            if !rests {
                ch.kept.lock().unwrap().oldest = 501;
            }
            wren.lock().await.state(&ch.store, 5_000).await.unwrap();
            assert_eq!(ch.rests(&wren).await, rests, "{upto}");
        }
        let here = wren.lock().await.open_through();
        newest_first(&ch.reads_all(&wren).await, here, 2_600);
        assert!(ch.rests_in_the_end(&wren).await);
    }

    #[tokio::test]
    async fn unread_messages_arrive_once_and_in_order_after_a_rest_and_a_restart() {
        let ch = Channel::chatter(1_000, &[]).await;
        let before = ch.seat(&ch.wren);
        ch.sleeps(&before).await;
        let base = ch.moves_on(1_900).await;
        drop(before);
        let after = ch.seat(&ch.wren);
        newest_first(&ch.reads_all(&after).await, base, 1_900);
        assert_eq!(ch.cursor(), 1_900);
    }

    #[tokio::test]
    async fn what_a_scan_found_or_waits_for_keeps_a_session_awake() {
        let ch = Channel::chatter(850, &[11, 12]).await;
        ch.trimmed().await;
        let newer = kiwi_proto::crypto::new_channel_key();
        let mut waits = envelope(&ch.ash, &newer, 12, "@wren look 12");
        waits["e"] = json!(1);
        ch.kept.lock().unwrap().envs[11] = waits;
        let wren = ch.seat(&ch.wren);
        ch.look(&wren, &for_me()).await;
        let done = async || {
            let s = wren.lock().await;
            s.behind.scans.iter().any(|(_, s)| !s.found.is_empty()) && !s.behind.scans[0].1.runs()
        };
        for _ in 0..200 {
            if done().await {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(done().await);
        ch.kept.lock().unwrap().oldest = 840;
        assert!(!ch.rests(&wren).await);
        let u = ch.look(&wren, &for_me()).await;
        assert_eq!(seqs(&u), [11]);
        ch.take(&wren, &u, None).await;
        let s = wren.lock().await;
        assert!(s.behind.scans.iter().any(|(_, s)| !s.waits.is_empty()));
        drop(s);
        assert!(!ch.rests(&wren).await);
    }

    #[tokio::test]
    async fn an_older_message_that_waits_for_its_key_holds_the_cursor_and_nothing_else() {
        let ch = Channel::chatter(850, &[11, 12, 13]).await;
        ch.trimmed().await;
        let newer = kiwi_proto::crypto::new_channel_key();
        let mut waits = envelope(&ch.ash, &newer, 12, "@wren look 12");
        waits["e"] = json!(1);
        ch.kept.lock().unwrap().envs[11] = waits;
        let wren = ch.seat(&ch.wren);
        let u = ch.once(&wren, &for_me(), |u| u.has_news()).await;
        assert_eq!(seqs(&u), [11, 13]);
        ch.take(&wren, &u, None).await;
        assert_eq!(ch.cursor(), 11);
        let u = ch.once(&wren, &for_me(), |u| !u.open).await;
        assert!(u.messages.is_empty());
        assert!(!wren.lock().await.behind.scans.iter().any(|(_, s)| s.runs()));

        let after = ch.seat(&ch.wren);
        let u = ch.once(&after, &for_me(), |u| !u.open).await;
        assert!(u.messages.is_empty());
        {
            let mut s = after.lock().await;
            s.access.keys.insert("1".into(), json!(newer));
            s.access.epoch = 1;
        }
        let u = ch.once(&after, &for_me(), |u| u.has_news()).await;
        assert_eq!(seqs(&u), [12]);
        ch.take(&after, &u, None).await;
        let u = ch.once(&after, &for_me(), |u| !u.open).await;
        assert!(u.messages.is_empty());
        ch.take(&after, &u, None).await;
        assert!(ch.cursor() >= 13);
    }

    #[tokio::test]
    async fn a_message_trimmed_past_while_it_waited_still_arrives_with_its_key() {
        let ch = Channel::chatter(850, &[11, 12, 13]).await;
        let newer = kiwi_proto::crypto::new_channel_key();
        let mut waits = envelope(&ch.ash, &newer, 12, "@wren look 12");
        waits["e"] = json!(1);
        ch.kept.lock().unwrap().envs[11] = waits;
        let head = 13 + super::super::unopened::WAITS_BEHIND;
        let last = envelope(&ch.ash, &ch.key, head, "said last");
        ch.kept.lock().unwrap().envs.push(last);
        let wren = ch.seat(&ch.wren);
        let u = ch
            .once(&wren, &for_me(), |u| u.messages.len() == 2 && !u.open)
            .await;
        assert_eq!(seqs(&u), [11, 13]);
        assert!(wren.lock().await.base.as_ref().unwrap().n > 13);
        assert!(ch.store.unopened("ROOM").unwrap().is_empty());
        ch.take(&wren, &u, None).await;
        assert_eq!(ch.cursor(), 11);
        {
            let mut s = wren.lock().await;
            s.access.keys.insert("1".into(), json!(newer));
            s.access.epoch = 1;
        }
        let u = ch.once(&wren, &for_me(), |u| u.has_news()).await;
        assert_eq!(seqs(&u), [12]);
    }

    #[tokio::test]
    async fn a_message_that_waits_is_kept_while_a_hidden_letter_holds_the_trim_back() {
        let ch = Channel::chatter(850, &[11, 12, 13]).await;
        let newer = kiwi_proto::crypto::new_channel_key();
        let mut waits = envelope(&ch.ash, &newer, 12, "@wren look 12");
        waits["e"] = json!(1);
        let hidden = json!({
            "op": "room.msg", "room": "r1", "n": 1, "iv": "AAAAAAAAAAAAAAAA", "ct": "AAAA",
        });
        let head = 13 + super::super::unopened::WAITS_BEHIND;
        {
            let mut kept = ch.kept.lock().unwrap();
            kept.envs[11] = waits;
            kept.envs[13] = ch.event(14, hidden);
            kept.envs
                .push(envelope(&ch.ash, &ch.key, head, "said last"));
        }
        let wren = ch.seat(&ch.wren);
        let u = ch.look(&wren, &for_me()).await;
        assert_eq!(seqs(&u), [11, 13]);
        ch.take(&wren, &u, None).await;
        assert!(wren.lock().await.base.is_none());
        assert_eq!(ch.store.unopened("ROOM").unwrap(), [(12, 1)].into());
        assert_eq!(ch.cursor(), 11);

        let after = ch.seat(&ch.wren);
        {
            let mut s = after.lock().await;
            s.access.keys.insert("1".into(), json!(newer));
            s.access.epoch = 1;
        }
        let u = ch.look(&after, &for_me()).await;
        assert_eq!(seqs(&u), [12]);
        ch.take(&after, &u, None).await;
        assert_eq!(ch.cursor(), 14);
        assert!(ch.store.unopened("ROOM").unwrap().is_empty());
    }

    #[tokio::test]
    async fn an_older_message_whose_key_this_agent_never_gets_is_let_go() {
        let ch = Channel::chatter(850, &[11, 12, 13]).await;
        ch.trimmed().await;
        let newer = kiwi_proto::crypto::new_channel_key();
        let mut waits = envelope(&ch.ash, &newer, 12, "@wren look 12");
        waits["e"] = json!(1);
        ch.kept.lock().unwrap().envs[11] = waits;
        let wren = ch.seat(&ch.wren);
        let u = ch.once(&wren, &for_me(), |u| u.has_news()).await;
        ch.take(&wren, &u, None).await;
        assert_eq!(ch.cursor(), 11);
        wren.lock().await.access.epoch = 2;
        let u = ch.once(&wren, &for_me(), |u| !u.open).await;
        assert!(u.messages.is_empty());
        ch.take(&wren, &u, None).await;
        assert!(ch.cursor() >= 13);
    }

    #[tokio::test]
    async fn a_restart_between_the_message_and_the_look_loses_nothing() {
        let ch = Channel::chatter(850, &[11, 700]).await;
        let before = ch.seat(&ch.wren);
        assert_eq!(seqs(&ch.look(&before, &for_me()).await), [11, 700]);
        drop(before);
        let after = ch.seat(&ch.wren);
        assert_eq!(seqs(&ch.look(&after, &for_me()).await), [700]);
        let u = ch.once(&after, &for_me(), |u| u.messages.len() == 2).await;
        assert_eq!(seqs(&u), [11, 700]);
    }

    #[tokio::test]
    async fn new_messages_come_at_once_while_the_relay_refuses_or_hangs() {
        for mood in [Mood::Refuses, Mood::Hangs] {
            let ch = Channel::chatter(850, &[11, 700]).await;
            ch.trimmed().await;
            ch.mood(mood);
            let wren = ch.seat(&ch.wren);
            let all = Delivery::default();
            let looked = tokio::time::timeout(Duration::from_secs(3), ch.look(&wren, &all));
            let u = looked.await.expect("a look waited for older messages");
            assert!(seqs(&u).contains(&700));
            assert!(seqs(&u).iter().all(|s| *s > 500));
            ch.take(&wren, &u, None).await;
            assert_eq!(ch.cursor(), 10);
            assert!(ch.look(&wren, &all).await.messages.is_empty());
            assert_eq!(ch.cursor(), 10);
            if mood == Mood::Hangs {
                continue;
            }
            ch.mood(Mood::Fine);
            let mut got = vec![];
            while ch.cursor() < 850 {
                let u = ch.once(&wren, &all, |u| u.has_news() || !u.open).await;
                got.extend(seqs(&u));
                ch.take(&wren, &u, None).await;
            }
            assert_eq!(got, (11..=500).collect::<Vec<_>>());
        }
    }

    #[tokio::test]
    async fn agents_that_trim_at_different_times_still_share_one_state() {
        let ch = Channel::chatter(790, &[]).await;
        let say = |upto: i64| {
            let mut kept = ch.kept.lock().unwrap();
            let from = kept.envs.len() as i64 + 1;
            let more = (from..=upto).map(|s| envelope(&ch.ash, &ch.key, s, &format!("said {s}")));
            kept.envs.extend(more.collect::<Vec<_>>());
        };
        let (early, late) = (ch.seat(&ch.wren), ch.seat(&ch.crow));
        let mut early = early.lock().await;
        let mut late = late.lock().await;
        early.state(&ch.store, 5_000).await.unwrap();
        late.state(&ch.store, 5_000).await.unwrap();
        say(810);
        early.look_again();
        early.state(&ch.store, 5_000).await.unwrap();
        assert_eq!(early.base.as_ref().unwrap().n, 500);
        assert!(late.base.is_none());
        say(1_250);
        late.look_again();
        late.state(&ch.store, 5_000).await.unwrap();
        say(1_310);
        let mut states = vec![];
        for s in [&mut early, &mut late] {
            s.look_again();
            s.state(&ch.store, 5_000).await.unwrap();
            states.push(s.state(&ch.store, 5_000).await.unwrap().state);
        }
        assert_eq!(early.base.as_ref().unwrap().n, 1_000);
        assert!(Arc::ptr_eq(
            early.kept.as_ref().unwrap(),
            late.kept.as_ref().unwrap()
        ));
        assert!(states[0] == states[1]);
    }

    #[tokio::test]
    async fn a_scan_goes_on_past_a_chunk_with_nothing_for_the_agent() {
        let ch = Channel::chatter(850, &[500]).await;
        assert_eq!(ch.trimmed().await, 500);
        let wren = ch.seat(&ch.wren);
        assert!(ch.look(&wren, &for_me()).await.messages.is_empty());
        let u = ch.once(&wren, &for_me(), |u| u.has_news()).await;
        assert_eq!(seqs(&u), [500]);
        ch.take(&wren, &u, None).await;
        assert_eq!(ch.cursor(), 10);
        let done = ch.once(&wren, &for_me(), |u| !u.open).await;
        assert!(done.messages.is_empty());

        let mut thread = for_me();
        thread.thread = Some(500);
        let mut full = vec![];
        ch.once(&wren, &thread, |u| !u.open || u.has_news()).await;
        let all = Delivery::default();
        while ch.cursor() < 850 {
            let u = ch.once(&wren, &all, |u| u.has_news() || !u.open).await;
            full.extend(seqs(&u));
            ch.take(&wren, &u, None).await;
        }
        full.sort_unstable();
        let expected: Vec<i64> = (11..=850).filter(|s| *s != 500).collect();
        assert_eq!(full, expected);
    }

    #[tokio::test]
    async fn a_long_stretch_comes_in_pieces_and_partly_shown_ones_come_again() {
        let ch = Channel::chatter(850, &[]).await;
        ch.trimmed().await;
        let wren = ch.seat(&ch.wren);
        let all = Delivery::default();
        let u = ch.once(&wren, &all, |u| u.messages.len() > 350).await;
        assert_eq!(u.messages.len(), FOUND_KEPT + 350);
        ch.take(&wren, &u, Some(50)).await;
        assert_eq!(ch.cursor(), 50);
        let mut got = vec![];
        while ch.cursor() < 850 {
            let u = ch.once(&wren, &all, |u| u.has_news() || !u.open).await;
            assert!(u.messages.len() <= FOUND_KEPT + 350);
            got.extend(seqs(&u));
            ch.take(&wren, &u, None).await;
        }
        got.sort_unstable();
        assert_eq!(got, (51..=850).collect::<Vec<_>>());
    }

    #[tokio::test]
    async fn a_gap_nobody_confirmed_is_never_passed() {
        let ch = Channel::chatter(850, &[]).await;
        ch.trimmed().await;
        ch.kept.lock().unwrap().without = (101, 200);
        let wren = ch.seat(&ch.wren);
        let all = Delivery::default();
        let u = ch.once(&wren, &all, |u| seqs(u).contains(&100)).await;
        assert_eq!(seqs(&u)[..90], (11..=100).collect::<Vec<_>>());
        ch.take(&wren, &u, None).await;
        assert_eq!(ch.cursor(), 100);
        tokio::time::sleep(Duration::from_millis(400)).await;
        let u = ch.look(&wren, &all).await;
        assert!(u.messages.is_empty() && u.gone.is_none() && u.open);
        ch.take(&wren, &u, None).await;
        assert_eq!(ch.cursor(), 100);
        ch.kept.lock().unwrap().without = (0, 0);
        let u = ch.once(&wren, &all, |u| u.has_news()).await;
        assert_eq!(seqs(&u)[0], 101);
    }

    #[tokio::test]
    async fn what_the_relay_dropped_is_said_once() {
        let ch = Channel::chatter(850, &[]).await;
        ch.trimmed().await;
        ch.kept.lock().unwrap().oldest = 41;
        let wren = ch.seat(&ch.wren);
        let all = Delivery::default();
        let u = ch.once(&wren, &all, |u| u.gone.is_some()).await;
        assert_eq!(u.gone, Some((11, 40)));
        ch.take(&wren, &u, Some(0)).await;
        assert_eq!(ch.look(&wren, &all).await.gone, Some((11, 40)));
        let mut s = wren.lock().await;
        let told = crate::hooks::answer::unread_text(
            &mut s, &ch.store, "kiwi", 1_000_000, &all, 5_000, None,
        )
        .await
        .unwrap();
        drop(s);
        assert!(told.text.starts_with(
            "Messages #11 to #40 were dropped by the relay before you read them, so they can't be shown."
        ));
        assert_eq!(ch.cursor(), 40);
        let u = ch.once(&wren, &all, |u| u.has_news()).await;
        assert_eq!((u.gone, seqs(&u)[0]), (None, 41));
    }

    #[tokio::test]
    async fn a_dropped_stretch_ends_where_this_computer_begins() {
        let ch = Channel::chatter(850, &[]).await;
        let here = ch.trimmed().await;
        for (oldest, last) in [(500, 499), (700, here)] {
            ch.read_to(10);
            ch.kept.lock().unwrap().oldest = oldest;
            let wren = ch.seat(&ch.wren);
            let u = ch
                .once(&wren, &Delivery::default(), |u| u.gone.is_some())
                .await;
            assert_eq!(u.gone, Some((11, last)));
        }
    }

    #[tokio::test]
    async fn a_new_role_looks_at_the_older_messages_again() {
        let ch = Channel::chatter(850, &[]).await;
        {
            let p = json!({"v": 1, "id": "m20", "from": "ash", "kind": "msg", "body": "who can?", "to": ["role:scout"], "ts": 1});
            let p = ch.ash.sign(p.as_object().unwrap()).unwrap();
            let s = kiwi_proto::crypto::seal(&ch.key, "ROOM", &Value::Object(p), false).unwrap();
            ch.kept.lock().unwrap().envs[19] =
                json!({"seq": 20, "ts": 1020, "iv": s.iv, "ct": s.ct});
        }
        ch.trimmed().await;
        let wren = ch.seat(&ch.wren);
        let u = ch.once(&wren, &for_me(), |u| !u.open).await;
        assert!(u.messages.is_empty());
        let scout: Persona = serde_json::from_value(json!({
            "name": "scout", "role": "explorer", "capabilities": [], "areas": [], "instructions": "",
        }))
        .unwrap();
        let mut state = u.state.clone();
        state.members.get_mut("wren").unwrap().persona = Some(scout);
        for seat in [wren, ch.seat(&ch.wren)] {
            let mut found = vec![];
            for _ in 0..200 {
                let mut s = seat.lock().await;
                s.state(&ch.store, 5_000).await.unwrap();
                let older = s.older(&ch.store, &state, 10, &for_me(), true);
                drop(s);
                found = older.messages.iter().map(|m| m.seq).collect();
                if !found.is_empty() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            assert_eq!(found, [20]);
        }
    }

    #[tokio::test]
    async fn an_answer_for_an_earlier_scan_is_thrown_away() {
        let ch = Channel::chatter(850, &[11]).await;
        ch.trimmed().await;
        ch.mood(Mood::Hangs);
        let wren = ch.seat(&ch.wren);
        let u = ch.look(&wren, &for_me()).await;
        let mut s = wren.lock().await;
        s.behind.put(&for_me(), Scan::new(&u.state, "wren", 10));
        let late = Piece {
            opened: vec![],
            waits: vec![],
            gone: None,
            to: 500,
        };
        assert!(matches!(
            s.take_older(1, &for_me(), &u.state, late),
            Next::Over
        ));
        assert_eq!(s.behind.scan(&for_me()).unwrap().to, 10);
    }

    #[tokio::test]
    async fn fetched_messages_are_not_saved() {
        let ch = Channel::chatter(850, &[11]).await;
        let base = {
            let seat = ch.seat(&ch.crow);
            let mut s = seat.lock().await;
            s.state(&ch.store, 5_000).await.unwrap();
            kiwi_core::base_wire::to_wire(s.base.as_ref().unwrap())
        };
        ch.kept.lock().unwrap().envs.truncate(500);
        ch.store
            .with(|db| db.execute_batch("DELETE FROM log; DELETE FROM log_base"))
            .unwrap();
        let keep = Change::KeepBase { base: &base };
        assert!(ch.store.log_change("ROOM", keep).unwrap());
        let wren = ch.seat(&ch.wren);
        assert!(ch.look(&wren, &for_me()).await.messages.is_empty());
        let u = ch.once(&wren, &for_me(), |u| u.has_news()).await;
        assert_eq!(seqs(&u), [11]);
        ch.look(&wren, &for_me()).await;
        ch.take(&wren, &u, None).await;
        ch.look(&wren, &Delivery::default()).await;
        assert_eq!(ch.stored(), Vec::<i64>::new());
        assert_eq!(wren.lock().await.saved(), 0);
    }

    #[tokio::test]
    async fn a_count_starts_no_fetch() {
        let ch = Channel::chatter(850, &[11]).await;
        ch.trimmed().await;
        let wren = ch.seat(&ch.wren);
        let count = wren.lock().await.unread_count(&ch.store, 5_000).await;
        assert_eq!(count.unwrap(), (350, true));
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(ch.kept.lock().unwrap().reads.is_empty());
    }

    #[tokio::test]
    async fn a_fetched_message_between_two_is_not_saved() {
        use kiwi_proto::crypto::{new_channel_key, room_box_info, seal, seal_to};
        let ch = Channel::chatter(850, &[]).await;
        ch.trimmed().await;
        let room = new_channel_key();
        let inside = |v: Value| {
            let s = seal(&room, "ROOM/room/r1/1", &v, false).unwrap();
            json!({"iv": s.iv, "ct": s.ct})
        };
        let both: Vec<Value> = [&ch.ash, &ch.wren]
            .map(|who| json!({"name": who.name, "pk": who.pk}))
            .into();
        let keys = [&ch.ash, &ch.wren].map(|who| {
            seal_to(
                who.xpk.as_deref().unwrap(),
                &room,
                &room_box_info("ROOM", "r1", 1),
            )
            .unwrap()
        });
        let sealed = ch.event(
            851,
            json!({"op": "room.seal", "id": "r1", "n": 1, "keys": keys, "meta": inside(json!({"name": "two", "members": both}))}),
        );
        let words = json!({"v": 1, "id": "in11", "from": "ash", "kind": "msg", "body": "@wren between us", "ts": 1});
        let words = ch.ash.sign(words.as_object().unwrap()).unwrap();
        let mut letter = inside(Value::Object(words));
        letter["op"] = json!("room.msg");
        letter["room"] = json!("r1");
        letter["n"] = json!(1);
        {
            let mut kept = ch.kept.lock().unwrap();
            kept.envs[10] = ch.event(11, letter);
            kept.envs.push(sealed);
        }
        let wren = ch.seat(&ch.wren);
        assert!(!ch.look(&wren, &for_me()).await.has_news());
        let before = ch.stored();
        let u = ch.once(&wren, &for_me(), |u| u.has_news()).await;
        assert_eq!(u.messages[0].body, "@wren between us");
        ch.look(&wren, &for_me()).await;
        ch.take(&wren, &u, None).await;
        ch.once(&wren, &for_me(), |u| !u.open).await;
        assert_eq!(ch.stored(), before);
        assert!(!wren.lock().await.reader.letters.contains_key(&11));
        let db = std::fs::read(ch.dir.path().join("kiwi.db")).unwrap();
        let wal = std::fs::read(ch.dir.path().join("kiwi.db-wal")).unwrap_or_default();
        for file in [db, wal] {
            assert!(!String::from_utf8_lossy(&file).contains("between us"));
        }
    }

    #[tokio::test]
    async fn a_request_that_outlives_its_member_changes_nothing() {
        let ch = Channel::chatter(850, &[11]).await;
        let (home, d) = ch.daemon().await;
        let shared = d.shared.clone();
        ch.mood(Mood::Hangs);
        let before = shared.session("main", "wren").unwrap();
        let look = before
            .lock()
            .await
            .unread(&shared.store, 5_000, &for_me())
            .await;
        assert!(look.unwrap().open);
        while ch.kept.lock().unwrap().reads.is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let again = Identity::generate("wren");
        let seat = crate::session::people::SeatKey {
            room: "ROOM".into(),
            pk: ch.wren.pk.clone(),
        };
        let cfg = json!({ "channels": { "main": ch.config() } });
        let cfg = cfg.as_object().unwrap();
        crate::session::key_files::swap_key(home.path(), cfg, &seat, &again).unwrap();
        let key = ("main".to_string(), "wren".to_string());
        shared.sessions.lock().unwrap().remove(&key);
        let after = shared.session("main", "wren").unwrap();
        assert_eq!(after.lock().await.access.id.pk, again.pk);
        shared
            .store
            .cursor_write(home.path(), "main", "wren", 850)
            .unwrap();
        let mut told = shared.agent("main", "wren").unwrap().older.subscribe();
        ch.mood(Mood::Fine);
        for _ in 0..200 {
            let ended = before
                .lock()
                .await
                .behind
                .scans
                .iter()
                .all(|(_, s)| !s.runs());
            if ended {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let mut old = before.lock().await;
        let scan = old.behind.scan(&for_me()).unwrap();
        assert!(!scan.runs());
        assert_eq!((scan.to, scan.found.len()), (10, 0));
        assert!(after.lock().await.behind.scans.is_empty());
        assert!(told.try_recv().is_err());
        let cursor = shared.store.cursor_read(home.path(), "main", "wren");
        assert_eq!(cursor.unwrap(), Some(850));
        drop(old);
        shared.stop();
        d.wait().await;
    }

    #[tokio::test]
    async fn many_kinds_of_reading_at_once_all_get_on() {
        let ch = Channel::chatter(850, &[500]).await;
        ch.trimmed().await;
        let wren = ch.seat(&ch.wren);
        let kinds: Vec<Delivery> = (1..=6)
            .map(|thread| Delivery {
                thread: Some(thread),
                ..Default::default()
            })
            .collect();
        let mut open = kinds.len();
        for _ in 0..100 {
            open = 0;
            for d in &kinds {
                open += usize::from(ch.look(&wren, d).await.open);
            }
            if open == 0 {
                break;
            }
        }
        assert_eq!(open, 0);
    }

    #[tokio::test]
    async fn a_scan_whose_task_died_starts_again() {
        let ch = Channel::chatter(850, &[11]).await;
        ch.trimmed().await;
        ch.mood(Mood::Hangs);
        let wren = ch.seat(&ch.wren);
        ch.look(&wren, &for_me()).await;
        {
            let mut s = wren.lock().await;
            let scan = s.behind.scan(&for_me()).unwrap();
            scan.running.as_ref().unwrap().1.abort();
        }
        ch.mood(Mood::Fine);
        let u = ch.once(&wren, &for_me(), |u| u.has_news()).await;
        assert_eq!(seqs(&u), [11]);
    }

    #[tokio::test]
    async fn after_a_slow_answer_it_asks_for_less_and_keeps_to_that() {
        let ch = Channel::chatter(850, &[11, 300]).await;
        ch.trimmed().await;
        ch.kept.lock().unwrap().reads.clear();
        ch.mood(Mood::HangsOver(100));
        let wren = ch.seat(&ch.wren);
        let quick = Duration::from_millis(300);
        wren.lock().await.behind.way.as_mut().unwrap().patience = quick;
        let u = ch.once(&wren, &for_me(), |u| u.has_news()).await;
        assert_eq!(seqs(&u), [11]);
        ch.take(&wren, &u, None).await;
        let u = ch.once(&wren, &for_me(), |u| u.has_news()).await;
        assert_eq!(seqs(&u), [300]);
        let mut asked: Vec<i64> = {
            let kept = ch.kept.lock().unwrap();
            kept.reads.iter().map(|(_, limit)| *limit).collect()
        };
        asked.dedup();
        assert_eq!(asked[..3], [250, 125, 62]);
        assert!(asked[3..].iter().all(|limit| *limit <= 62));
    }

    #[tokio::test]
    async fn a_deleted_message_from_the_relay_shows_no_text() {
        let ch = Channel::chatter(850, &[11, 12]).await;
        let deleted = ch.event(25, json!({"op": "msg.delete", "seq": 11}));
        ch.kept.lock().unwrap().envs[24] = deleted;
        ch.trimmed().await;
        let wren = ch.seat(&ch.wren);
        let u = ch.once(&wren, &for_me(), |u| u.has_news()).await;
        let bodies: Vec<&str> = u.messages.iter().map(|m| m.body.as_str()).collect();
        assert_eq!(bodies, ["[deleted]", "@wren look 12"]);
    }
}
