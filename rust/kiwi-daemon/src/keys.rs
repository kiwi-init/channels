//! The relay keys from kiwi-proto, as the daemon's [`Dialer`]: a seat's socket is signed
//! by the agent's own key (`identities/<room>/<agent>.json`), and its messages open with
//! the channel key for their epoch (`config.json` `channels.*.keys`), exactly as the
//! TypeScript client does.

use crate::relay::{Dial, Dialer, SeatKey, WS_PROTOCOL};
use kiwi_proto::Identity;
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};

pub struct ProtoKeys {
    pub home: PathBuf,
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

fn read_json(p: &Path) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(p).ok()?).ok()
}

impl ProtoKeys {
    /// The agent's key for a room, where `loadIdentity` keeps it (or the older shared place).
    pub fn identity(&self, room: &str, agent: &str) -> Option<Identity> {
        let dir = self.home.join("identities");
        [
            dir.join(safe(room)).join(format!("{}.json", safe(agent))),
            dir.join(format!("{}.json", safe(agent))),
        ]
        .iter()
        .find_map(|p| serde_json::from_value(read_json(p)?).ok())
    }

    /// The room's channel from config.json.
    fn channel(&self, room: &str) -> Option<Value> {
        let cfg = read_json(&self.home.join("config.json"))?;
        cfg.get("channels")?
            .as_object()?
            .values()
            .find(|c| c.get("roomId").and_then(Value::as_str) == Some(room))
            .cloned()
    }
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
    fn dial(&self, seat: &SeatKey, since: u64) -> Result<Dial, String> {
        let id = self
            .identity(&seat.room, &seat.agent)
            .ok_or_else(|| format!("no local key for {} in this room", seat.agent))?;
        let query = format!("since={since}");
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
            format!("wss://relay.example/v1/rooms/{room}/ws?since=7")
        );
        let pk = kiwi_proto::auth::verify_request(
            &d.protocols[1],
            &room,
            "GET",
            "/ws?since=7",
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
}
