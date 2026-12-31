use crate::agent::{self, AgentHandle, AgentSpec, Harness, SeatSpec, WakeAsk};
use crate::keys::{ProtoKeys, safe};
use crate::relay::{CLOSE_REMOVED, RelayHub, WS_PROTOCOL};
use futures_util::{SinkExt, StreamExt};
use kiwi_core::wire::speaking;
use kiwi_proto::Identity;
use kiwi_proto::crypto::{new_channel_key, open, seal, seal_to};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::broadcast;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;

#[path = "restored_tests.rs"]
mod restored;

pub(crate) const ROOM: &str = "0123456789abcdef0123456789abcdef";

#[derive(Default)]
struct Room {
    keys: BTreeMap<u64, String>,
    removed: HashSet<String>,
    stalled: HashSet<String>,
    log: Vec<(u64, String)>,
    page: usize,
    broken: usize,
    asked: usize,
    reads: usize,
    last: String,
    beacons: Vec<Value>,
    sockets: usize,
    no_mux: bool,
    away: bool,
    shut: bool,
    admits: Option<String>,
    asks: usize,
    holds_machine: bool,
    machine_held: bool,
    joined: BTreeMap<String, i64>,
}

pub(crate) struct FakeRelay {
    url: String,
    pub(crate) owner: Identity,
    seats: Vec<Identity>,
    room: Mutex<Room>,
    frames: broadcast::Sender<String>,
    kicked: broadcast::Sender<String>,
}

fn for_admission(head: &str) -> bool {
    let line = head.lines().next().unwrap_or_default();
    let of = |path: &str| line.contains(&format!("/v1/rooms/{ROOM}{path}"));
    of("/requests")
        || of("/delegation")
        || of("/info")
        || line.starts_with("POST ") && of("/members")
}

#[cfg(unix)]
impl FakeRelay {
    pub(crate) fn url(&self) -> &str {
        &self.url
    }

    pub(crate) fn remove(&self, name: &str) {
        self.room.lock().unwrap().removed.insert(name.to_string());
        let _ = self.kicked.send(name.to_string());
    }

    pub(crate) fn set_away(&self, away: bool) {
        self.room.lock().unwrap().away = away;
    }

    pub(crate) fn joined_at(&self, name: &str, at: i64) {
        self.room.lock().unwrap().joined.insert(name.into(), at);
    }

    pub(crate) fn admits_through(&self, url: &str) {
        let at = url.strip_prefix("http://").unwrap().to_owned();
        self.room.lock().unwrap().admits = Some(at);
    }

    pub(crate) fn opens_no_seat(&self, shut: bool) {
        self.room.lock().unwrap().shut = shut;
    }

    pub(crate) fn holds_the_machine(&self, holds: bool) {
        self.room.lock().unwrap().holds_machine = holds;
    }

    pub(crate) fn machine_is_held(&self) -> bool {
        self.room.lock().unwrap().machine_held
    }

    pub(crate) fn asks(&self) -> usize {
        self.room.lock().unwrap().asks
    }
}

impl FakeRelay {
    pub(crate) async fn start(names: &[&str], first: &str) -> Arc<FakeRelay> {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let relay = Arc::new(FakeRelay {
            url: format!("http://{}", l.local_addr().unwrap()),
            owner: Identity::generate("owner").with_exchange_key(),
            seats: names
                .iter()
                .map(|n| Identity::generate(n).with_exchange_key())
                .collect(),
            room: Mutex::new(Room {
                keys: BTreeMap::from([(0, first.to_string())]),
                page: 1_000,
                ..Room::default()
            }),
            frames: broadcast::channel(2_048).0,
            kicked: broadcast::channel(8).0,
        });
        let host = relay.clone();
        tokio::spawn(async move {
            while let Ok((s, _)) = l.accept().await {
                tokio::spawn(host.clone().serve(s));
            }
        });
        relay
    }

    async fn serve(self: Arc<FakeRelay>, mut s: TcpStream) {
        if self.room.lock().unwrap().away {
            return;
        }
        let mut buf = vec![0u8; 8192];
        let mut n = 0;
        while !buf[..n].windows(4).any(|w| w == b"\r\n\r\n") {
            tokio::time::sleep(Duration::from_millis(1)).await;
            n = s.peek(&mut buf).await.unwrap_or(0);
            if n == 0 {
                return;
            }
        }
        let head = String::from_utf8_lossy(&buf[..n]).to_string();
        let admits = self.room.lock().unwrap().admits.clone();
        if let Some(admits) = admits.filter(|_| for_admission(&head)) {
            let mut there = TcpStream::connect(admits).await.unwrap();
            let _ = tokio::io::copy_bidirectional(&mut s, &mut there).await;
            if head.starts_with(&format!("POST /v1/rooms/{ROOM}/requests?")) {
                self.room.lock().unwrap().asks += 1;
                let _ = self.frames.send(json!({"t": "request"}).to_string());
            }
            return;
        }
        if head.starts_with("GET /v1/mux ") {
            if !self.room.lock().unwrap().no_mux {
                return self.mux(s).await;
            }
            let _ = s.read(&mut buf).await;
            let _ = s
                .write_all(b"HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n")
                .await;
            return;
        }
        if head.contains("/ws?") {
            return self.socket(s, &head).await;
        }
        let _ = s.read(&mut buf).await;
        if head.starts_with(&format!("GET /v1/rooms/{ROOM}/messages?")) {
            let body = self.messages(&head);
            let _ = s
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    )
                    .as_bytes(),
                )
                .await;
            return;
        }
        let (status, body) = match self.member_asking(&head) {
            Some(member) => {
                {
                    let mut room = self.room.lock().unwrap();
                    room.asked += 1;
                    room.last = member.name.clone();
                }
                while self.room.lock().unwrap().stalled.contains(&member.name) {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                self.keys_for(member)
            }
            None if self.is_held(&head).await => ("403 Forbidden", json!({"error": "not now"})),
            None if head.contains(&format!("/v1/rooms/{ROOM}/members")) => {
                ("200 OK", json!({"head": 3, "members": self.members()}))
            }
            None => ("200 OK", json!({"head": 3})),
        };
        let text = body.to_string();
        let _ = s
            .write_all(
                format!(
                    "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{text}",
                    text.len()
                )
                .as_bytes(),
            )
            .await;
    }

    fn members(&self) -> Vec<Value> {
        let room = self.room.lock().unwrap();
        let key = &room.keys[&0];
        let all = std::iter::once(&self.owner).chain(&self.seats);
        all.map(|who| {
            let is_owner = who.pk == self.owner.pk;
            let kind = if is_owner { "human" } else { "agent" };
            let mut record = json!({"room": ROOM, "member": who.pk, "mxpk": who.xpk, "name": who.name, "kind": kind, "at": room.joined.get(&who.name).unwrap_or(&1)});
            if is_owner {
                record["owner"] = json!(true);
            }
            let signed = Value::Object(self.owner.sign(record.as_object().unwrap()).unwrap());
            let ad = kiwi_core::member_record::record_ad(ROOM);
            let sealed = kiwi_proto::crypto::seal_with(key, &signed.to_string(), &ad).unwrap();
            json!({"pk": who.pk, "xpk": who.xpk, "rec": sealed, "e": 0, "active": 1})
        })
        .collect()
    }

    async fn is_held(&self, head: &str) -> bool {
        let path = head.split_whitespace().nth(1).unwrap_or_default();
        let Some(path) = path.strip_prefix(&format!("/v1/rooms/{ROOM}")) else {
            return false;
        };
        let holds = || self.room.lock().unwrap().holds_machine;
        if !path.starts_with("/members") || !holds() {
            return false;
        }
        let token = head.lines().find_map(|l| l.split_once("Bearer "));
        let now = crate::store::now_ms() as f64;
        let pk = token.and_then(|(_, t)| {
            kiwi_proto::auth::verify_request(t.trim(), ROOM, "GET", path, "", now)
        });
        if pk.is_none_or(|pk| pk == self.owner.pk || self.seats.iter().any(|s| s.pk == pk)) {
            return false;
        }
        self.room.lock().unwrap().machine_held = true;
        while holds() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        true
    }

    fn messages(&self, head: &str) -> String {
        let query = head.split_whitespace().nth(1).unwrap();
        let query = query.split_once('?').unwrap().1;
        let part = |k: &str| {
            query
                .split('&')
                .find_map(|p| p.strip_prefix(k)?.parse::<u64>().ok())
        };
        let (since, limit) = (part("since=").unwrap(), part("limit=").unwrap_or(1_000));
        let mut room = self.room.lock().unwrap();
        room.reads += 1;
        let found: Vec<Value> = room
            .log
            .iter()
            .filter(|(seq, _)| *seq > since)
            .take(usize::try_from(limit).unwrap())
            .map(|(_, f)| serde_json::from_str(f).unwrap())
            .collect();
        let head = room.log.last().map_or(3, |(seq, _)| *seq);
        json!({"head": head, "messages": found}).to_string()
    }

    pub(crate) fn reads(&self) -> usize {
        self.room.lock().unwrap().reads
    }

    fn member(&self, token: &str, path: &str) -> &Identity {
        let now = crate::store::now_ms() as f64;
        let pk = kiwi_proto::auth::verify_request(token, ROOM, "GET", path, "", now).unwrap();
        self.seats.iter().find(|s| s.pk == pk).unwrap()
    }

    fn member_asking(&self, head: &str) -> Option<&Identity> {
        if !head.starts_with(&format!("GET /v1/rooms/{ROOM}{} ", speaking("/keys"))) {
            return None;
        }
        let token = head
            .lines()
            .find_map(|l| l.split_once("Bearer ").map(|(_, t)| t.trim()))?;
        Some(self.member(token, &speaking("/keys")))
    }

    fn keys_for(&self, member: &Identity) -> (&'static str, Value) {
        let mut room = self.room.lock().unwrap();
        if room.removed.contains(&member.name) {
            return (
                "403 Forbidden",
                json!({"error": "not a member", "tag": "NotMember"}),
            );
        }
        if room.broken > 0 {
            room.broken -= 1;
            return ("503 Service Unavailable", json!({"error": "busy"}));
        }
        let keys: serde_json::Map<String, Value> = room
            .keys
            .iter()
            .map(|(e, key)| (e.to_string(), json!(self.wrap(*e, member, key))))
            .collect();
        let epoch = room.keys.keys().max();
        ("200 OK", json!({"epoch": epoch, "keys": keys}))
    }

    fn wrap(&self, e: u64, member: &Identity, key: &str) -> String {
        let to = member.xpk.as_ref().unwrap();
        let sealed = seal_to(to, key, &format!("mc/key\n{ROOM}\n{e}")).unwrap();
        let statement = format!("kiwi-key\n{ROOM}\n{e}\n{}\n{sealed}", member.pk);
        json!({"box": sealed, "sig": self.owner.sign_text(&statement).unwrap()}).to_string()
    }

    fn backlog(&self, query: &str) -> Vec<String> {
        let since: u64 = query
            .split('&')
            .find_map(|p| p.strip_prefix("since="))
            .unwrap()
            .parse()
            .unwrap();
        let room = self.room.lock().unwrap();
        let past: Vec<_> = room.log.iter().filter(|(seq, _)| *seq > since).collect();
        let more = past.len() > room.page;
        let head = room.log.last().map_or(3, |(seq, _)| *seq);
        past.iter()
            .take(room.page)
            .map(|(_, f)| f.clone())
            .chain([json!({"t": "ready", "head": head, "more": more}).to_string()])
            .collect()
    }

    fn heard(&self, f: &Value) {
        if f["t"] == "eph" {
            self.room.lock().unwrap().beacons.push(f.clone());
        }
    }

    async fn accept(s: TcpStream) -> Option<WebSocketStream<TcpStream>> {
        let pick = |_: &Request, mut res: Response| {
            res.headers_mut().insert(
                "Sec-WebSocket-Protocol",
                HeaderValue::from_static(WS_PROTOCOL),
            );
            Ok(res)
        };
        tokio_tungstenite::accept_hdr_async(s, pick).await.ok()
    }

    async fn socket(&self, s: TcpStream, head: &str) {
        let path = head.split_whitespace().nth(1).unwrap();
        let query = path.split_once('?').unwrap().1;
        let token = head
            .lines()
            .find_map(|l| {
                l.split_once(&format!("{WS_PROTOCOL}, "))
                    .map(|(_, t)| t.trim())
            })
            .unwrap();
        let me = self.member(token, &format!("/ws?{query}")).name.clone();
        let Some(mut ws) = Self::accept(s).await else {
            return;
        };
        let mut frames = self.frames.subscribe();
        let mut kicked = self.kicked.subscribe();
        self.room.lock().unwrap().sockets += 1;
        for f in self.backlog(query) {
            if ws.send(WsMessage::Text(f)).await.is_err() {
                return;
            }
        }
        loop {
            tokio::select! {
                Ok(f) = frames.recv() => {
                    if ws.send(WsMessage::Text(f)).await.is_err() { return }
                }
                Ok(who) = kicked.recv() => if who == me {
                    let _ = ws.close(Some(CloseFrame { code: CLOSE_REMOVED.into(), reason: "removed".into() })).await;
                    return;
                },
                m = ws.next() => {
                    let Some(Ok(m)) = m else { return };
                    if let WsMessage::Text(t) = m {
                        self.heard(&serde_json::from_str(&t).unwrap());
                    }
                }
            }
        }
    }

    async fn mux(&self, s: TcpStream) {
        let Some(mut ws) = Self::accept(s).await else {
            return;
        };
        let mut frames = self.frames.subscribe();
        let mut kicked = self.kicked.subscribe();
        let mut open: BTreeMap<u64, String> = BTreeMap::new();
        loop {
            let mut out = Vec::new();
            tokio::select! {
                Ok(f) = frames.recv() => {
                    out.extend(open.keys().map(|ch| json!({"ch": ch, "f": f})));
                }
                Ok(who) = kicked.recv() => {
                    out.extend(open.iter().filter(|(_, n)| **n == who).map(|(ch, _)| {
                        json!({"t": "closed", "ch": ch, "code": CLOSE_REMOVED, "reason": "removed"})
                    }));
                    open.retain(|_, n| *n != who);
                }
                m = ws.next() => {
                    let Some(Ok(m)) = m else { return };
                    let WsMessage::Text(t) = m else { continue };
                    let v: Value = serde_json::from_str(&t).unwrap();
                    match v["t"].as_str() {
                        Some("open") => {
                            while self.room.lock().unwrap().shut {
                                tokio::time::sleep(Duration::from_millis(5)).await;
                            }
                            let (ch, query) = (v["ch"].as_u64().unwrap(), v["query"].as_str().unwrap());
                            let me = self.member(v["auth"].as_str().unwrap(), &format!("/ws?{query}"));
                            open.insert(ch, me.name.clone());
                            self.room.lock().unwrap().sockets += 1;
                            while let Ok(f) = frames.try_recv() {
                                out.extend(open.keys().filter(|c| **c != ch).map(|c| json!({"ch": c, "f": f})));
                            }
                            out.push(json!({"t": "opened", "ch": ch}));
                            out.extend(self.backlog(query).into_iter().map(|f| json!({"ch": ch, "f": f})));
                        }
                        Some("close") => {
                            open.remove(&v["ch"].as_u64().unwrap());
                        }
                        Some("send") => self.heard(&serde_json::from_str(v["f"].as_str().unwrap()).unwrap()),
                        _ => {}
                    }
                }
            }
            for f in out {
                if ws.send(WsMessage::Text(f.to_string())).await.is_err() {
                    return;
                }
            }
        }
    }

    fn stall(&self, name: &str) {
        self.room.lock().unwrap().stalled.insert(name.to_string());
    }

    fn unstall(&self, name: &str) {
        self.room.lock().unwrap().stalled.remove(name);
    }

    pub(crate) fn rotate(&self, epoch: u64, key: &str) {
        self.room
            .lock()
            .unwrap()
            .keys
            .insert(epoch, key.to_string());
    }

    fn say_epoch(&self, epoch: u64) {
        let _ = self
            .frames
            .send(json!({"t": "epoch", "epoch": epoch}).to_string());
    }

    fn post(&self, seq: u64, epoch: u64, key: &str) {
        self.say(
            seq,
            epoch,
            key,
            json!({"from": "kit", "text": format!("m{seq}")}),
        );
    }

    pub(crate) fn say(&self, seq: u64, epoch: u64, key: &str, m: Value) {
        self.say_at(9, seq, epoch, key, m);
    }

    pub(crate) fn say_at(&self, ts: i64, seq: u64, epoch: u64, key: &str, m: Value) {
        let sealed = seal(key, ROOM, &m, false).unwrap();
        let f =
            json!({"t": "msg", "seq": seq, "ts": ts, "e": epoch, "iv": sealed.iv, "ct": sealed.ct})
                .to_string();
        self.room.lock().unwrap().log.push((seq, f.clone()));
        let _ = self.frames.send(f);
    }

    fn asked(&self) -> usize {
        self.room.lock().unwrap().asked
    }

    fn last_asked(&self) -> String {
        self.room.lock().unwrap().last.clone()
    }

    fn beacons_under(&self, key: &str) -> HashSet<String> {
        self.room
            .lock()
            .unwrap()
            .beacons
            .iter()
            .filter_map(|b| open(key, ROOM, b["iv"].as_str()?, b["ct"].as_str()?))
            .filter_map(|p| p["from"].as_str().map(str::to_string))
            .collect()
    }

    pub(crate) fn home(&self, key: &str) -> tempfile::TempDir {
        let home = tempfile::tempdir().unwrap();
        let ids = home.path().join("identities").join(safe(ROOM));
        std::fs::create_dir_all(&ids).unwrap();
        for id in &self.seats {
            std::fs::write(
                ids.join(format!("{}.json", safe(&id.name))),
                serde_json::to_string(id).unwrap(),
            )
            .unwrap();
        }
        std::fs::write(
            home.path().join("config.json"),
            json!({
                "channels": {
                    "main": {"relay": self.url, "roomId": ROOM, "ownerPk": self.owner.pk, "epoch": 0, "keys": {"0": key}, "as": "lead"},
                    "side": {"relay": self.url, "roomId": "cd".repeat(16), "epoch": 0, "keys": {"0": "side"}},
                },
                "bindings": {"/w": {"alias": "main", "as": "wren"}},
            })
            .to_string(),
        )
        .unwrap();
        home
    }

    fn host(
        &self,
        home: &Path,
        hub: &RelayHub,
        name: &str,
        harness: Arc<dyn Harness>,
    ) -> AgentHandle {
        agent::start(
            AgentSpec {
                channel: "main".into(),
                agent: name.into(),
                harness: "none".into(),
                dir: "/w".into(),
                seat: Some(SeatSpec {
                    relay: self.url.clone(),
                    room: ROOM.into(),
                }),
                initial_since: 3,
                ..Default::default()
            },
            hub,
            Arc::new(ProtoKeys {
                home: home.to_owned(),
            }),
            harness,
        )
    }
}

#[derive(Default)]
struct Rec(Mutex<Vec<String>>);
impl Harness for Rec {
    fn wake(&self, _ask: WakeAsk) -> Result<(), String> {
        Ok(())
    }
    fn seat_gone(&self, _channel: &str, agent: &str, _token: Option<&str>) {
        self.0.lock().unwrap().push(agent.to_string());
    }
}

async fn until(what: &str, ok: impl Fn() -> bool) {
    for _ in 0..1_000 {
        if ok() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("never: {what}");
}

async fn fed(feed: &mut broadcast::Receiver<Arc<Value>>) -> u64 {
    let m = tokio::time::timeout(Duration::from_secs(10), feed.recv())
        .await
        .expect("no message was fed")
        .unwrap();
    m["seq"].as_u64().unwrap()
}

fn config(home: &Path) -> Value {
    serde_json::from_str(&std::fs::read_to_string(home.join("config.json")).unwrap()).unwrap()
}

async fn settled(relay: &FakeRelay, key: &str, seats: usize) {
    until("every seat said it is here", || {
        relay.beacons_under(key).len() == seats
    })
    .await;
    tokio::time::sleep(Duration::from_millis(200)).await;
}

#[tokio::test(flavor = "current_thread")]
async fn a_rotation_reaches_every_seat_with_one_fetch() {
    let (k0, k1) = (new_channel_key(), new_channel_key());
    let relay = FakeRelay::start(&["wren", "ash"], &k0).await;
    let home = relay.home(&k0);
    let hub = RelayHub::new(false);
    let rec = Arc::new(Rec::default());
    let seats = ["wren", "ash"].map(|n| relay.host(home.path(), &hub, n, rec.clone()));
    let mut feeds = seats.each_ref().map(|s| s.feed.subscribe());
    settled(&relay, &k0, 2).await;
    let before = relay.asked();

    relay.rotate(1, &k1);
    relay.say_epoch(1);
    relay.post(4, 1, &k1);
    relay.post(5, 0, &k0);
    relay.post(6, 1, &k1);

    for feed in &mut feeds {
        assert_eq!(
            [fed(feed).await, fed(feed).await, fed(feed).await],
            [4, 5, 6]
        );
    }
    let cfg = config(home.path());
    assert_eq!(
        cfg["channels"]["main"]["keys"],
        json!({"0": k0.clone(), "1": k1.clone()})
    );
    assert_eq!(cfg["channels"]["main"]["epoch"], json!(1));
    assert_eq!(cfg["channels"]["main"]["as"], json!("lead"));
    assert_eq!(cfg["channels"]["side"]["keys"], json!({"0": "side"}));
    assert_eq!(cfg["bindings"]["/w"]["as"], json!("wren"));
    until("both seats beacon under the new key", || {
        relay.beacons_under(&k1).len() == 2
    })
    .await;
    assert_eq!(relay.asked() - before, 1);
}

#[tokio::test(flavor = "current_thread")]
async fn a_message_under_an_unknown_epoch_fetches_the_key_itself() {
    let (k0, k1) = (new_channel_key(), new_channel_key());
    let relay = FakeRelay::start(&["wren"], &k0).await;
    let home = relay.home(&k0);
    let seat = relay.host(
        home.path(),
        &RelayHub::new(false),
        "wren",
        Arc::new(Rec::default()),
    );
    let mut feed = seat.feed.subscribe();
    settled(&relay, &k0, 1).await;

    relay.rotate(1, &k1);
    relay.room.lock().unwrap().broken = 1;
    relay.post(4, 1, &k1);

    assert_eq!(fed(&mut feed).await, 4);
    assert_eq!(seat.state.lock().unwrap().head, 4);
    assert_eq!(
        config(home.path())["channels"]["main"]["keys"]["1"],
        json!(k1)
    );
}

#[tokio::test(flavor = "current_thread")]
async fn settings_that_cannot_be_read_for_a_moment_lose_no_message() {
    let k0 = new_channel_key();
    let relay = FakeRelay::start(&["wren"], &k0).await;
    let home = relay.home(&k0);
    let left = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    crate::settings::fails_after(home.path(), left.clone());
    let (hub, rec) = (RelayHub::new(false), Arc::new(Rec::default()));
    let seat = relay.host(home.path(), &hub, "wren", rec);
    let mut feed = seat.feed.subscribe();
    settled(&relay, &k0, 1).await;
    for nth in 1..=6 {
        left.store(nth, std::sync::atomic::Ordering::SeqCst);
        let first = 4 + 3 * (nth as u64 - 1);
        (first..first + 3).for_each(|seq| relay.post(seq, 0, &k0));
        for seq in first..first + 3 {
            assert_eq!(fed(&mut feed).await, seq, "read {nth} failed");
        }
    }
}

#[tokio::test(flavor = "current_thread")]
async fn messages_no_key_opens_cost_a_fetch_or_two_and_block_nothing() {
    let k0 = new_channel_key();
    let relay = FakeRelay::start(&["wren"], &k0).await;
    let home = relay.home(&k0);
    let seat = relay.host(
        home.path(),
        &RelayHub::new(false),
        "wren",
        Arc::new(Rec::default()),
    );
    let mut feed = seat.feed.subscribe();
    settled(&relay, &k0, 1).await;
    let before = relay.asked();

    let lost = new_channel_key();
    (4..54).for_each(|seq| relay.post(seq, 7, &lost));
    relay.post(54, 0, &k0);
    assert_eq!(fed(&mut feed).await, 54);
    (55..105).for_each(|seq| relay.post(seq, 7, &lost));
    relay.post(105, 0, &k0);
    assert_eq!(fed(&mut feed).await, 105);
    let asked = relay.asked() - before;
    assert!((1..=2).contains(&asked), "{asked} fetches");
}

#[tokio::test(flavor = "current_thread")]
async fn a_seat_that_starts_with_old_keys_heals_before_any_message() {
    let (k0, k1) = (new_channel_key(), new_channel_key());
    let relay = FakeRelay::start(&["wren"], &k0).await;
    relay.rotate(1, &k1);
    let home = relay.home(&k0);
    let _seat = relay.host(
        home.path(),
        &RelayHub::new(false),
        "wren",
        Arc::new(Rec::default()),
    );
    until("the seat beacons under the new key", || {
        relay.beacons_under(&k1).len() == 1
    })
    .await;
    assert_eq!(config(home.path())["channels"]["main"]["epoch"], json!(1));
}

#[tokio::test(flavor = "current_thread")]
async fn a_removed_seat_ends_gone_and_stops_asking() {
    let (k0, k1) = (new_channel_key(), new_channel_key());
    let relay = FakeRelay::start(&["wren"], &k0).await;
    let home = relay.home(&k0);
    let hub = RelayHub::new(false);
    let rec = Arc::new(Rec::default());
    let seat = relay.host(home.path(), &hub, "wren", rec.clone());
    settled(&relay, &k0, 1).await;
    let before = relay.asked();

    relay.room.lock().unwrap().removed.insert("wren".into());
    relay.rotate(1, &k1);
    relay.say_epoch(1);
    relay.post(4, 1, &k1);

    until("the seat is gone", || {
        seat.state.lock().unwrap().link == "gone"
    })
    .await;
    let asked = relay.asked();
    relay.say_epoch(2);
    relay.post(5, 1, &k1);
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    assert_eq!(relay.asked(), asked);
    assert!(asked - before <= 2);
    assert_eq!(*rec.0.lock().unwrap(), ["wren"]);
    assert_eq!(relay.room.lock().unwrap().sockets, 1);
    assert!(hub.relays().is_empty());
    assert_eq!(config(home.path())["channels"]["main"]["epoch"], json!(0));
}

async fn a_closed_seat_leaves_the_refresh_to_the_others(use_mux: bool) {
    let (k0, k1) = (new_channel_key(), new_channel_key());
    let relay = FakeRelay::start(&["wren", "ash"], &k0).await;
    let home = relay.home(&k0);
    let hub = RelayHub::new(use_mux);
    let rec = Arc::new(Rec::default());
    let [wren, ash] = ["wren", "ash"].map(|n| relay.host(home.path(), &hub, n, rec.clone()));
    settled(&relay, &k0, 2).await;

    relay.stall("wren");
    relay.stall("ash");
    let before = relay.asked();
    relay.rotate(1, &k1);
    relay.say_epoch(1);
    until("one seat is fetching", || relay.asked() == before + 1).await;
    let first = relay.last_asked();
    let (first, second) = if first == "wren" {
        (wren, ash)
    } else {
        (ash, wren)
    };
    relay.unstall(&second.spec.agent);
    relay.kicked.send(first.spec.agent.clone()).unwrap();
    until("the closed seat is gone", || {
        first.state.lock().unwrap().link == "gone"
    })
    .await;

    let mut feed = second.feed.subscribe();
    relay.post(4, 1, &k1);
    assert_eq!(fed(&mut feed).await, 4);
}

#[tokio::test(flavor = "current_thread")]
async fn a_seat_closed_mid_fetch_does_not_keep_the_others_waiting() {
    a_closed_seat_leaves_the_refresh_to_the_others(false).await;
}

#[tokio::test(flavor = "current_thread")]
async fn a_seat_closed_mid_fetch_on_a_mux_does_not_keep_the_others_waiting() {
    a_closed_seat_leaves_the_refresh_to_the_others(true).await;
}

async fn a_long_wait_for_a_key_loses_no_message(use_mux: bool, offers_mux: bool) {
    let (k0, k1) = (new_channel_key(), new_channel_key());
    let relay = FakeRelay::start(&["wren"], &k0).await;
    {
        let mut room = relay.room.lock().unwrap();
        room.page = 150;
        room.no_mux = !offers_mux;
    }
    let home = relay.home(&k0);
    let hub = RelayHub::new(use_mux);
    let seat = relay.host(home.path(), &hub, "wren", Arc::new(Rec::default()));
    let mut feed = seat.feed.subscribe();
    settled(&relay, &k0, 1).await;

    relay.stall("wren");
    let before = relay.asked();
    relay.rotate(1, &k1);
    (4..=900).for_each(|seq| relay.post(seq, 1, &k1));
    until("the seat is fetching", || relay.asked() > before).await;
    until("the stream heard every message", || seat.wire.head() == 900).await;
    assert_eq!(seat.head(), 3);
    relay.unstall("wren");
    for seq in 4..=600 {
        assert_eq!(fed(&mut feed).await, seq);
    }
    relay.post(901, 1, &k1);
    for seq in 601..=901 {
        assert_eq!(fed(&mut feed).await, seq);
    }
    until("the seat is open again", || {
        seat.state.lock().unwrap().link == "open"
    })
    .await;
    relay.post(902, 1, &k1);
    assert_eq!(fed(&mut feed).await, 902);
    assert_eq!(hub.relays().len(), 1);
    seat.tell(agent::Ctl::Stop);
    until("the stopped seat left the relay", || {
        hub.relays().is_empty()
    })
    .await;
}

#[tokio::test(flavor = "current_thread")]
async fn more_messages_than_the_queue_holds_all_arrive_in_order() {
    a_long_wait_for_a_key_loses_no_message(false, true).await;
}

#[tokio::test(flavor = "current_thread")]
async fn more_messages_than_the_queue_holds_all_arrive_in_order_on_a_mux() {
    a_long_wait_for_a_key_loses_no_message(true, true).await;
}

#[tokio::test(flavor = "current_thread")]
async fn more_messages_than_the_queue_holds_all_arrive_in_order_from_a_relay_without_a_mux() {
    a_long_wait_for_a_key_loses_no_message(true, false).await;
}

#[test]
fn seats_saving_keys_at_once_lose_nothing() {
    let home = tempfile::tempdir().unwrap();
    std::fs::write(
        home.path().join("config.json"),
        json!({"channels": {"main": {"roomId": ROOM, "epoch": 0, "keys": {"0": "k0"}}}})
            .to_string(),
    )
    .unwrap();
    std::thread::scope(|s| {
        for e in 1..=8i64 {
            let home = home.path();
            s.spawn(move || {
                let keys = json!({e.to_string(): format!("k{e}")});
                crate::session::join::keep_keys(home, ROOM, e, keys.as_object().unwrap()).unwrap();
            });
        }
    });
    let main = config(home.path())["channels"]["main"].clone();
    assert_eq!(main["epoch"], json!(8));
    assert_eq!(main["keys"].as_object().unwrap().len(), 9);
}
