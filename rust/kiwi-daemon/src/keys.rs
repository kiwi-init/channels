//! The relay keys from kiwi-proto, as the daemon's [`Dialer`]: a seat's socket is signed
//! by the agent's own key (`identities/<room>/<agent>.json`), and its messages open with
//! the channel key for their epoch (`config.json` `channels.*.keys`), exactly as the
//! TypeScript client does.

use crate::rekey::{Lacks, NoKeys, Want};
use crate::relay::{Dial, Dialer, SeatKey, Unheard, WS_PROTOCOL};
use crate::settings::Settings;
use kiwi_proto::Identity;
use serde_json::{Map, Value};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

pub struct ProtoKeys {
    pub home: PathBuf,
}

pub(crate) fn pk_in(path: &Path) -> Option<String> {
    let key: Value = serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()?;
    key.get("pk")?.as_str().map(str::to_owned)
}

pub(crate) fn saved_pk(home: &Path, room: &str, name: &str) -> Option<String> {
    let dir = home.join("identities");
    let file = format!("{}.json", safe(name));
    pk_in(&dir.join(safe(room)).join(&file)).or_else(|| pk_in(&dir.join(&file)))
}

const SETTLED: Duration = Duration::from_secs(2);

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct Stamp {
    len: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    node: (u64, u64, i64, i64),
}

impl Stamp {
    pub(crate) fn of(m: &std::fs::Metadata) -> Stamp {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        Stamp {
            len: m.len(),
            modified: m.modified().ok(),
            #[cfg(unix)]
            node: (m.dev(), m.ino(), m.ctime(), m.ctime_nsec()),
        }
    }

    pub(crate) fn settled_by(&self, read_at: SystemTime) -> bool {
        self.modified
            .and_then(|t| read_at.duration_since(t).ok())
            .is_some_and(|age| age >= SETTLED)
    }
}

struct Kept<T> {
    stamp: Stamp,
    settled: bool,
    value: Option<T>,
}

type Files<T> = Mutex<HashMap<PathBuf, Kept<T>>>;

#[derive(Clone, PartialEq, Eq, Hash)]
pub(crate) struct Sealed {
    key: String,
    room: String,
    iv: String,
    ct: String,
    envelope: Option<String>,
}

impl Sealed {
    fn of(frame: &Value, room: &str, key: &str) -> Option<Sealed> {
        let said = |k: &str| frame.get(k).and_then(Value::as_str).map(str::to_owned);
        Some(Sealed {
            key: key.to_owned(),
            room: room.to_owned(),
            iv: said("iv")?,
            ct: said("ct")?,
            envelope: None,
        })
    }
}

#[derive(Default)]
pub(crate) struct Opened {
    known: HashMap<Arc<Sealed>, Arc<Value>>,
    order: VecDeque<(Instant, Arc<Sealed>)>,
    bytes: usize,
    closed: bool,
}

const SHARED_KEPT: usize = 1_024;
const SHARED_BYTES: usize = 8 * 1024 * 1024;
pub(crate) const SHARED_FOR: Duration = Duration::from_secs(10);

impl Opened {
    fn drop_oldest(&mut self) {
        if let Some((_, oldest)) = self.order.pop_front() {
            self.known.remove(&oldest);
            self.bytes -= oldest.ct.len();
        }
    }

    pub(crate) fn close(&mut self) {
        *self = Opened {
            closed: true,
            ..Opened::default()
        };
    }

    pub(crate) fn sweep(&mut self, now: Instant) -> Option<Duration> {
        loop {
            let (since, _) = self.order.front()?;
            let left = SHARED_FOR.saturating_sub(now.duration_since(*since));
            if !left.is_zero() {
                return Some(left);
            }
            self.drop_oldest();
        }
    }

    fn find(&mut self, sealed: &Sealed, now: Instant) -> Option<Arc<Value>> {
        self.sweep(now);
        self.known.get(sealed).cloned()
    }

    #[cfg(test)]
    pub(crate) fn keep_for_test(&mut self, ct: &str, opened: &Arc<Value>, now: Instant) {
        let frame = serde_json::json!({ "iv": "", "ct": ct });
        self.keep(Sealed::of(&frame, "r", "k").unwrap(), opened, now);
    }

    fn keep(&mut self, sealed: Sealed, opened: &Arc<Value>, now: Instant) {
        let more = sealed.ct.len();
        if self.closed || more > SHARED_BYTES || self.known.contains_key(&sealed) {
            return;
        }
        self.sweep(now);
        while self.order.len() >= SHARED_KEPT || self.bytes + more > SHARED_BYTES {
            self.drop_oldest();
        }
        let sealed = Arc::new(sealed);
        self.bytes += more;
        self.order.push_back((now, sealed.clone()));
        self.known.insert(sealed, opened.clone());
    }
}

fn once(
    settings: &Settings,
    sealed: Sealed,
    open: impl FnOnce() -> Option<Value>,
) -> Option<Arc<Value>> {
    if let Some(opened) = settings.opened().find(&sealed, Instant::now()) {
        return Some(opened);
    }
    let opened = Arc::new(open()?);
    settings.opened().keep(sealed, &opened, Instant::now());
    Some(opened)
}

fn identities() -> &'static Files<Identity> {
    static FILES: OnceLock<Files<Identity>> = OnceLock::new();
    FILES.get_or_init(Default::default)
}

fn kept<T: Clone>(
    files: &Files<T>,
    path: &Path,
    parse: impl FnOnce(&str) -> Option<T>,
) -> Option<T> {
    kept_read(files, path, read_file, parse)
}

fn read_file(path: &Path) -> std::io::Result<String> {
    std::fs::read_to_string(path)
}

fn kept_read<T: Clone>(
    files: &Files<T>,
    path: &Path,
    read: impl FnOnce(&Path) -> std::io::Result<String>,
    parse: impl FnOnce(&str) -> Option<T>,
) -> Option<T> {
    let held = || files.lock().unwrap_or_else(|p| p.into_inner());
    let read_at = SystemTime::now();
    let Ok(meta) = std::fs::metadata(path) else {
        held().remove(path);
        return None;
    };
    let stamp = Stamp::of(&meta);
    if let Some(k) = held().get(path).filter(|k| k.settled && k.stamp == stamp) {
        return k.value.clone();
    }
    let Ok(text) = read(path) else {
        held().remove(path);
        return None;
    };
    let value = parse(&text);
    held().insert(
        path.to_owned(),
        Kept {
            stamp,
            settled: stamp.settled_by(read_at),
            value: value.clone(),
        },
    );
    value
}

/// `safe` in src/config/paths.ts: anything but `[a-z0-9_.-]` becomes `~<hex>~`.
pub fn safe(s: &str) -> String {
    s.chars()
        .map(|c| {
            if c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '_' | '.' | '-') {
                c.to_string()
            } else {
                format!("~{:x}~", c as u32)
            }
        })
        .collect()
}

impl ProtoKeys {
    /// The agent's key for a room, where `loadIdentity` keeps it (or the older shared place).
    pub fn identity(&self, room: &str, agent: &str) -> Option<Identity> {
        let named = |t: &str| {
            serde_json::from_str(t)
                .ok()
                .filter(|id: &Identity| id.name == agent)
        };
        kept(identities(), &self.identity_file(room, agent)?, named)
    }

    /// The file `identity` reads, also when what it holds can't be used.
    pub fn identity_file(&self, room: &str, agent: &str) -> Option<PathBuf> {
        let dir = self.home.join("identities");
        let file = format!("{}.json", safe(agent));
        [dir.join(safe(room)).join(&file), dir.join(&file)]
            .into_iter()
            .find(|p| p.symlink_metadata().is_ok())
    }

    /// The room's channel from config.json.
    fn channel(&self, room: &str) -> Option<Arc<Map<String, Value>>> {
        self.settings()?.room(room).cloned()
    }

    fn settings(&self) -> Option<Arc<Settings>> {
        crate::settings::read(&self.home)
    }
}

fn epoch_of(ch: &Map<String, Value>) -> u64 {
    ch.get("epoch").and_then(Value::as_u64).unwrap_or(0)
}

fn key_in<'a>(settings: &'a Settings, room: &str, epoch: Option<u64>) -> Option<&'a str> {
    let ch = settings.room(room)?;
    let epoch = epoch.unwrap_or_else(|| epoch_of(ch));
    ch.get("keys")?.get(epoch.to_string())?.as_str()
}

fn epoch_said(frame: &Value) -> Option<u64> {
    frame.get("e").and_then(Value::as_u64)
}

const ENVELOPE: [&str; 4] = ["seq", "ts", "e", "occ"];

fn open_msg(key: &str, room: &str, frame: &Value) -> Option<Value> {
    let (iv, ct) = (frame.get("iv")?.as_str()?, frame.get("ct")?.as_str()?);
    let mut m = match kiwi_proto::crypto::open(key, room, iv, ct)? {
        Value::Object(m) => m,
        other => Map::from_iter([("payload".to_string(), other)]),
    };
    for k in ENVELOPE {
        if let Some(v) = frame.get(k) {
            m.insert(k.into(), v.clone());
        }
    }
    Some(Value::Object(m))
}

fn open_notice(key: &str, room: &str, frame: &Value) -> Option<(Value, bool)> {
    let (iv, ct) = (frame.get("iv")?.as_str()?, frame.get("ct")?.as_str()?);
    let p = kiwi_proto::crypto::open_sent(key, room, iv, ct)?.without("e");
    let ok = p.value.is_object() && p.verify();
    p.value.is_object().then_some((p.value, ok))
}

fn holds(ch: &Map<String, Value>, epoch: u64) -> bool {
    ch.get("keys")
        .and_then(|k| k.get(epoch.to_string()))
        .is_some_and(Value::is_string)
}

/// `ws(s)://<relay>/v1/rooms/<room>/ws?since=N`.
pub fn room_url(relay: &str, room: &str, query: &str) -> String {
    let base = relay.trim_end_matches('/');
    let base = base
        .strip_prefix("https://")
        .map(|r| format!("wss://{r}"))
        .or_else(|| base.strip_prefix("http://").map(|r| format!("ws://{r}")))
        .unwrap_or_else(|| base.to_string());
    format!("{base}/v1/rooms/{room}/ws?{query}")
}

impl Dialer for ProtoKeys {
    fn head(&self, seat: &SeatKey) -> crate::relay::Pending<'_, Option<u64>> {
        let access = self.channel(&seat.room).and_then(|ch| {
            let id = self.identity(&seat.room, &seat.agent)?;
            crate::session::history::Access::from_channel(&ch, id)
        });
        Box::pin(async move {
            let head = crate::session::info::head(&access?).await.ok()?;
            u64::try_from(head).ok().filter(|h| *h > 0)
        })
    }

    fn requested(&self, seat: &SeatKey) {
        crate::admitter::watch_room(&self.home, &seat.relay, &seat.room, 0);
    }

    fn dial(&self, seat: &SeatKey, since: u64) -> Result<Dial, String> {
        let id = self
            .identity(&seat.room, &seat.agent)
            .ok_or_else(|| format!("no local key for {} in this room", seat.agent))?;
        let query = kiwi_core::wire::speaking_query(&format!("since={since}"));
        let token = kiwi_proto::auth::sign_request(
            &id,
            &seat.room,
            "GET",
            &format!("/ws?{query}"),
            "",
            crate::store::now_ms() as u64,
        )
        .ok_or("couldn't sign the request")?;
        Ok(Dial {
            url: room_url(&seat.relay, &seat.room, &query),
            protocols: vec![WS_PROTOCOL.into(), token],
        })
    }

    /// `{seq, ts, e, ...payload}`, or None for an envelope this seat can't open.
    fn open(&self, seat: &SeatKey, frame: &Value) -> Option<Value> {
        let settings = self.settings()?;
        let key = key_in(&settings, &seat.room, epoch_said(frame))?;
        open_msg(key, &seat.room, frame)
    }

    fn hear_msg(&self, seat: &SeatKey, frame: &Value) -> Result<Arc<Value>, Unheard> {
        let settings = self.settings().ok_or(Unheard::NotNow)?;
        let heard = || {
            let key = key_in(&settings, &seat.room, epoch_said(frame))?;
            let envelope: Vec<(&str, &Value)> = ENVELOPE
                .iter()
                .filter_map(|k| Some((*k, frame.get(k)?)))
                .collect();
            let sealed = Sealed {
                envelope: Some(serde_json::to_string(&envelope).ok()?),
                ..Sealed::of(frame, &seat.room, key)?
            };
            once(&settings, sealed, || open_msg(key, &seat.room, frame))
        };
        heard().ok_or(Unheard::Never)
    }

    /// live.ts presenceIn: opened with the key of the channel's current epoch.
    fn open_eph(&self, seat: &SeatKey, frame: &Value) -> Option<(Value, bool)> {
        let settings = self.settings()?;
        open_notice(key_in(&settings, &seat.room, None)?, &seat.room, frame)
    }

    fn hear_eph(&self, seat: &SeatKey, frame: &Value) -> Option<Arc<Value>> {
        let settings = self.settings()?;
        let key = key_in(&settings, &seat.room, None)?;
        once(&settings, Sealed::of(frame, &seat.room, key)?, || {
            let (opened, sig_ok) = open_notice(key, &seat.room, frame)?;
            kiwi_core::presence::heard(&opened, sig_ok)
        })
    }

    /// live.ts presenceOn: `{v, type: "presence", from, ops, ts, ...fields}` signed, then
    /// sealed with its epoch `e`.
    fn seal_eph(&self, seat: &SeatKey, fields: &Map<String, Value>) -> Option<String> {
        let id = self.identity(&seat.room, &seat.agent)?;
        let ch = self.channel(&seat.room)?;
        let epoch = ch.get("epoch").and_then(Value::as_u64).unwrap_or(0);
        let key = ch.get("keys")?.get(epoch.to_string())?.as_str()?;
        let mut p = Map::new();
        p.insert(
            "v".into(),
            Value::from(kiwi_proto::message::PROTOCOL_VERSION),
        );
        p.insert("type".into(), "presence".into());
        p.insert("from".into(), id.name.clone().into());
        p.insert(
            "ops".into(),
            Value::from(kiwi_core::wire::EVENT_OPS_VERSION),
        );
        for (k, v) in fields {
            p.insert(k.clone(), v.clone());
        }
        let mut full = id.sign(&p)?;
        full.insert("e".into(), Value::from(epoch));
        let sealed = kiwi_proto::crypto::seal(key, &seat.room, &Value::Object(full), false)?;
        Some(serde_json::json!({ "t": "eph", "iv": sealed.iv, "ct": sealed.ct }).to_string())
    }

    fn lacks_key(&self, seat: &SeatKey, frame: &Value) -> Option<Lacks> {
        let said = epoch_said(frame);
        let Some(settings) = self.settings() else {
            return Some(Lacks::Settings(said.unwrap_or(0)));
        };
        let ch = settings.room(&seat.room);
        let epoch = said.unwrap_or_else(|| ch.map_or(0, |ch| epoch_of(ch)));
        (!ch.is_some_and(|ch| holds(ch, epoch))).then_some(Lacks::Key(epoch))
    }

    fn refresh_keys(
        &self,
        seat: &SeatKey,
        want: Want,
    ) -> crate::relay::Pending<'_, Result<bool, NoKeys>> {
        let seat = seat.clone();
        let asked = tokio::time::Instant::now();
        let before = self.channel(&seat.room).as_deref().map(epoch_of);
        Box::pin(async move {
            let last = crate::rekey::last_fetch(&self.home, &seat.room);
            let mut last = last.lock().await;
            let ch = self.channel(&seat.room).ok_or_else(|| {
                NoKeys::Failed("config.json has no channel for this room".to_string())
            })?;
            let saved = match want {
                Want::Epoch(e) => epoch_of(&ch) >= e && holds(&ch, e),
                Want::Newest => last.is_some_and(|started| started >= asked),
            };
            if !saved {
                let started = tokio::time::Instant::now();
                let mut access = self
                    .identity(&seat.room, &seat.agent)
                    .and_then(|id| crate::session::history::Access::from_channel(&ch, id))
                    .ok_or_else(|| {
                        NoKeys::Failed(format!("no local key for {} in this room", seat.agent))
                    })?;
                let fetched = tokio::time::timeout(
                    crate::rekey::FETCH_WAIT,
                    access.refresh_keys(crate::store::now_ms()),
                )
                .await
                .map_err(|_| NoKeys::Failed("the relay took too long to answer".to_string()))?;
                if fetched? {
                    let (home, room) = (self.home.clone(), seat.room.clone());
                    crate::codex_queue::on_blocking_pool(move || {
                        crate::session::join::keep_keys(&home, &room, access.epoch, &access.keys)
                    })
                    .await
                    .and_then(|kept| kept)
                    .map_err(NoKeys::Failed)?;
                }
                *last = Some(started);
            }
            Ok(self.channel(&seat.room).as_deref().map(epoch_of) != before)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn signs_with_the_seat_key_and_opens_with_the_epoch_key() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let room = "ab".repeat(16);
        let id = Identity::generate("Quick Wren");
        let dir = h.join("identities").join(safe(&room));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join(format!("{}.json", safe("Quick Wren"))),
            serde_json::to_string(&id).unwrap(),
        )
        .unwrap();
        let (k0, k1) = (
            kiwi_proto::crypto::new_channel_key(),
            kiwi_proto::crypto::new_channel_key(),
        );
        std::fs::write(
            h.join("config.json"),
            json!({"channels": {"main": {"roomId": room, "epoch": 1, "keys": {"0": k0, "1": k1}}}})
                .to_string(),
        )
        .unwrap();

        let keys = ProtoKeys { home: h.to_owned() };
        let seat = SeatKey {
            relay: "https://relay.example".into(),
            room: room.clone(),
            agent: "Quick Wren".into(),
        };
        let d = keys.dial(&seat, 7).unwrap();
        assert_eq!(
            d.url,
            format!("wss://relay.example/v1/rooms/{room}/ws?since=7&ops=37")
        );
        let pk = kiwi_proto::auth::verify_request(
            &d.protocols[1],
            &room,
            "GET",
            "/ws?since=7&ops=37",
            "",
            crate::store::now_ms() as f64,
        );
        assert_eq!(pk.as_deref(), Some(id.pk.as_str()));

        let sealed =
            kiwi_proto::crypto::seal(&k0, &room, &json!({"from": "x", "text": "hi"}), false)
                .unwrap();
        let m = keys
            .open(
                &seat,
                &json!({"t": "msg", "seq": 3, "ts": 9, "e": 0, "iv": sealed.iv, "ct": sealed.ct}),
            )
            .unwrap();
        assert_eq!(
            (m["text"].clone(), m["seq"].clone(), m["e"].clone()),
            (json!("hi"), json!(3), json!(0))
        );
        // Another room's key doesn't open it.
        let other =
            kiwi_proto::crypto::seal(&k1, "cd".repeat(16).as_str(), &json!({"text": "no"}), false)
                .unwrap();
        assert!(
            keys.open(
                &seat,
                &json!({"seq": 4, "e": 1, "iv": other.iv, "ct": other.ct})
            )
            .is_none()
        );
        assert_eq!(safe("Quick Wren"), "~51~uick~20~~57~ren");
    }

    struct Seated {
        _dir: tempfile::TempDir,
        home: PathBuf,
        room: String,
        seat: SeatKey,
        id_path: PathBuf,
    }

    fn config(room: &str, epoch: u64, keys: Value, pad: usize) -> String {
        let pad: Map<String, Value> = (0..pad)
            .map(|i| {
                (
                    format!("/work/project-{i}"),
                    json!({"alias": "main", "as": format!("seat-{i}"), "harness": "claude", "at": i}),
                )
            })
            .collect();
        json!({"channels": {"main": {"roomId": room, "epoch": epoch, "keys": keys}}, "pad": pad})
            .to_string()
    }

    fn seated(key: &str, pad: usize) -> Seated {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().to_owned();
        let room = "ab".repeat(16);
        let id = Identity::generate("wren");
        let id_dir = home.join("identities").join(safe(&room));
        std::fs::create_dir_all(&id_dir).unwrap();
        let id_path = id_dir.join("wren.json");
        crate::paths::write_private(&id_path, serde_json::to_string(&id).unwrap().as_bytes())
            .unwrap();
        crate::paths::write_private(
            &home.join("config.json"),
            config(&room, 0, json!({"0": key}), pad).as_bytes(),
        )
        .unwrap();
        let seat = SeatKey {
            relay: "https://relay.example".into(),
            room: room.clone(),
            agent: "wren".into(),
        };
        Seated {
            _dir: dir,
            home,
            room,
            seat,
            id_path,
        }
    }

    fn age(p: &Path) {
        let past = std::time::SystemTime::now() - std::time::Duration::from_secs(60);
        std::fs::File::options()
            .write(true)
            .open(p)
            .unwrap()
            .set_modified(past)
            .unwrap();
    }

    fn eph(key: &str, room: &str) -> Value {
        let s = kiwi_proto::crypto::seal(
            key,
            room,
            &json!({"type": "presence", "from": "kit"}),
            false,
        )
        .unwrap();
        json!({"t": "eph", "iv": s.iv, "ct": s.ct})
    }

    #[cfg(target_os = "linux")]
    fn thread_rchar() -> u64 {
        std::fs::read_to_string("/proc/thread-self/io")
            .unwrap()
            .lines()
            .find_map(|l| l.strip_prefix("rchar:"))
            .and_then(|v| v.trim().parse().ok())
            .unwrap()
    }

    #[test]
    fn seats_of_one_channel_share_a_notice_and_another_key_or_room_does_not() {
        let k0 = kiwi_proto::crypto::new_channel_key();
        let k1 = kiwi_proto::crypto::new_channel_key();
        let (s, other) = (seated(&k0, 0), seated(&k1, 0));
        let keys = |home: &Path| ProtoKeys {
            home: home.to_owned(),
        };
        let mine = keys(&s.home);
        let frame = eph(&k0, &s.room);
        let first = mine.hear_eph(&s.seat, &frame).unwrap();
        assert_eq!(first["from"], "kit");
        assert_eq!(first["sigOk"], false);
        let mut neighbour = s.seat.clone();
        neighbour.agent = "kit".into();
        let second = mine.hear_eph(&neighbour, &frame).unwrap();
        assert!(Arc::ptr_eq(&first, &second));
        let again = mine.hear_eph(&s.seat, &eph(&k0, &s.room)).unwrap();
        assert!(!Arc::ptr_eq(&first, &again));
        assert!(keys(&other.home).hear_eph(&other.seat, &frame).is_none());
    }

    #[test]
    fn what_one_room_shares_is_not_heard_in_another_room_with_the_same_key() {
        let k0 = kiwi_proto::crypto::new_channel_key();
        let s = seated(&k0, 0);
        let mut elsewhere = s.seat.clone();
        elsewhere.room = "cd".repeat(16);
        let both = json!({ "channels": {
            "main": { "roomId": s.room, "epoch": 0, "keys": { "0": k0 } },
            "side": { "roomId": elsewhere.room, "epoch": 0, "keys": { "0": k0 } },
        } });
        std::fs::write(s.home.join("config.json"), both.to_string()).unwrap();
        let keys = ProtoKeys {
            home: s.home.clone(),
        };
        let theirs = eph(&k0, &elsewhere.room);
        assert!(keys.hear_eph(&elsewhere, &theirs).is_some());
        let frame = eph(&k0, &s.room);
        assert!(keys.hear_eph(&s.seat, &frame).is_some());
        assert!(keys.hear_eph(&elsewhere, &frame).is_none());
        let message = msg(&k0, &s.room);
        assert!(keys.hear_msg(&s.seat, &message).is_ok());
        assert_eq!(keys.hear_msg(&elsewhere, &message), Err(Unheard::Never));
    }

    fn msg(key: &str, room: &str) -> Value {
        let s = kiwi_proto::crypto::seal(key, room, &json!({ "text": "hello" }), false).unwrap();
        json!({ "t": "msg", "seq": 7, "ts": 5, "iv": s.iv, "ct": s.ct })
    }

    #[test]
    fn the_key_that_changes_between_two_reads_opens_only_for_who_has_it() {
        let k0 = kiwi_proto::crypto::new_channel_key();
        let k1 = kiwi_proto::crypto::new_channel_key();
        let s = seated(&k0, 0);
        let keys = ProtoKeys {
            home: s.home.clone(),
        };
        let with = |key: &str| config(&s.room, 0, json!({ "0": key }), 0);
        let turns = vec![with(&k0), with(&k1), with(&k0)];
        crate::settings::texts_in_turn(&s.home, turns.clone());
        let notice = eph(&k1, &s.room);
        assert!(keys.hear_eph(&s.seat, &notice).is_none());
        assert!(keys.hear_eph(&s.seat, &notice).is_some());
        assert!(keys.hear_eph(&s.seat, &notice).is_none());
        crate::settings::texts_in_turn(&s.home, turns);
        let message = msg(&k1, &s.room);
        assert!(keys.hear_msg(&s.seat, &message).is_err());
        assert!(keys.hear_msg(&s.seat, &message).is_ok());
        assert!(keys.hear_msg(&s.seat, &message).is_err());
    }

    #[test]
    fn a_missing_field_and_an_empty_one_are_not_the_same_message() {
        let k0 = kiwi_proto::crypto::new_channel_key();
        let s = seated(&k0, 0);
        let keys = ProtoKeys {
            home: s.home.clone(),
        };
        let said = json!({ "text": "hello", "occ": "said" });
        let sealed = kiwi_proto::crypto::seal(&k0, &s.room, &said, false).unwrap();
        let without =
            json!({ "t": "msg", "seq": 7, "ts": 5, "e": 0, "iv": sealed.iv, "ct": sealed.ct });
        let mut empty = without.clone();
        empty["occ"] = Value::Null;
        for frame in [&without, &empty, &without] {
            let heard = keys.hear_msg(&s.seat, frame).unwrap();
            assert_eq!(*heard, keys.open(&s.seat, frame).unwrap());
        }
        assert_eq!(keys.hear_msg(&s.seat, &without).unwrap()["occ"], "said");
        assert_eq!(keys.hear_msg(&s.seat, &empty).unwrap()["occ"], Value::Null);
    }

    #[test]
    fn settings_that_cannot_be_read_now_open_nothing_and_say_so() {
        let k0 = kiwi_proto::crypto::new_channel_key();
        let s = seated(&k0, 0);
        let keys = ProtoKeys {
            home: s.home.clone(),
        };
        let left = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        crate::settings::fails_after(&s.home, left.clone());
        let fail = || left.store(1, std::sync::atomic::Ordering::SeqCst);
        let (notice, message) = (eph(&k0, &s.room), msg(&k0, &s.room));
        assert!(keys.hear_eph(&s.seat, &notice).is_some());
        assert!(keys.hear_msg(&s.seat, &message).is_ok());
        fail();
        assert!(keys.hear_eph(&s.seat, &notice).is_none());
        fail();
        assert_eq!(keys.hear_msg(&s.seat, &message), Err(Unheard::NotNow));
        fail();
        assert!(keys.seal_eph(&s.seat, &Map::new()).is_none());
        fail();
        let lacks = keys.lacks_key(&s.seat, &message);
        assert_eq!(lacks, Some(Lacks::Settings(0)));
        assert_eq!(keys.lacks_key(&s.seat, &message), None);
        assert!(keys.hear_msg(&s.seat, &message).is_ok());
    }

    #[test]
    fn an_opening_under_way_while_the_settings_change_is_not_kept() {
        let k0 = kiwi_proto::crypto::new_channel_key();
        let s = seated(&k0, 0);
        let old = crate::settings::read(&s.home).unwrap();
        let sealed = Sealed::of(&json!({ "iv": "i", "ct": "c" }), &s.room, &k0).unwrap();
        let heard = once(&old, sealed.clone(), || {
            let left = json!({ "channels": {} }).to_string();
            std::fs::write(s.home.join("config.json"), left).unwrap();
            assert!(crate::settings::read(&s.home)?.room(&s.room).is_none());
            Some(json!("secret"))
        })
        .unwrap();
        assert_eq!(Arc::strong_count(&heard), 1);
        assert!(old.opened().find(&sealed, Instant::now()).is_none());
    }

    #[test]
    fn a_label_names_the_key_that_opened_it() {
        let frame = json!({ "iv": "i", "ct": "c" });
        let label = |key: &str| Sealed::of(&frame, "r", key).unwrap();
        let (mut shared, now) = (Opened::default(), Instant::now());
        shared.keep(label("new"), &Arc::new(json!("secret")), now);
        assert!(shared.find(&label("old"), now).is_none());
        assert!(shared.find(&label("new"), now).is_some());
        assert!(shared.find(&label("new"), now + SHARED_FOR).is_none());
        assert_eq!((shared.known.len(), shared.bytes), (0, 0));
    }

    #[test]
    fn a_seat_that_could_not_open_a_notice_does_not_get_the_shared_one() {
        let k0 = kiwi_proto::crypto::new_channel_key();
        let (reader, stranger) = (seated(&k0, 0), seated(&k0, 0));
        let on = |home: &Path| ProtoKeys {
            home: home.to_owned(),
        };
        let frame = eph(&k0, &reader.room);
        let without = [
            json!({}),
            json!({ "0": kiwi_proto::crypto::new_channel_key() }),
            json!({ "1": k0 }),
        ];
        for keys in without {
            let settings = config(&stranger.room, 0, keys, 0);
            std::fs::write(stranger.home.join("config.json"), settings).unwrap();
            assert!(on(&reader.home).hear_eph(&reader.seat, &frame).is_some());
            let theirs = on(&stranger.home);
            assert!(theirs.open_eph(&stranger.seat, &frame).is_none());
            assert!(theirs.hear_eph(&stranger.seat, &frame).is_none());
        }
        let settings = config(&stranger.room, 0, json!({ "0": k0 }), 0);
        std::fs::write(stranger.home.join("config.json"), settings).unwrap();
        assert!(
            on(&stranger.home)
                .hear_eph(&stranger.seat, &frame)
                .is_some()
        );
    }

    #[test]
    fn a_shared_notice_is_not_heard_with_a_key_that_is_no_longer_the_channels() {
        let k0 = kiwi_proto::crypto::new_channel_key();
        let k1 = kiwi_proto::crypto::new_channel_key();
        let s = seated(&k0, 0);
        let keys = ProtoKeys {
            home: s.home.clone(),
        };
        let frame = eph(&k0, &s.room);
        assert!(keys.hear_eph(&s.seat, &frame).is_some());
        let at = s.home.join("config.json");
        let mut cfg: Value = serde_json::from_str(&std::fs::read_to_string(&at).unwrap()).unwrap();
        for ch in cfg["channels"].as_object_mut().unwrap().values_mut() {
            ch["epoch"] = json!(1);
            ch["keys"]["1"] = json!(k1);
        }
        std::fs::write(&at, cfg.to_string()).unwrap();
        assert!(keys.hear_eph(&s.seat, &frame).is_none());
        assert!(keys.hear_eph(&s.seat, &eph(&k1, &s.room)).is_some());
    }

    #[test]
    fn only_so_much_is_shared_and_not_for_long() {
        let mut shared = Opened::default();
        let opened = Arc::new(json!({}));
        let sealed = |n: usize, ct: String| Sealed {
            key: "k".into(),
            room: "r".into(),
            iv: n.to_string(),
            ct,
            envelope: None,
        };
        let now = Instant::now();
        for n in 0..=SHARED_KEPT {
            shared.keep(sealed(n, "c".into()), &opened, now);
            shared.keep(sealed(n, "c".into()), &opened, now);
        }
        assert_eq!(shared.known.len(), SHARED_KEPT);
        assert_eq!(shared.order.len(), SHARED_KEPT);
        assert_eq!(shared.bytes, SHARED_KEPT);
        assert!(!shared.known.contains_key(&sealed(0, "c".into())));
        assert!(shared.known.contains_key(&sealed(1, "c".into())));
        let huge = sealed(9_999, "c".repeat(SHARED_BYTES + 1));
        shared.keep(huge.clone(), &opened, now);
        assert!(!shared.known.contains_key(&huge));
        assert_eq!(shared.known.len(), SHARED_KEPT);
        shared.keep(sealed(8_888, "c".repeat(SHARED_BYTES)), &opened, now);
        assert_eq!((shared.known.len(), shared.bytes), (1, SHARED_BYTES));
        let later = now + SHARED_FOR;
        shared.keep(sealed(2_000, "c".into()), &opened, later);
        assert_eq!((shared.known.len(), shared.bytes), (1, 1));
        assert_eq!(shared.order.len(), 1);
        shared.keep(sealed(3_000, "c".into()), &opened, later);
        assert_eq!(shared.known.len(), 2);
        shared.keep(sealed(4_000, "c".into()), &opened, later + SHARED_FOR);
        assert_eq!((shared.known.len(), shared.bytes), (1, 1));
    }

    #[test]
    fn seats_of_one_channel_share_a_message_and_a_seat_without_its_key_gets_none() {
        let k0 = kiwi_proto::crypto::new_channel_key();
        let k1 = kiwi_proto::crypto::new_channel_key();
        let (s, other) = (seated(&k0, 0), seated(&k1, 0));
        let on = |home: &Path| ProtoKeys {
            home: home.to_owned(),
        };
        let mine = on(&s.home);
        let sealed =
            kiwi_proto::crypto::seal(&k0, &s.room, &json!({ "text": "hello" }), false).unwrap();
        let frame =
            json!({ "t": "msg", "seq": 7, "ts": 5, "e": 0, "iv": sealed.iv, "ct": sealed.ct });
        let first = mine.hear_msg(&s.seat, &frame).unwrap();
        assert_eq!(*first, mine.open(&s.seat, &frame).unwrap());
        assert_eq!(
            (&first["text"], &first["seq"]),
            (&json!("hello"), &json!(7))
        );
        let mut neighbour = s.seat.clone();
        neighbour.agent = "kit".into();
        assert!(Arc::ptr_eq(
            &first,
            &mine.hear_msg(&neighbour, &frame).unwrap()
        ));
        let mut moved = frame.clone();
        moved["seq"] = json!(8);
        assert_eq!(mine.hear_msg(&s.seat, &moved).unwrap()["seq"], 8);
        assert!(on(&other.home).hear_msg(&other.seat, &frame).is_err());
        let settings = config(&other.room, 0, json!({}), 0);
        std::fs::write(other.home.join("config.json"), settings).unwrap();
        assert!(on(&other.home).hear_msg(&other.seat, &frame).is_err());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_frame_does_not_read_the_config_again() {
        let k0 = kiwi_proto::crypto::new_channel_key();
        let s = seated(&k0, 2_000);
        let cfg = s.home.join("config.json");
        assert!(std::fs::metadata(&cfg).unwrap().len() > 150_000);
        age(&cfg);
        age(&s.id_path);
        let keys = ProtoKeys {
            home: s.home.clone(),
        };
        let frame = eph(&k0, &s.room);
        assert!(keys.open_eph(&s.seat, &frame).is_some());
        let before = thread_rchar();
        for _ in 0..1_000 {
            assert!(keys.open_eph(&s.seat, &frame).is_some());
        }
        let read = thread_rchar() - before;
        assert!(read < 2_000_000, "1,000 frames read {read} bytes");
    }

    #[test]
    fn a_new_epoch_key_is_used_on_the_next_frame() {
        let (k0, k1) = (
            kiwi_proto::crypto::new_channel_key(),
            kiwi_proto::crypto::new_channel_key(),
        );
        let s = seated(&k0, 10);
        let cfg = s.home.join("config.json");
        age(&cfg);
        age(&s.id_path);
        let keys = ProtoKeys {
            home: s.home.clone(),
        };
        assert!(keys.open_eph(&s.seat, &eph(&k0, &s.room)).is_some());
        assert!(keys.open_eph(&s.seat, &eph(&k1, &s.room)).is_none());
        assert!(keys.open_eph(&s.seat, &eph(&k1, &s.room)).is_none());
        crate::paths::write_private(
            &cfg,
            config(&s.room, 1, json!({"0": k0, "1": k1}), 10).as_bytes(),
        )
        .unwrap();
        assert!(keys.open_eph(&s.seat, &eph(&k1, &s.room)).is_some());
        let sealed: Value =
            serde_json::from_str(&keys.seal_eph(&s.seat, &Map::new()).unwrap()).unwrap();
        let opened = kiwi_proto::crypto::open(
            &k1,
            &s.room,
            sealed["iv"].as_str().unwrap(),
            sealed["ct"].as_str().unwrap(),
        )
        .unwrap();
        assert_eq!(opened["e"], json!(1));
    }

    #[cfg(unix)]
    #[test]
    fn a_same_size_rewrite_in_place_is_seen() {
        let (k0, k1) = (
            kiwi_proto::crypto::new_channel_key(),
            kiwi_proto::crypto::new_channel_key(),
        );
        let s = seated(&k0, 10);
        let cfg = s.home.join("config.json");
        age(&cfg);
        let modified = std::fs::metadata(&cfg).unwrap().modified().unwrap();
        let keys = ProtoKeys {
            home: s.home.clone(),
        };
        assert!(keys.open_eph(&s.seat, &eph(&k0, &s.room)).is_some());
        assert!(keys.open_eph(&s.seat, &eph(&k0, &s.room)).is_some());
        let changed = Stamp::of(&std::fs::metadata(&cfg).unwrap()).node;
        let probe = s.home.join("probe");
        while {
            std::fs::write(&probe, "").unwrap();
            let p = Stamp::of(&std::fs::metadata(&probe).unwrap()).node;
            (p.2, p.3) == (changed.2, changed.3)
        } {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        let text = config(&s.room, 0, json!({"0": k1}), 10);
        assert_eq!(text.len() as u64, std::fs::metadata(&cfg).unwrap().len());
        std::fs::write(&cfg, text).unwrap();
        std::fs::File::options()
            .write(true)
            .open(&cfg)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        assert!(keys.open_eph(&s.seat, &eph(&k1, &s.room)).is_some());
        assert!(keys.open_eph(&s.seat, &eph(&k0, &s.room)).is_none());
    }

    #[test]
    fn a_failed_read_is_tried_again_on_the_next_call() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("file.json");
        std::fs::write(&path, "{\"n\": 1}").unwrap();
        age(&path);
        let files: Files<Value> = Default::default();
        fn parse(t: &str) -> Option<Value> {
            serde_json::from_str(t).ok()
        }
        let failed = kept_read(
            &files,
            &path,
            |_| Err(std::io::Error::other("too many open files")),
            parse,
        );
        assert_eq!(failed, None);
        let read = kept_read(&files, &path, read_file, parse);
        assert_eq!(read, Some(json!({"n": 1})));
    }

    #[test]
    fn a_deleted_key_stops_sealing_and_dialing() {
        let k0 = kiwi_proto::crypto::new_channel_key();
        let s = seated(&k0, 10);
        age(&s.home.join("config.json"));
        age(&s.id_path);
        let keys = ProtoKeys {
            home: s.home.clone(),
        };
        assert!(keys.seal_eph(&s.seat, &Map::new()).is_some());
        assert!(keys.seal_eph(&s.seat, &Map::new()).is_some());
        std::fs::remove_file(&s.id_path).unwrap();
        assert!(keys.seal_eph(&s.seat, &Map::new()).is_none());
        assert!(keys.dial(&s.seat, 0).is_err());
        assert!(keys.identity(&s.room, "wren").is_none());
    }

    #[test]
    fn a_corrupt_config_opens_nothing_until_it_is_fixed() {
        let k0 = kiwi_proto::crypto::new_channel_key();
        let s = seated(&k0, 10);
        let cfg = s.home.join("config.json");
        age(&s.id_path);
        let keys = ProtoKeys {
            home: s.home.clone(),
        };
        let frame = eph(&k0, &s.room);
        assert!(keys.open_eph(&s.seat, &frame).is_some());
        crate::paths::write_private(&cfg, b"{\"channels\": {").unwrap();
        age(&cfg);
        assert!(keys.open_eph(&s.seat, &frame).is_none());
        assert!(keys.open_eph(&s.seat, &frame).is_none());
        assert!(keys.seal_eph(&s.seat, &Map::new()).is_none());
        crate::paths::write_private(&cfg, config(&s.room, 0, json!({"0": k0}), 10).as_bytes())
            .unwrap();
        assert!(keys.open_eph(&s.seat, &frame).is_some());
        assert!(keys.seal_eph(&s.seat, &Map::new()).is_some());
    }
}
