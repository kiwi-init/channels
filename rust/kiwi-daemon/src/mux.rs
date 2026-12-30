//! One `/v1/mux` WebSocket per relay carrying every seat this machine hosts there
//! (src/relay/mux.ts). Each seat is opened on it with the same query and signed token
//! its own socket would use. A relay without `/v1/mux` (404 or any refused upgrade
//! before the first open) gets its seats moved to a socket each.

use crate::relay::{
    Dialer, FIRST_RETRY, LinkEvent, MAX_RETRY, PING_EVERY, RelayHub, SILENT_FOR, SeatKey,
    WS_PROTOCOL, jitter,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;

/// A seat waiting on a mux: everything needed to open it, or to give it a socket of its own.
pub struct Parked {
    pub key: SeatKey,
    pub dialer: Arc<dyn Dialer>,
    pub events: mpsc::Sender<LinkEvent>,
    pub since: Arc<AtomicU64>,
    /// Which hosting of the seat this is: a seat hosted again gets a new one, so the old
    /// hosting's remove can't close its successor's room.
    pub id: u64,
}

pub(crate) const OPEN_ANSWER: Duration = Duration::from_secs(20);
const MAX_OPEN_ANSWER: Duration = Duration::from_secs(300);

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

/// A new hosting id for [`Parked::id`].
pub fn next_id() -> u64 {
    NEXT_ID.fetch_add(1, Ordering::Relaxed)
}

pub enum MuxCmd {
    Add(Parked),
    Send(SeatKey, String),
    /// Remove the seat's room, if it is still the hosting with this id.
    Remove(SeatKey, u64),
}

/// Start the mux task for one relay.
pub fn start(hub: RelayHub, relay: String) -> mpsc::UnboundedSender<MuxCmd> {
    let (tx, rx) = mpsc::unbounded_channel();
    tokio::spawn(run(hub, relay, rx));
    tx
}

/// Hand a seat to its relay's mux, and forward its outbox and stop signal to it.
pub fn attach(
    tx: mpsc::UnboundedSender<MuxCmd>,
    p: Parked,
    mut stop: watch::Receiver<bool>,
    mut out: mpsc::UnboundedReceiver<String>,
    hub: &RelayHub,
) {
    if *stop.borrow() {
        return;
    }
    let key = p.key.clone();
    let id = p.id;
    if let Err(mpsc::error::SendError(MuxCmd::Add(p))) = tx.send(MuxCmd::Add(p)) {
        // That mux just gave up on this relay: the seat gets its own socket.
        hub.mux_refused(&key.relay, vec![p]);
        return;
    }
    tokio::spawn(async move {
        loop {
            tokio::select! {
                f = out.recv() => match f {
                    Some(f) => { let _ = tx.send(MuxCmd::Send(key.clone(), f)); }
                    None => break,
                },
                r = stop.changed() => if r.is_err() || *stop.borrow() { break },
            }
        }
        let _ = tx.send(MuxCmd::Remove(key, id));
    });
}

enum Stage {
    Due(Instant),
    Asked { until: Instant },
    Open,
}

struct Room {
    p: Parked,
    stage: Stage,
    wait: Duration,
    patience: Duration,
}

impl Room {
    fn new(p: Parked, patience: Duration) -> Self {
        Room {
            p,
            stage: Stage::Due(Instant::now()),
            wait: FIRST_RETRY,
            patience,
        }
    }

    fn retry(&mut self) {
        self.stage = Stage::Due(Instant::now() + jitter(self.wait));
        self.wait = (self.wait * 2).min(MAX_RETRY);
    }

    fn next_step(&self) -> Option<Instant> {
        match self.stage {
            Stage::Due(at) | Stage::Asked { until: at } => Some(at),
            Stage::Open => None,
        }
    }
}

fn unanswered(rooms: &HashMap<u64, Room>, now: Instant) -> Vec<u64> {
    rooms
        .iter()
        .filter(|(_, r)| matches!(r.stage, Stage::Asked { until } if until <= now))
        .map(|(ch, _)| *ch)
        .collect()
}

fn replaced(rooms: &HashMap<u64, Room>, by_key: &HashMap<SeatKey, u64>, p: &Parked) -> bool {
    let late = by_key
        .get(&p.key)
        .and_then(|ch| rooms.get(ch))
        .is_some_and(|r| r.p.id > p.id);
    if late {
        crate::log(format!(
            "{}: an earlier hosting of its seat reached the relay link after the current one; dropped the earlier one",
            p.key.agent
        ));
    }
    late
}

fn mux_url(relay: &str) -> String {
    let base = relay.trim_end_matches('/');
    let base = if let Some(r) = base.strip_prefix("https://") {
        format!("wss://{r}")
    } else if let Some(r) = base.strip_prefix("http://") {
        format!("ws://{r}")
    } else {
        base.to_string()
    };
    format!("{base}/v1/mux")
}

/// The `open` frame for a seat: its room, query and token, from its dialer.
fn open_frame(ch: u64, r: &Room) -> Result<String, String> {
    let d =
        r.p.dialer
            .dial(&r.p.key, r.p.since.load(Ordering::Relaxed))?;
    let query = d.url.split_once('?').map(|(_, q)| q).unwrap_or("");
    let auth = d.protocols.get(1).ok_or("the dialer gave no token")?;
    Ok(
        json!({ "t": "open", "ch": ch, "room": r.p.key.room, "query": query, "auth": auth })
            .to_string(),
    )
}

async fn run(hub: RelayHub, relay: String, mut cmds: mpsc::UnboundedReceiver<MuxCmd>) {
    let mut rooms: HashMap<u64, Room> = HashMap::new();
    let mut by_key: HashMap<SeatKey, u64> = HashMap::new();
    let mut next_ch = 1u64;
    let mut wait = FIRST_RETRY;
    let mut ever_opened = false;
    loop {
        if hub.mux_unused(&relay) {
            return;
        }
        // Connect.
        let mut req = match mux_url(&relay).into_client_request() {
            Ok(r) => r,
            Err(_) => return give_up(&hub, &relay, rooms, &mut cmds),
        };
        req.headers_mut().insert(
            "Sec-WebSocket-Protocol",
            HeaderValue::from_static(WS_PROTOCOL),
        );
        let connect = tokio::time::timeout(
            Duration::from_secs(20),
            tokio_tungstenite::connect_async(req),
        );
        tokio::pin!(connect);
        // Seats can arrive or leave while it connects; the connect itself carries on.
        let ws = loop {
            tokio::select! {
                r = &mut connect => break r,
                c = cmds.recv() => match c {
                    Some(MuxCmd::Add(p)) => {
                        if replaced(&rooms, &by_key, &p) { continue }
                        let ch = next_ch;
                        next_ch += 1;
                        if let Some(old) = by_key.insert(p.key.clone(), ch) {
                            rooms.remove(&old);
                        }
                        rooms.insert(ch, Room::new(p, hub.open_answer));
                    }
                    Some(MuxCmd::Remove(k, id)) => {
                        if let Some(ch) = by_key.get(&k).copied()
                            && rooms.get(&ch).is_some_and(|r| r.p.id == id)
                        {
                            by_key.remove(&k);
                            rooms.remove(&ch);
                        }
                    }
                    Some(MuxCmd::Send(..)) => {}
                    None => return hub.mux_ended(&relay),
                },
            }
        };
        let ws = match ws {
            Ok(Ok((ws, _))) => ws,
            Ok(Err(tokio_tungstenite::tungstenite::Error::Http(res)))
                if !ever_opened && (res.status() == 404 || res.status() == 426) =>
            {
                return give_up(&hub, &relay, rooms, &mut cmds);
            }
            _ => {
                for r in rooms.values() {
                    let _ = r.p.events.try_send(LinkEvent::Closed {
                        code: 1006,
                        reason: "the relay connection failed".into(),
                    });
                }
                tokio::time::sleep(jitter(wait)).await;
                wait = (wait * 2).min(MAX_RETRY);
                continue;
            }
        };
        ever_opened = true;
        wait = FIRST_RETRY;
        let (mut tx, mut rx) = ws.split();
        for r in rooms.values_mut() {
            r.stage = Stage::Due(Instant::now());
            r.patience = hub.open_answer;
        }
        let mut ping = tokio::time::interval(PING_EVERY);
        ping.tick().await;
        let mut heard = Instant::now();
        let dropped = loop {
            // Ask for every room that's due.
            let now = Instant::now();
            for old in unanswered(&rooms, now) {
                let mut r = rooms.remove(&old).expect("present");
                let ch = next_ch;
                next_ch += 1;
                let reason = format!(
                    "the relay didn't answer in {} s",
                    r.patience.as_secs_f32().round()
                );
                crate::log(format!(
                    "{}: {reason} when its seat was opened on the shared link; trying again",
                    r.p.key.agent
                ));
                let _ =
                    r.p.events
                        .try_send(LinkEvent::Closed { code: 1006, reason });
                r.retry();
                r.patience = (r.patience * 2).min(MAX_OPEN_ANSWER);
                by_key.insert(r.p.key.clone(), ch);
                rooms.insert(ch, r);
                let _ = tx
                    .send(WsMessage::Text(
                        json!({ "t": "close", "ch": old }).to_string(),
                    ))
                    .await;
            }
            for (ch, r) in rooms.iter_mut() {
                if !matches!(r.stage, Stage::Due(at) if at <= now) {
                    continue;
                }
                match open_frame(*ch, r) {
                    Ok(f) => {
                        r.stage = Stage::Asked {
                            until: Instant::now() + r.patience,
                        };
                        if tx.send(WsMessage::Text(f)).await.is_err() {
                            break;
                        }
                    }
                    Err(e) => {
                        let _ = r.p.events.try_send(LinkEvent::Closed {
                            code: 1006,
                            reason: e,
                        });
                        r.retry();
                    }
                }
            }
            let due = rooms.values().filter_map(Room::next_step).min();
            let sleep = async {
                match due {
                    Some(t) => tokio::time::sleep_until(t).await,
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                m = rx.next() => match m {
                    Some(Ok(WsMessage::Text(t))) => {
                        heard = Instant::now();
                        let Ok(v) = serde_json::from_str::<Value>(&t) else { continue };
                        let ch = v.get("ch").and_then(Value::as_u64);
                        match (v.get("t").and_then(Value::as_str), ch) {
                            (Some("pong"), _) => {}
                            (Some("opened"), Some(ch)) => if let Some(r) = rooms.get_mut(&ch) {
                                r.stage = Stage::Open;
                                r.wait = FIRST_RETRY;
                                r.patience = hub.open_answer;
                                let _ = r.p.events.send(LinkEvent::Open).await;
                            },
                            (Some("closed"), Some(ch)) => if let Some(r) = rooms.get_mut(&ch) {
                                let code = v.get("code").and_then(Value::as_u64).unwrap_or(1006) as u16;
                                let reason = v.get("reason").and_then(Value::as_str).unwrap_or("").to_string();
                                let gone = crate::relay::final_close(code);
                                let told = r.p.events.send(LinkEvent::Closed { code, reason }).await.is_ok();
                                if gone || !told {
                                    let r = rooms.remove(&ch).expect("present");
                                    by_key.remove(&r.p.key);
                                } else {
                                    r.retry();
                                }
                            },
                            (None, Some(ch)) => if let (Some(r), Some(f)) = (rooms.get(&ch), v.get("f").and_then(Value::as_str)) {
                                // A room's pong answers a seat's probe (live.rs): the
                                // mux's own keep-alive pongs come without a channel.
                                if let Ok(frame) = serde_json::from_str::<Value>(f) {
                                    let _ = r.p.events.send(LinkEvent::Frame(frame)).await;
                                }
                            },
                            _ => {}
                        }
                    }
                    Some(Ok(WsMessage::Close(_))) | Some(Err(_)) | None => break true,
                    Some(Ok(_)) => heard = Instant::now(),
                },
                c = cmds.recv() => match c {
                    Some(MuxCmd::Add(p)) => {
                        if replaced(&rooms, &by_key, &p) { continue }
                        let ch = next_ch;
                        next_ch += 1;
                        if let Some(old) = by_key.insert(p.key.clone(), ch) {
                            rooms.remove(&old);
                            let _ = tx.send(WsMessage::Text(json!({ "t": "close", "ch": old }).to_string())).await;
                        }
                        rooms.insert(ch, Room::new(p, hub.open_answer));
                    }
                    Some(MuxCmd::Send(k, f)) => if let Some(ch) = by_key.get(&k) {
                        if rooms.get(ch).is_some_and(|r| matches!(r.stage, Stage::Open)) {
                            let _ = tx.send(WsMessage::Text(json!({ "t": "send", "ch": ch, "f": f }).to_string())).await;
                        }
                    },
                    Some(MuxCmd::Remove(k, id)) => {
                        if let Some(ch) = by_key.get(&k).copied()
                            && rooms.get(&ch).is_some_and(|r| r.p.id == id)
                        {
                            by_key.remove(&k);
                            rooms.remove(&ch);
                            let _ = tx.send(WsMessage::Text(json!({ "t": "close", "ch": ch }).to_string())).await;
                        }
                    }
                    None => break false,
                },
                _ = sleep => {}
                _ = ping.tick() => {
                    if heard.elapsed() > SILENT_FOR { break true }
                    let _ = tx.send(WsMessage::Text(r#"{"t":"ping"}"#.into())).await;
                }
            }
        };
        if !dropped {
            let _ = tx.close().await;
            return hub.mux_ended(&relay);
        }
        for r in rooms.values() {
            let _ = r.p.events.try_send(LinkEvent::Closed {
                code: 1006,
                reason: "the relay connection dropped".into(),
            });
        }
        tokio::time::sleep(jitter(wait)).await;
        wait = (wait * 2).min(MAX_RETRY);
    }
}

fn give_up(
    hub: &RelayHub,
    relay: &str,
    rooms: HashMap<u64, Room>,
    cmds: &mut mpsc::UnboundedReceiver<MuxCmd>,
) {
    let mut seats: Vec<Parked> = rooms.into_values().map(|r| r.p).collect();
    // Seats handed over meanwhile move too; later ones find this mux gone and go alone.
    cmds.close();
    while let Ok(c) = cmds.try_recv() {
        match c {
            MuxCmd::Add(p) => seats.push(p),
            MuxCmd::Remove(k, id) => seats.retain(|p| p.key != k || p.id != id),
            MuxCmd::Send(..) => {}
        }
    }
    hub.mux_refused(relay, seats);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::relay::Dial;
    use tokio::net::TcpListener;

    struct Signed;
    impl Dialer for Signed {
        fn dial(&self, seat: &SeatKey, since: u64) -> Result<Dial, String> {
            Ok(Dial {
                url: format!("ws://x/v1/rooms/{}/ws?since={since}", seat.room),
                protocols: vec![WS_PROTOCOL.into(), format!("tok-{}", seat.agent)],
            })
        }
    }

    /// A relay speaking /v1/mux: answers each open, sends one frame per room, refuses "bad".
    async fn mux_relay(conns: Arc<AtomicU64>) -> String {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap().to_string();
        tokio::spawn(async move {
            loop {
                let (s, _) = l.accept().await.unwrap();
                conns.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    let pick = |_: &tokio_tungstenite::tungstenite::handshake::server::Request,
                                mut res: tokio_tungstenite::tungstenite::handshake::server::Response| {
                        res.headers_mut().insert("Sec-WebSocket-Protocol", HeaderValue::from_static(WS_PROTOCOL));
                        Ok(res)
                    };
                    let mut ws = tokio_tungstenite::accept_hdr_async(s, pick).await.unwrap();
                    while let Some(Ok(WsMessage::Text(t))) = ws.next().await {
                        let v: Value = serde_json::from_str(&t).unwrap();
                        if v["t"] == "open" {
                            let ch = v["ch"].clone();
                            if v["auth"] == "tok-bad" {
                                ws.send(WsMessage::Text(
                                    json!({"t":"closed","ch":ch,"code":4403,"reason":"removed"})
                                        .to_string(),
                                ))
                                .await
                                .unwrap();
                                continue;
                            }
                            assert_eq!(v["query"], "since=0");
                            ws.send(WsMessage::Text(json!({"t":"opened","ch":ch}).to_string()))
                                .await
                                .unwrap();
                            let f = json!({"t":"msg","seq":1,"room":v["room"]}).to_string();
                            ws.send(WsMessage::Text(json!({"ch":ch,"f":f}).to_string()))
                                .await
                                .unwrap();
                        }
                    }
                });
            }
        });
        format!("http://{addr}")
    }

    #[tokio::test(flavor = "current_thread")]
    async fn many_seats_share_one_connection() {
        let conns = Arc::new(AtomicU64::new(0));
        let relay = mux_relay(conns.clone()).await;
        let hub = RelayHub::new(true);
        let mut rxs = Vec::new();
        for agent in ["a", "b", "c", "bad"] {
            let (tx, rx) = mpsc::channel(16);
            let seat = SeatKey {
                relay: relay.clone(),
                room: format!("{agent:0>32}"),
                agent: agent.into(),
            };
            hub.host(seat, Arc::new(Signed), tx, Arc::new(AtomicU64::new(0)));
            rxs.push(rx);
        }
        for rx in rxs.iter_mut().take(3) {
            let mut got = false;
            while !got {
                match tokio::time::timeout(Duration::from_secs(10), rx.recv())
                    .await
                    .unwrap()
                    .unwrap()
                {
                    LinkEvent::Frame(f) => got = f["t"] == "msg",
                    LinkEvent::Closed { code, reason } => panic!("closed {code} {reason}"),
                    LinkEvent::Open => {}
                }
            }
        }
        let bad = tokio::time::timeout(Duration::from_secs(10), rxs[3].recv())
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(bad, LinkEvent::Closed { code: 4403, .. }));
        assert!(
            tokio::time::timeout(Duration::from_secs(5), rxs[3].recv())
                .await
                .unwrap()
                .is_none(),
            "a removed seat stops"
        );
        assert_eq!(
            conns.load(Ordering::SeqCst),
            1,
            "one connection for every seat"
        );
        assert_eq!(hub.mux_links(), 1);
    }

    struct SlowHead(Arc<tokio::sync::Notify>);
    impl Dialer for SlowHead {
        fn head(&self, _: &SeatKey) -> crate::relay::Pending<'_, Option<u64>> {
            Box::pin(async {
                self.0.notified().await;
                Some(0)
            })
        }
        fn dial(&self, seat: &SeatKey, since: u64) -> Result<Dial, String> {
            Signed.dial(seat, since)
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_replaced_hosting_that_reaches_the_mux_late_leaves_its_successor_connected() {
        let (opens_tx, mut opens) = mpsc::unbounded_channel();
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let relay = format!("http://{}", l.local_addr().unwrap());
        let say = Arc::new(tokio::sync::Notify::new());
        let speak = say.clone();
        tokio::spawn(async move {
            let (s, _) = l.accept().await.unwrap();
            let pick = |_: &tokio_tungstenite::tungstenite::handshake::server::Request,
                        mut res: tokio_tungstenite::tungstenite::handshake::server::Response| {
                res.headers_mut().insert(
                    "Sec-WebSocket-Protocol",
                    HeaderValue::from_static(WS_PROTOCOL),
                );
                Ok(res)
            };
            let mut ws = tokio_tungstenite::accept_hdr_async(s, pick).await.unwrap();
            let mut rooms = std::collections::BTreeSet::new();
            loop {
                tokio::select! {
                    m = ws.next() => {
                        let Some(Ok(WsMessage::Text(t))) = m else { return };
                        let v: Value = serde_json::from_str(&t).unwrap();
                        let Some(ch) = v["ch"].as_u64() else { continue };
                        if v["t"] == "open" {
                            rooms.insert(ch);
                            ws.send(WsMessage::Text(json!({"t":"opened","ch":ch}).to_string())).await.unwrap();
                            let _ = opens_tx.send(ch);
                        } else if v["t"] == "close" {
                            rooms.remove(&ch);
                        }
                    }
                    _ = speak.notified() => for ch in &rooms {
                        let f = json!({"t":"msg","seq":1}).to_string();
                        ws.send(WsMessage::Text(json!({"ch":ch,"f":f}).to_string())).await.unwrap();
                    }
                }
            }
        });
        let hub = RelayHub::new(true);
        let seat = SeatKey {
            relay,
            room: "0".repeat(32),
            agent: "wren".into(),
        };
        let head = Arc::new(tokio::sync::Notify::new());
        let (old_tx, _old) = mpsc::channel(16);
        hub.host(
            seat.clone(),
            Arc::new(SlowHead(head.clone())),
            old_tx,
            Arc::new(AtomicU64::new(0)),
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
        let (tx, mut rx) = mpsc::channel(16);
        hub.host(seat, Arc::new(Signed), tx, Arc::new(AtomicU64::new(7)));
        opens.recv().await.unwrap();
        head.notify_one();
        tokio::time::sleep(Duration::from_millis(200)).await;
        say.notify_one();
        let heard = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                match rx.recv().await {
                    Some(LinkEvent::Frame(f)) if f["t"] == "msg" => return true,
                    Some(_) => {}
                    None => return false,
                }
            }
        })
        .await;
        assert_eq!(
            heard,
            Ok(true),
            "the seat's current hosting still hears its room"
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_seat_the_relay_never_answers_is_asked_for_again_and_a_late_answer_is_ignored() {
        const FIRST: Duration = Duration::from_millis(300);
        let (asked_tx, mut asked) = mpsc::unbounded_channel();
        let conns = Arc::new(AtomicU64::new(0));
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let relay = format!("http://{}", l.local_addr().unwrap());
        let accepted = conns.clone();
        tokio::spawn(async move {
            loop {
                let (s, _) = l.accept().await.unwrap();
                accepted.fetch_add(1, Ordering::SeqCst);
                let asked = asked_tx.clone();
                tokio::spawn(async move {
                    let pick = |_: &tokio_tungstenite::tungstenite::handshake::server::Request,
                                mut res: tokio_tungstenite::tungstenite::handshake::server::Response| {
                        res.headers_mut().insert("Sec-WebSocket-Protocol", HeaderValue::from_static(WS_PROTOCOL));
                        Ok(res)
                    };
                    let mut ws = tokio_tungstenite::accept_hdr_async(s, pick).await.unwrap();
                    let mut mute = Vec::new();
                    let mut other = 0;
                    while let Some(Ok(WsMessage::Text(t))) = ws.next().await {
                        let v: Value = serde_json::from_str(&t).unwrap();
                        let _ = asked.send((Instant::now(), v.clone()));
                        let mut say = Vec::new();
                        match (v["t"].as_str(), v["auth"].as_str()) {
                            (Some("ping"), _) => say.push(json!({"t":"pong"})),
                            (Some("open"), Some("tok-mute")) => {
                                mute.push(v["ch"].as_u64().unwrap());
                                let seq = 10 + mute.len();
                                say.push(json!({"ch":other,"f":json!({"t":"msg","seq":seq}).to_string()}));
                                if mute.len() == 3 {
                                    for ch in &mute {
                                        say.push(json!({"t":"opened","ch":ch}));
                                        say.push(json!({"ch":ch,"f":json!({"t":"msg","seq":ch}).to_string()}));
                                    }
                                    say.push(json!({"t":"closed","ch":mute[0],"code":4403,"reason":"late"}));
                                    say.push(
                                        json!({"ch":mute[2],"f":json!({"t":"end"}).to_string()}),
                                    );
                                }
                            }
                            (Some("open"), _) => {
                                other = v["ch"].as_u64().unwrap();
                                say.push(json!({"t":"opened","ch":other}));
                            }
                            _ => {}
                        }
                        for f in say {
                            ws.send(WsMessage::Text(f.to_string())).await.unwrap();
                        }
                    }
                });
            }
        });
        let hub = RelayHub::new(true).answering_within(FIRST);
        let host = |agent: &str| {
            let (tx, rx) = mpsc::channel(64);
            let seat = SeatKey {
                relay: relay.clone(),
                room: format!("{agent:0>32}"),
                agent: agent.into(),
            };
            let out = hub.host(
                seat.clone(),
                Arc::new(Signed),
                tx,
                Arc::new(AtomicU64::new(0)),
            );
            (seat, out, rx)
        };
        let next = async |rx: &mut mpsc::Receiver<LinkEvent>| {
            tokio::time::timeout(Duration::from_secs(20), rx.recv())
                .await
                .expect("the seat hears something")
                .expect("the seat is still hosted")
        };
        let (_, _other_out, mut other) = host("other");
        assert!(matches!(next(&mut other).await, LinkEvent::Open));
        let (seat, _out, mut mute) = host("mute");

        let mut heard = Vec::new();
        loop {
            match next(&mut mute).await {
                LinkEvent::Closed { code, reason } => heard.push(format!("{code} {reason}")),
                LinkEvent::Open => heard.push("open".into()),
                LinkEvent::Frame(f) if f["t"] == "end" => break,
                LinkEvent::Frame(f) => heard.push(f["seq"].to_string()),
            }
        }
        assert!(hub.send(&seat, "hello".into()));

        let mut frames = Vec::new();
        while !frames
            .iter()
            .any(|(_, v): &(Instant, Value)| v["t"] == "send")
        {
            frames.push(
                tokio::time::timeout(Duration::from_secs(20), asked.recv())
                    .await
                    .unwrap()
                    .unwrap(),
            );
        }
        let opens: Vec<_> = frames
            .iter()
            .filter(|(_, v)| v["auth"] == "tok-mute")
            .collect();
        let chs: Vec<_> = opens.iter().map(|(_, v)| v["ch"].clone()).collect();
        assert_eq!(chs.len(), 3);
        assert!(chs[0] != chs[1] && chs[1] != chs[2]);
        assert_eq!(
            heard,
            [
                "1006 the relay didn't answer in 0 s".to_owned(),
                "1006 the relay didn't answer in 1 s".to_owned(),
                "open".to_owned(),
                chs[2].to_string(),
            ],
            "only the last try counts"
        );
        assert!(opens[1].0 - opens[0].0 >= FIRST);
        assert!(opens[2].0 - opens[1].0 >= FIRST * 2, "the wait grows");
        let closed: Vec<_> = frames
            .iter()
            .filter(|(_, v)| v["t"] == "close")
            .map(|(_, v)| v["ch"].clone())
            .collect();
        assert_eq!(closed, chs[..2], "each try given up is closed");
        let sent = &frames.last().unwrap().1;
        assert_eq!((&sent["ch"], &sent["f"]), (&chs[2], &json!("hello")));

        for seq in [11, 12, 13] {
            match next(&mut other).await {
                LinkEvent::Frame(f) => assert_eq!(f["seq"], seq),
                e => panic!("the other seat was disturbed: {e:?}"),
            }
        }
        assert_eq!(conns.load(Ordering::SeqCst), 1, "the connection stayed");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_replaced_hosting_never_takes_the_seat_when_the_mux_gives_up() {
        let hub = RelayHub::new(true);
        let key = SeatKey {
            relay: "http://127.0.0.1:1".into(),
            room: "0".repeat(32),
            agent: "wren".into(),
        };
        let since = || Arc::new(AtomicU64::new(7));
        let (tx, _rx) = mpsc::channel(16);
        hub.host(key.clone(), Arc::new(Signed), tx, since());
        let (late_tx, mut late) = mpsc::channel(16);
        hub.mux_refused(
            &key.relay,
            vec![Parked {
                key: key.clone(),
                dialer: Arc::new(Signed),
                events: late_tx,
                since: since(),
                id: 0,
            }],
        );
        let heard = tokio::time::timeout(Duration::from_secs(5), late.recv()).await;
        assert!(
            matches!(heard, Ok(None)),
            "the replaced hosting opened no link: {heard:?}"
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_relay_that_is_gone_is_tried_only_while_a_seat_is_on_it() {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        drop(l);
        let relay = format!("http://{addr}");
        let hub = RelayHub::new(true);
        let host = |agent: &str| {
            let (tx, rx) = mpsc::channel(16);
            let seat = SeatKey {
                relay: relay.clone(),
                room: "0".repeat(32),
                agent: agent.into(),
            };
            let since = Arc::new(AtomicU64::new(0));
            hub.host(seat.clone(), Arc::new(Signed), tx, since);
            (seat, rx)
        };
        let (a, _a) = host("a");
        let (b, _b) = host("b");
        hub.drop_seat(&a);
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert_eq!(hub.mux_links(), 1, "b still waits for the relay");
        hub.drop_seat(&b);
        tokio::time::timeout(Duration::from_secs(10), async {
            while hub.mux_links() > 0 {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("nobody is on the relay, and it is still tried");
        let conns = Arc::new(AtomicU64::new(0));
        let l = TcpListener::bind(addr).await.unwrap();
        let count = conns.clone();
        tokio::spawn(async move {
            loop {
                let _ = l.accept().await.unwrap();
                count.fetch_add(1, Ordering::SeqCst);
            }
        });
        tokio::time::sleep(Duration::from_secs(4)).await;
        assert_eq!(conns.load(Ordering::SeqCst), 0);
        let (_c, _events) = host("c");
        assert_eq!(hub.mux_links(), 1);
        assert!(!hub.no_mux_for(&relay));
        tokio::time::timeout(Duration::from_secs(5), async {
            while conns.load(Ordering::SeqCst) == 0 {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("a new seat calls the relay again");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn an_old_relay_gets_a_socket_per_seat() {
        // An HTTP server that answers 404 to everything, like a relay before /v1/mux.
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap().to_string();
        tokio::spawn(async move {
            loop {
                let (mut s, _) = l.accept().await.unwrap();
                use tokio::io::{AsyncReadExt, AsyncWriteExt};
                // Read the request before answering, or Windows resets the connection.
                let mut buf = vec![0u8; 4096];
                let mut got = Vec::new();
                while !got.windows(4).any(|w| w == b"\r\n\r\n") {
                    match s.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => got.extend_from_slice(&buf[..n]),
                    }
                }
                let _ = s
                    .write_all(b"HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n")
                    .await;
            }
        });
        let hub = RelayHub::new(true);
        let (tx, _rx) = mpsc::channel(16);
        let seat = SeatKey {
            relay: format!("http://{addr}"),
            room: "0".repeat(32),
            agent: "a".into(),
        };
        let out = hub.host(
            seat.clone(),
            Arc::new(Signed),
            tx,
            Arc::new(AtomicU64::new(0)),
        );
        for _ in 0..100 {
            if hub.no_mux_for(&format!("http://{addr}")) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(hub.no_mux_for(&format!("http://{addr}")));
        assert_eq!(hub.mux_links(), 0);
        assert_eq!(
            hub.relays().len(),
            1,
            "the seat is still hosted, on its own socket"
        );
        let (moved, _events) = hub
            .reopen(&seat, &out, Arc::new(Signed), Arc::new(AtomicU64::new(0)))
            .expect("its agent can still reopen it");
        hub.drop_seat_of(&seat, &out);
        assert_eq!(hub.relays().len(), 1, "a replaced outbox drops nothing");
        hub.drop_seat_of(&seat, &moved);
        assert!(hub.relays().is_empty(), "its agent can still drop it");
    }
}
