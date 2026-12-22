use crate::agent::{self, AgentHandle, AgentSpec, Harness, SeatSpec, WakeAsk};
use crate::keys::{ProtoKeys, safe};
use crate::relay::{RelayHub, WS_PROTOCOL};
use futures_util::{SinkExt, StreamExt};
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
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
use tokio_tungstenite::tungstenite::http::HeaderValue;

const ROOM: &str = "0123456789abcdef0123456789abcdef";

#[derive(Default)]
struct Room {
    keys: BTreeMap<u64, String>,
    removed: HashSet<String>,
    broken: usize,
    asked: usize,
    beacons: Vec<Value>,
    sockets: usize,
}

struct FakeRelay {
    url: String,
    owner: Identity,
    seats: Vec<Identity>,
    room: Mutex<Room>,
    frames: broadcast::Sender<String>,
}

impl FakeRelay {
    async fn start(names: &[&str], first: &str) -> Arc<FakeRelay> {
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
                ..Room::default()
            }),
            frames: broadcast::channel(256).0,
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
        if head.contains("/ws?") {
            return self.socket(s).await;
        }
        let _ = s.read(&mut buf).await;
        let (status, body) = self.http(&head);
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

    fn http(&self, head: &str) -> (&'static str, Value) {
        if !head.starts_with(&format!("GET /v1/rooms/{ROOM}/keys ")) {
            return ("200 OK", json!({"head": 3}));
        }
        let token = head
            .lines()
            .find_map(|l| l.split_once("Bearer ").map(|(_, t)| t.trim()))
            .unwrap();
        let now = crate::store::now_ms() as f64;
        let pk = kiwi_proto::auth::verify_request(token, ROOM, "GET", "/keys", "", now).unwrap();
        let member = self.seats.iter().find(|s| s.pk == pk).unwrap();
        let mut room = self.room.lock().unwrap();
        room.asked += 1;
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

    async fn socket(&self, s: TcpStream) {
        #[allow(clippy::result_large_err)]
        let pick = |_: &Request, mut res: Response| {
            res.headers_mut().insert(
                "Sec-WebSocket-Protocol",
                HeaderValue::from_static(WS_PROTOCOL),
            );
            Ok(res)
        };
        let Ok(mut ws) = tokio_tungstenite::accept_hdr_async(s, pick).await else {
            return;
        };
        let mut frames = self.frames.subscribe();
        self.room.lock().unwrap().sockets += 1;
        loop {
            tokio::select! {
                f = frames.recv() => {
                    let Ok(f) = f else { return };
                    if ws.send(WsMessage::Text(f)).await.is_err() { return }
                }
                m = ws.next() => {
                    let Some(Ok(m)) = m else { return };
                    let WsMessage::Text(t) = m else { continue };
                    let f: Value = serde_json::from_str(&t).unwrap();
                    if f["t"] == "eph" {
                        self.room.lock().unwrap().beacons.push(f);
                    }
                }
            }
        }
    }

    fn rotate(&self, epoch: u64, key: &str) {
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
        let sealed = seal(
            key,
            ROOM,
            &json!({"from": "kit", "text": format!("m{seq}")}),
            false,
        )
        .unwrap();
        let _ = self.frames.send(
            json!({"t": "msg", "seq": seq, "ts": 9, "e": epoch, "iv": sealed.iv, "ct": sealed.ct})
                .to_string(),
        );
    }

    fn asked(&self) -> usize {
        self.room.lock().unwrap().asked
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

    fn home(&self, key: &str) -> tempfile::TempDir {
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

async fn fed(feed: &mut broadcast::Receiver<Value>) -> u64 {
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
