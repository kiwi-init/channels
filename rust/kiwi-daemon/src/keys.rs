//! The relay keys from kiwi-proto, as the daemon's [`Dialer`]: a seat's socket is signed
//! by the agent's own key (`identities/<room>/<agent>.json`), and its messages open with
//! the channel key for their epoch (`config.json` `channels.*.keys`), exactly as the
//! TypeScript client does.

use crate::rekey::{NoKeys, Want};
use crate::relay::{Dial, Dialer, SeatKey, WS_PROTOCOL};
use kiwi_proto::Identity;
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime};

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

    fn settled_by(&self, read_at: SystemTime) -> bool {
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

type Rooms = HashMap<String, Arc<Map<String, Value>>>;

fn configs() -> &'static Files<Arc<Rooms>> {
    static FILES: OnceLock<Files<Arc<Rooms>>> = OnceLock::new();
    FILES.get_or_init(Default::default)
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

fn rooms_of(text: &str) -> Option<Arc<Rooms>> {
    let cfg: Value = serde_json::from_str(text).ok()?;
    let mut rooms = Rooms::new();
    for c in cfg.get("channels")?.as_object()?.values() {
        if let (Some(room), Some(ch)) = (c.get("roomId").and_then(Value::as_str), c.as_object()) {
            rooms
                .entry(room.to_string())
                .or_insert_with(|| Arc::new(ch.clone()));
        }
    }
    Some(Arc::new(rooms))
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
        kept(configs(), &self.home.join("config.json"), rooms_of)?
            .get(room)
            .cloned()
    }
}

fn epoch_of(ch: &Map<String, Value>) -> u64 {
    ch.get("epoch").and_then(Value::as_u64).unwrap_or(0)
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
        let ch = self.channel(&seat.room)?;
        let epoch = frame
            .get("e")
            .and_then(Value::as_u64)
            .or_else(|| ch.get("epoch").and_then(Value::as_u64))
            .unwrap_or(0);
        let key = ch.get("keys")?.get(epoch.to_string())?.as_str()?;
        let payload = kiwi_proto::crypto::open(
            key,
            &seat.room,
            frame.get("iv")?.as_str()?,
            frame.get("ct")?.as_str()?,
        )?;
        let mut m: Map<String, Value> = match payload {
            Value::Object(m) => m,
            other => Map::from_iter([("payload".to_string(), other)]),
        };
        for k in ["seq", "ts", "e", "occ"] {
            if let Some(v) = frame.get(k) {
                m.insert(k.into(), v.clone());
            }
        }
        Some(Value::Object(m))
    }

    /// live.ts presenceIn: opened with the key of the channel's current epoch.
    fn open_eph(&self, seat: &SeatKey, frame: &Value) -> Option<(Value, bool)> {
        let ch = self.channel(&seat.room)?;
        let epoch = ch.get("epoch").and_then(Value::as_u64).unwrap_or(0);
        let key = ch.get("keys")?.get(epoch.to_string())?.as_str()?;
        let p = kiwi_proto::crypto::open_sent(
            key,
            &seat.room,
            frame.get("iv")?.as_str()?,
            frame.get("ct")?.as_str()?,
        )?;
        let p = p.without("e");
        let ok = p.value.is_object() && p.verify();
        p.value.is_object().then_some((p.value, ok))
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

    fn lacks_key(&self, seat: &SeatKey, frame: &Value) -> Option<u64> {
        let ch = self.channel(&seat.room);
        let epoch = frame
            .get("e")
            .and_then(Value::as_u64)
            .unwrap_or_else(|| ch.as_deref().map_or(0, epoch_of));
        (!ch.is_some_and(|ch| holds(&ch, epoch))).then_some(epoch)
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
