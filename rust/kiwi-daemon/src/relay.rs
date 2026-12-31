//! The relay link. One supervisor per relay holds every room this machine sits in,
//! pushes each frame to the agent task that owns the seat (no polling), and
//! reconnects with backoff.
//!
//! Today's relay serves one WebSocket per seat (`/rooms/<room>/ws`, auth signed by the
//! seat's key), so a link opens one socket per seat it hosts, all inside this one
//! process and runtime. When the relay gains a multiplexed endpoint, only [`Dialer`]
//! and [`open_room`] change: agents and the socket server don't see the difference.
//! URLs and auth tokens come from a [`Dialer`], which kiwi-proto implements (it owns
//! the keys and the request signing).

use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;

/// `WS_PROTOCOL` in packages/core: the first subprotocol; the second is the auth token.
pub const WS_PROTOCOL: &str = "channel-one.v1";
/// `CLOSE_REMOVED` and `CLOSE_CLOSED` in packages/core/src/protocol.ts.
pub const CLOSE_REMOVED: u16 = 4403;
pub const CLOSE_CLOSED: u16 = 4410;
pub(crate) const FIRST_RETRY: Duration = Duration::from_millis(500);
pub(crate) const MAX_RETRY: Duration = Duration::from_secs(30);
pub(crate) const PING_EVERY: Duration = Duration::from_secs(25);
pub(crate) const SILENT_FOR: Duration = Duration::from_secs(70);

/// One seat on one relay: which room, as which agent key.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct SeatKey {
    pub relay: String,
    pub room: String,
    pub agent: String,
}

/// Where and how to open a seat's socket. `since` is the last sequence number the
/// seat saw, so the relay replays only what was missed.
pub struct Dial {
    pub url: String,
    pub protocols: Vec<String>,
}

/// A boxed future, for the async parts of `Dialer`.
pub type Pending<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

pub trait Dialer: Send + Sync + 'static {
    fn dial(&self, seat: &SeatKey, since: u64) -> Result<Dial, String>;
    /// The room's head (`GET /`), where a seat that saw nothing yet starts its stream, as
    /// server.ts firstHead does: the log before it is the session's to fetch when it needs it,
    /// not the socket's to replay. None when it can't be had; the seat then starts at 0.
    fn head(&self, _seat: &SeatKey) -> Pending<'_, Option<u64>> {
        Box::pin(async { None })
    }
    fn requested(&self, _seat: &SeatKey) {}
    /// Decrypt a `msg` frame's envelope into the message the seat reads. kiwi-proto
    /// supplies the real one; the default passes the frame through.
    fn open(&self, _seat: &SeatKey, frame: &Value) -> Option<Value> {
        Some(frame.clone())
    }
    fn hear_msg(&self, seat: &SeatKey, frame: &Value) -> Result<Arc<Value>, Unheard> {
        let opened = self.open(seat, frame).map(Arc::new);
        opened.ok_or(Unheard::Never)
    }
    /// Open an `eph` frame (a presence beacon) with the channel's current key: the beacon
    /// without its epoch, and whether its signature checks out. None when it can't.
    fn open_eph(&self, _seat: &SeatKey, _frame: &Value) -> Option<(Value, bool)> {
        None
    }
    fn hear_eph(&self, seat: &SeatKey, frame: &Value) -> Option<Arc<Value>> {
        let (opened, sig_ok) = self.open_eph(seat, frame)?;
        kiwi_core::presence::heard(&opened, sig_ok).map(Arc::new)
    }
    /// This seat's presence beacon with `fields` (`client`, `ts` and the rest), signed by
    /// the seat's key and sealed with the current epoch's: the `eph` frame to send.
    fn seal_eph(
        &self,
        _seat: &SeatKey,
        _fields: &serde_json::Map<String, Value>,
    ) -> Option<String> {
        None
    }
    fn lacks_key(&self, _seat: &SeatKey, _frame: &Value) -> Option<crate::rekey::Lacks> {
        None
    }
    fn refresh_keys(
        &self,
        _seat: &SeatKey,
        _want: crate::rekey::Want,
    ) -> Pending<'_, Result<bool, crate::rekey::NoKeys>> {
        Box::pin(async { Ok(false) })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unheard {
    NotNow,
    Never,
}

/// What a link tells the seat's owner.
#[derive(Debug, Clone)]
pub enum LinkEvent {
    Open,
    Frame(Value),
    Closed { code: u16, reason: String },
}

pub(crate) const LINK_EVENTS: usize = 64;

/// A frame for the relay, sent on the seat's socket.
pub type Outbox = mpsc::UnboundedSender<String>;

struct Hosted {
    id: u64,
    stop: watch::Sender<bool>,
    out: Outbox,
    owner: Outbox,
}

/// Every relay link in the process.
#[derive(Clone)]
pub struct RelayHub {
    seats: Arc<Mutex<HashMap<SeatKey, Hosted>>>,
    /// One `/v1/mux` connection per relay, by relay URL.
    muxes: Arc<Mutex<HashMap<String, mpsc::UnboundedSender<crate::mux::MuxCmd>>>>,
    /// Relays that don't offer `/v1/mux`: their seats get a socket each.
    no_mux: Arc<Mutex<std::collections::HashSet<String>>>,
    use_mux: bool,
    pub(crate) open_answer: Duration,
}

impl Default for RelayHub {
    fn default() -> Self {
        Self::new(true)
    }
}

impl RelayHub {
    /// `use_mux`: put every seat on a relay over one `/v1/mux` connection when the relay
    /// offers it (falling back to a socket per seat when it doesn't).
    pub fn new(use_mux: bool) -> Self {
        RelayHub {
            seats: Arc::default(),
            muxes: Arc::default(),
            no_mux: Arc::default(),
            use_mux,
            open_answer: crate::mux::OPEN_ANSWER,
        }
    }

    #[cfg(test)]
    pub(crate) fn answering_within(mut self, wait: Duration) -> Self {
        self.open_answer = wait;
        self
    }

    pub fn no_mux_for(&self, relay: &str) -> bool {
        self.no_mux.lock().unwrap().contains(relay)
    }

    /// How many `/v1/mux` connections are up or opening.
    pub fn mux_links(&self) -> usize {
        self.muxes.lock().unwrap().len()
    }

    /// The relay has no `/v1/mux`: move its seats to a socket each.
    pub(crate) fn mux_refused(&self, relay: &str, seats: Vec<crate::mux::Parked>) {
        self.no_mux.lock().unwrap().insert(relay.to_string());
        self.muxes.lock().unwrap().remove(relay);
        for p in seats {
            let (stop_tx, stop_rx) = watch::channel(false);
            let (out_tx, out_rx) = mpsc::unbounded_channel();
            {
                let mut hosted = self.seats.lock().unwrap();
                let Some(h) = hosted.get_mut(&p.key).filter(|h| h.id == p.id) else {
                    continue;
                };
                let _ = std::mem::replace(&mut h.stop, stop_tx).send(true);
                h.out = out_tx;
            }
            tokio::spawn(run_seat(
                p.key, p.dialer, p.events, p.since, stop_rx, out_rx,
            ));
        }
    }

    pub(crate) fn mux_ended(&self, relay: &str) {
        self.muxes.lock().unwrap().remove(relay);
    }

    pub(crate) fn mux_unused(&self, relay: &str) -> bool {
        let mut muxes = self.muxes.lock().unwrap();
        let used = self.seats.lock().unwrap().keys().any(|k| k.relay == relay);
        if !used {
            muxes.remove(relay);
        }
        !used
    }

    fn replace(&self, seat: &SeatKey, stop: watch::Sender<bool>, out: Outbox) -> u64 {
        let mut seats = self.seats.lock().unwrap();
        let id = crate::mux::next_id();
        let owner = out.clone();
        if let Some(old) = seats.insert(
            seat.clone(),
            Hosted {
                id,
                stop,
                out,
                owner,
            },
        ) {
            let _ = old.stop.send(true);
        }
        id
    }

    fn host_alone(
        &self,
        seat: SeatKey,
        dialer: Arc<dyn Dialer>,
        events: mpsc::Sender<LinkEvent>,
        since: Arc<std::sync::atomic::AtomicU64>,
    ) -> Outbox {
        let (stop_tx, stop_rx) = watch::channel(false);
        let (out_tx, out_rx) = mpsc::unbounded_channel();
        self.replace(&seat, stop_tx, out_tx.clone());
        tokio::spawn(run_seat(seat, dialer, events, since, stop_rx, out_rx));
        out_tx
    }

    /// Start hosting a seat: frames go to `events`. Returns the seat's outbox.
    /// Hosting the same seat again replaces the old one.
    pub fn host(
        &self,
        seat: SeatKey,
        dialer: Arc<dyn Dialer>,
        events: mpsc::Sender<LinkEvent>,
        since: Arc<std::sync::atomic::AtomicU64>,
    ) -> Outbox {
        if !self.use_mux || self.no_mux.lock().unwrap().contains(&seat.relay) {
            return self.host_alone(seat, dialer, events, since);
        }
        let (stop_tx, stop_rx) = watch::channel(false);
        let (out_tx, out_rx) = mpsc::unbounded_channel();
        let id = self.replace(&seat, stop_tx, out_tx.clone());
        let parked = crate::mux::Parked {
            key: seat.clone(),
            dialer,
            events,
            since,
            id,
        };
        let mut muxes = self.muxes.lock().unwrap();
        let tx = muxes
            .entry(seat.relay.clone())
            .or_insert_with(|| crate::mux::start(self.clone(), seat.relay.clone()))
            .clone();
        drop(muxes);
        let hub = self.clone();
        tokio::spawn(async move {
            start_at_head(&parked.dialer, &parked.key, &parked.since).await;
            crate::mux::attach(tx, parked, stop_rx, out_rx, &hub);
        });
        out_tx
    }

    pub fn drop_seat(&self, seat: &SeatKey) {
        if let Some(h) = self.seats.lock().unwrap().remove(seat) {
            let _ = h.stop.send(true);
        }
    }

    /// Drop a seat only while `out` is still its outbox: an agent that was replaced must not
    /// close the link its successor opened for the same seat.
    pub fn drop_seat_of(&self, seat: &SeatKey, out: &Outbox) {
        let mut seats = self.seats.lock().unwrap();
        if seats.get(seat).is_some_and(|h| h.owner.same_channel(out))
            && let Some(h) = seats.remove(seat)
        {
            let _ = h.stop.send(true);
        }
    }

    pub(crate) fn reopen(
        &self,
        seat: &SeatKey,
        out: &Outbox,
        dialer: Arc<dyn Dialer>,
        since: Arc<std::sync::atomic::AtomicU64>,
    ) -> Option<(Outbox, mpsc::Receiver<LinkEvent>)> {
        let ours = self
            .seats
            .lock()
            .unwrap()
            .get(seat)
            .is_some_and(|h| h.owner.same_channel(out));
        ours.then(|| {
            let (events, link) = mpsc::channel(LINK_EVENTS);
            (self.host(seat.clone(), dialer, events, since), link)
        })
    }

    pub fn send(&self, seat: &SeatKey, frame: String) -> bool {
        self.seats
            .lock()
            .unwrap()
            .get(seat)
            .map(|h| h.out.send(frame).is_ok())
            .unwrap_or(false)
    }

    /// Relays with at least one seat, and how many seats each.
    pub fn relays(&self) -> Vec<(String, usize)> {
        let mut m: HashMap<String, usize> = HashMap::new();
        for k in self.seats.lock().unwrap().keys() {
            *m.entry(k.relay.clone()).or_default() += 1;
        }
        let mut v: Vec<_> = m.into_iter().collect();
        v.sort();
        v
    }

    pub fn stop_all(&self) {
        for (_, h) in self.seats.lock().unwrap().drain() {
            let _ = h.stop.send(true);
        }
        self.muxes.lock().unwrap().clear();
    }
}

/// Close codes after which reconnecting is pointless: the seat was removed or the room closed.
pub fn final_close(code: u16) -> bool {
    matches!(code, CLOSE_REMOVED | CLOSE_CLOSED)
}

/// How long a seat waits for the room's head before streaming from 0.
const HEAD_WAIT: Duration = Duration::from_secs(5);

/// A seat that saw nothing yet (`since` 0) starts at the room's head.
pub(crate) async fn start_at_head(
    dialer: &Arc<dyn Dialer>,
    seat: &SeatKey,
    since: &std::sync::atomic::AtomicU64,
) {
    use std::sync::atomic::Ordering;
    if since.load(Ordering::Relaxed) != 0 {
        return;
    }
    if let Ok(Some(head)) = tokio::time::timeout(HEAD_WAIT, dialer.head(seat)).await {
        let _ = since.compare_exchange(0, head, Ordering::Relaxed, Ordering::Relaxed);
    }
}

pub(crate) async fn run_seat(
    seat: SeatKey,
    dialer: Arc<dyn Dialer>,
    events: mpsc::Sender<LinkEvent>,
    since: Arc<std::sync::atomic::AtomicU64>,
    mut stop: watch::Receiver<bool>,
    mut out: mpsc::UnboundedReceiver<String>,
) {
    let mut wait = FIRST_RETRY;
    tokio::select! {
        _ = start_at_head(&dialer, &seat, &since) => {}
        _ = stop.changed() => return,
    }
    loop {
        if *stop.borrow() {
            return;
        }
        let seen = since.load(std::sync::atomic::Ordering::Relaxed);
        let (code, reason, opened) = match dialer.dial(&seat, seen) {
            Ok(d) => tokio::select! {
                r = open_room(d, &events, &mut out) => r,
                _ = stop.changed() => return,
            },
            Err(e) => (1006, e, false),
        };
        if events
            .send(LinkEvent::Closed { code, reason })
            .await
            .is_err()
            || final_close(code)
        {
            return;
        }
        if opened {
            wait = FIRST_RETRY;
        }
        tokio::select! {
            _ = tokio::time::sleep(jitter(wait)) => {}
            _ = stop.changed() => return,
        }
        wait = (wait * 2).min(MAX_RETRY);
    }
}

pub(crate) fn jitter(d: Duration) -> Duration {
    let mut b = [0u8; 1];
    let _ = getrandom::getrandom(&mut b);
    d + d * u32::from(b[0]) / 1024
}

/// Open one socket and pump it until it closes. Returns (code, reason, opened).
pub(crate) async fn open_room(
    dial: Dial,
    events: &mpsc::Sender<LinkEvent>,
    out: &mut mpsc::UnboundedReceiver<String>,
) -> (u16, String, bool) {
    let mut req = match dial.url.as_str().into_client_request() {
        Ok(r) => r,
        Err(e) => return (1006, e.to_string(), false),
    };
    if !dial.protocols.is_empty() {
        if let Ok(v) = HeaderValue::from_str(&dial.protocols.join(", ")) {
            req.headers_mut().insert("Sec-WebSocket-Protocol", v);
        }
    }
    let (ws, _) = match tokio::time::timeout(
        Duration::from_secs(20),
        tokio_tungstenite::connect_async(req),
    )
    .await
    {
        Ok(Ok(x)) => x,
        Ok(Err(e)) => return (1006, e.to_string(), false),
        Err(_) => return (1006, "no answer in 20 s".into(), false),
    };
    if events.send(LinkEvent::Open).await.is_err() {
        return (1000, "seat dropped".into(), true);
    }
    let (mut tx, mut rx) = ws.split();
    let mut ping = tokio::time::interval(PING_EVERY);
    ping.tick().await;
    let mut heard = tokio::time::Instant::now();
    // Pongs owed to this loop's own keep-alive pings: those stay here. Any other pong
    // answers a seat's probe (live.rs), and the relay answers pings in order.
    let mut kept = 0u32;
    loop {
        tokio::select! {
            m = rx.next() => match m {
                Some(Ok(WsMessage::Text(t))) => {
                    heard = tokio::time::Instant::now();
                    let Ok(v) = serde_json::from_str::<Value>(&t) else { continue };
                    if v.get("t").and_then(Value::as_str) == Some("pong") && kept > 0 {
                        kept -= 1;
                        continue;
                    }
                    if events.send(LinkEvent::Frame(v)).await.is_err() { return (1000, "seat dropped".into(), true) }
                }
                Some(Ok(WsMessage::Close(c))) => {
                    return c.map(|c| (u16::from(c.code), c.reason.to_string(), true)).unwrap_or((1005, String::new(), true));
                }
                Some(Ok(_)) => heard = tokio::time::Instant::now(),
                Some(Err(e)) => return (1006, e.to_string(), true),
                None => return (1006, "closed".into(), true),
            },
            f = out.recv() => match f {
                Some(f) => if tx.send(WsMessage::Text(f)).await.is_err() { return (1006, "send failed".into(), true) },
                None => return (1000, "seat dropped".into(), true),
            },
            _ = ping.tick() => {
                if heard.elapsed() > SILENT_FOR { return (4001, "silent".into(), true) }
                if tx.send(WsMessage::Text(crate::live::PING.into())).await.is_ok() {
                    kept += 1;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
    use tokio::net::TcpListener;

    struct Local(String, Arc<AtomicUsize>);
    impl Dialer for Local {
        fn dial(&self, seat: &SeatKey, since: u64) -> Result<Dial, String> {
            self.1.fetch_add(1, Ordering::SeqCst);
            Ok(Dial {
                url: format!("ws://{}/rooms/{}/ws?after={since}", self.0, seat.room),
                protocols: vec![WS_PROTOCOL.into(), "tok".into()],
            })
        }
    }

    /// A relay that sends one frame per connection, echoes, then drops the socket.
    #[tokio::test(flavor = "current_thread")]
    async fn pushes_frames_and_reconnects() {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap().to_string();
        tokio::spawn(async move {
            let mut n = 0u64;
            loop {
                let (s, _) = l.accept().await.unwrap();
                n += 1;
                // Like the relay, answer with the kiwi subprotocol.
                let pick = |_: &tokio_tungstenite::tungstenite::handshake::server::Request, mut res: tokio_tungstenite::tungstenite::handshake::server::Response| {
                    res.headers_mut().insert("Sec-WebSocket-Protocol", HeaderValue::from_static(WS_PROTOCOL));
                    Ok(res)
                };
                let mut ws = tokio_tungstenite::accept_hdr_async(s, pick).await.unwrap();
                ws.send(WsMessage::Text(format!(r#"{{"t":"msg","seq":{n}}}"#)))
                    .await
                    .unwrap();
                if let Some(Ok(WsMessage::Text(t))) = ws.next().await {
                    ws.send(WsMessage::Text(format!(r#"{{"t":"echo","got":{t}}}"#)))
                        .await
                        .unwrap();
                }
                drop(ws);
            }
        });
        let hub = RelayHub::new(false);
        let dials = Arc::new(AtomicUsize::new(0));
        let (tx, mut rx) = mpsc::channel(16);
        let seat = SeatKey {
            relay: addr.clone(),
            room: "r1".into(),
            agent: "wren".into(),
        };
        let out = hub.host(
            seat.clone(),
            Arc::new(Local(addr.clone(), dials.clone())),
            tx.clone(),
            Arc::new(AtomicU64::new(0)),
        );
        let mut msgs = 0;
        let mut opens = 0;
        while msgs < 2 {
            match tokio::time::timeout(Duration::from_secs(10), rx.recv())
                .await
                .unwrap()
                .unwrap()
            {
                LinkEvent::Open => {
                    opens += 1;
                    out.send(r#"{"t":"hi"}"#.into()).unwrap();
                }
                LinkEvent::Frame(v) if v["t"] == "msg" => msgs += 1,
                _ => {}
            }
        }
        assert!(
            opens >= 2 && dials.load(Ordering::SeqCst) >= 2,
            "reconnected after the drop"
        );
        assert_eq!(hub.relays().len(), 1);
        // A replacement hosts the seat again: the old outbox can no longer drop it.
        let out2 = hub.host(
            seat.clone(),
            Arc::new(Local(addr, dials.clone())),
            tx,
            Arc::new(AtomicU64::new(0)),
        );
        hub.drop_seat_of(&seat, &out);
        assert_eq!(
            hub.relays().len(),
            1,
            "the replaced agent left the new link alone"
        );
        hub.drop_seat_of(&seat, &out2);
        assert!(hub.relays().is_empty());
    }
}

/// Pick ring as rustls's provider for this process (wss:// relays), once. rustls now prefers
/// aws-lc-rs (post-quantum key exchange), but that needs cmake and a C toolchain on every
/// target, Windows included; ring builds everywhere we ship.
#[allow(deprecated)]
pub fn tls_provider() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

#[cfg(test)]
mod tls_tests {
    /// A wss:// relay needs a TLS crypto provider compiled in: tokio-tungstenite builds its
    /// config with `ClientConfig::builder()`, which panics on the first dial without one.
    #[test]
    #[allow(deprecated)]
    fn wss_dials_have_a_crypto_provider() {
        super::tls_provider();
        let _ = rustls::ClientConfig::builder();
    }
}
