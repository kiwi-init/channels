//! The daemon's admitter: lets this computer's invited agents in, for an owner who delegated
//! that to it. Port of src/daemon/admit.ts (what runs `admitOwn` from session::admit).
//!
//! A room is watched when the `admit` verb names it, at start for every channel in config,
//! and (grace 0) when a seat sees a join request. Each tick runs one admit pass per watched
//! room every 1.5 s. A window (15 s by default) closes unless requests still wait, which
//! extends it, up to 30 minutes from the watch.

use crate::Shared;
use crate::session::admit::admit_own;
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

const EVERY: Duration = Duration::from_millis(1_500);
const PASS_TIMEOUT: Duration = Duration::from_secs(10);
/// Window of a plain `admit` poke (admit.ts GRACE_MS).
pub const GRACE_MS: i64 = 15_000;
const LONGEST_MS: i64 = 30 * 60_000;
const DEFAULT_RELAY: &str = "https://channels.kiwiinit.com";

struct Watch {
    relay: String,
    room: String,
    owner: String,
    since: i64,
    until: i64,
    asks: u64,
}

type Watches = BTreeMap<(PathBuf, String), Watch>;

static WATCHES: LazyLock<Mutex<Watches>> = LazyLock::new(Mutex::default);

/// Watch `room` on `relay` for `owner` for `grace_ms` from now (admit.ts watch).
pub fn watch(home: &Path, relay: &str, room: &str, owner: &str, grace_ms: i64) {
    let now = crate::store::now_ms();
    let key = (home.to_owned(), format!("{relay} {room}"));
    let mut w = WATCHES.lock().unwrap();
    match w.get_mut(&key) {
        Some(x) if x.owner == owner => {
            x.since = now;
            x.asks += 1;
            x.until = x.until.max(now + grace_ms);
        }
        _ => {
            w.insert(
                key,
                Watch {
                    relay: relay.to_string(),
                    room: room.to_string(),
                    owner: owner.to_string(),
                    since: now,
                    until: now + grace_ms,
                    asks: 1,
                },
            );
        }
    }
}

#[cfg(all(test, unix))]
pub(crate) fn times_asked(home: &Path) -> u64 {
    let watches = WATCHES.lock().unwrap();
    let mine = watches.iter().filter(|((of, _), _)| of == home);
    mine.map(|(_, w)| w.asks).sum()
}

/// The room an `admit` verb names (readAdmitRoom): an http(s) relay, a 32-hex room and a
/// 43-character owner key.
pub fn room_of(p: &Value) -> Option<(String, String, String)> {
    let relay = p.get("relay")?.as_str()?;
    let room = p.get("room")?.as_str()?;
    let owner = p.get("owner")?.as_str()?;
    let ok_relay = relay.starts_with("https://") || relay.starts_with("http://");
    let ok_room = room.len() == 32
        && room
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase());
    let ok_owner = owner.len() == 43
        && owner
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    (ok_relay && ok_room && ok_owner)
        .then(|| (relay.to_string(), room.to_string(), owner.to_string()))
}

/// Watch the channel whose room is `room` on `relay`, for its owner from config.
pub fn watch_room(home: &std::path::Path, relay: &str, room: &str, grace_ms: i64) {
    let Some(settings) = crate::settings::read(home) else {
        return;
    };
    let owner = settings
        .cfg
        .get("channels")
        .and_then(Value::as_object)
        .and_then(|chans| {
            chans
                .values()
                .find(|ch| ch.get("roomId").and_then(Value::as_str) == Some(room))
        })
        .and_then(|ch| ch.get("ownerPk").and_then(Value::as_str));
    if let Some(owner) = owner {
        watch(home, relay, room, owner, grace_ms);
    }
}

/// Watch every channel in config, then run the admitter until the process ends.
pub fn spawn(shared: Arc<Shared>) {
    if let Ok(cfg) = crate::hooks::config::load(&shared.home) {
        if let Some(chans) = cfg.get("channels").and_then(Value::as_object) {
            for ch in chans.values() {
                let relay = ch
                    .get("relay")
                    .and_then(Value::as_str)
                    .unwrap_or(DEFAULT_RELAY);
                let room = ch.get("roomId").and_then(Value::as_str);
                let owner = ch.get("ownerPk").and_then(Value::as_str);
                if let (Some(room), Some(owner)) = (room, owner) {
                    watch(&shared.home, relay, room, owner, 0);
                }
            }
        }
    }
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(EVERY).await;
            tick(&shared).await;
        }
    });
}

async fn tick(shared: &Arc<Shared>) {
    let rooms: Vec<_> = WATCHES
        .lock()
        .unwrap()
        .iter()
        .filter(|((home, _), _)| *home == shared.home)
        .map(|(k, w)| {
            let (relay, room, owner) = (w.relay.clone(), w.room.clone(), w.owner.clone());
            (k.clone(), relay, room, owner, w.asks)
        })
        .collect();
    if rooms.is_empty() {
        return;
    }
    // Only a machine with a key can admit (admit.ts: no machine drops the watch).
    let machine = crate::invite::machine_identity(&shared.home).filter(|m| m.xsk.is_some());
    for (key, relay, room, owner, served) in rooms {
        let Some(id) = &machine else {
            WATCHES.lock().unwrap().remove(&key);
            continue;
        };
        let pass = tokio::time::timeout(
            PASS_TIMEOUT,
            admit_own(&shared.store, &shared.home, &relay, &room, &owner, id),
        )
        .await;
        // A relay that is down or refuses: the next tick, poke or request frame tries again.
        let waiting = match pass {
            Ok(Ok(a)) => a.waiting,
            _ => 0,
        };
        let now = crate::store::now_ms();
        let mut w = WATCHES.lock().unwrap();
        if let Some(x) = w.get_mut(&key) {
            if waiting > 0 && now - x.since < LONGEST_MS {
                x.until = x.until.max(now + 2 * EVERY.as_millis() as i64);
            }
            if now >= x.until && x.asks == served {
                w.remove(&key);
            }
        }
    }
}
