//! What the relay says about a channel beyond its log: `/info` and the owner-sealed
//! settings in it, `/members` rows, the head, read marks and the sealed snapshot. Port
//! of the I/O in packages/core/src/client/{info,settings,history,snapshots}.ts. Reading
//! what comes back (member records, the rooms and guard floors, a snapshot's base) is
//! kiwi-core's; this only fetches and opens.

use super::history::Access;
use super::relay_api::{Call, Refusal};
use kiwi_proto::halves::Sent;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

/// How long one `/info` answer stands (info.ts INFO_MAX_AGE_MS).
pub const INFO_MAX_AGE_MS: i64 = 30_000;

/// crypto.ts ownerFingerprint: the first 12 bytes of sha256(ownerPk), base64url.
pub fn owner_fingerprint(owner_pk: &str) -> Option<String> {
    let pk = kiwi_proto::b64::from_b64url(owner_pk)?;
    let d = Sha256::digest(&pk);
    Some(kiwi_proto::b64::b64url(&d[..12]))
}

/// `/info`, with the owner's fingerprint so the relay can tell a lookalike room.
pub async fn info(a: &Access) -> Result<Value, Refusal> {
    let params = owner_fingerprint(&a.owner_pk)
        .map(|fp| vec![("fp", fp)])
        .unwrap_or_default();
    // /info is the relay's plain call: unsigned, not mapped to Gone.
    super::relay_api::remembered(
        &a.relay,
        &a.room,
        "info",
        "/info",
        Call {
            params,
            ..Call::default()
        },
    )
    .await
}

/// sealed.ts openSealed: a `{e, iv, ct}` blob opened with that epoch's key, fetching
/// keys once on a miss. None when it can't be opened.
pub async fn open_sealed(a: &mut Access, blob: &Value) -> Option<Value> {
    open_sent(a, blob).await.map(|s| s.value)
}

async fn open_sent(a: &mut Access, blob: &Value) -> Option<Sent> {
    let e = blob.get("e").and_then(Value::as_i64).unwrap_or(0);
    if a.key(e).is_none() {
        let _ = a.refresh_keys(crate::store::now_ms()).await;
    }
    let key = a.key(e)?.to_string();
    kiwi_proto::crypto::open_sent(
        &key,
        &a.room,
        blob.get("iv")?.as_str()?,
        blob.get("ct")?.as_str()?,
    )
}

/// sealed.ts ownerSigned: opened, about `what`, for this room, signed by the owner.
pub async fn owner_signed(a: &mut Access, blob: &Value, what: &str) -> Option<Map<String, Value>> {
    let sent = open_sent(a, blob).await?;
    let o = &sent.value;
    let ok = o.get("what").and_then(Value::as_str) == Some(what)
        && o.get("room").and_then(Value::as_str) == Some(a.room.as_str())
        && o.get("pk").and_then(Value::as_str) == Some(a.owner_pk.as_str())
        && sent.verify();
    match sent.value {
        Value::Object(m) if ok => Some(m),
        _ => None,
    }
}

fn seen_at(v: Option<&Value>) -> f64 {
    v.and_then(Value::as_f64)
        .filter(|n| n.is_finite())
        .unwrap_or(0.0)
}

/// settings.ts settings(): the owner-signed settings in `/info`, unless older than ones
/// this seat already saw (`seenSettingsAt` in its access, which the caller saves).
pub async fn settings(
    a: &mut Access,
    info: &Value,
    seen: &mut Map<String, Value>,
) -> Option<Map<String, Value>> {
    let blob = info.get("settings").filter(|s| s.is_object())?;
    let o = owner_signed(a, blob, "channel-settings").await?;
    let at = seen_at(o.get("at"));
    if at < seen_at(seen.get("seenSettingsAt")) {
        return None;
    }
    if at > seen_at(seen.get("seenSettingsAt")) {
        seen.insert(
            "seenSettingsAt".into(),
            o.get("at").cloned().unwrap_or(Value::Null),
        );
    }
    Some(o)
}

/// `/members`: the relay's rows ({pk, xpk, rec, e, active, read_only?, d?}).
pub async fn member_rows(a: &Access) -> Result<Vec<Value>, Refusal> {
    let c = Call {
        identity: Some(&a.id),
        ..Call::default()
    };
    let r = super::relay_api::remembered(&a.relay, &a.room, "members", "/members", c)
        .await
        .map_err(|r| super::relay_api::gone_for(&a.room, &a.id, r))?;
    list_in(r.get("members"), "GET /members", &a.relay)
}

/// `/`: the room's head.
pub async fn head(a: &Access) -> Result<i64, Refusal> {
    let r = a.request("/", Call::default()).await?;
    r.get("head")
        .and_then(Value::as_i64)
        .filter(|h| *h >= 0 && h.unsigned_abs() < (1u64 << 53))
        .ok_or_else(|| not_the_relay(&a.relay, "GET / has no head"))
}

/// `/read`: this seat has read up to `seq`. history.ts markRead skips marks at or below
/// the last one; that bookkeeping is the caller's.
pub async fn mark_read(a: &Access, seq: i64) -> Result<(), Refusal> {
    let body = serde_json::json!({ "seq": seq }).to_string();
    a.request(
        "/read",
        Call {
            method: "POST",
            body: &body,
            ..Call::default()
        },
    )
    .await
    .map(|_| ())
}

/// `/snapshot`: the sealed snapshot as the relay holds it, or None.
pub async fn sealed_snapshot(a: &Access) -> Result<Option<Value>, Refusal> {
    let r = a.request("/snapshot", Call::default()).await?;
    Ok(r.get("snapshot").filter(|s| s.is_object()).cloned())
}

fn not_the_relay(relay: &str, why: &str) -> Refusal {
    Refusal::Unreachable(super::http::Unreachable {
        origin: relay.to_string(),
        why: why.into(),
        broken: true,
    })
}

fn list_in(v: Option<&Value>, what: &str, relay: &str) -> Result<Vec<Value>, Refusal> {
    match v {
        Some(Value::Array(a)) => Ok(a.clone()),
        _ => Err(not_the_relay(relay, &format!("{what} sent no list"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use kiwi_proto::Identity;

    #[test]
    fn fingerprint_is_twelve_bytes() {
        let pk = kiwi_proto::b64::b64url(&[7u8; 32]);
        let fp = owner_fingerprint(&pk).unwrap();
        assert_eq!(kiwi_proto::b64::from_b64url(&fp).unwrap().len(), 12);
        assert_eq!(owner_fingerprint("!!"), None);
    }

    #[tokio::test]
    async fn settings_open_when_the_owner_signed_them() {
        let owner = Identity::generate("owner");
        let key = kiwi_proto::crypto::new_channel_key();
        let mut keys = Map::new();
        keys.insert("0".into(), Value::String(key.clone()));
        let mut a = Access {
            relay: "http://127.0.0.1:9".into(),
            room: "ROOM".into(),
            owner_pk: owner.pk.clone(),
            epoch: 0,
            keys,
            id: Identity::generate("me"),
        };
        let seal = |v: Value| {
            let s = kiwi_proto::crypto::seal(&key, "ROOM", &v, false).unwrap();
            serde_json::json!({ "e": 0, "iv": s.iv, "ct": s.ct })
        };
        let signed = owner.sign(serde_json::json!({ "what": "channel-settings", "room": "ROOM", "at": 5, "compress": true }).as_object().unwrap()).map(Value::Object).unwrap();
        let info = serde_json::json!({ "settings": seal(signed) });
        let mut seen = Map::new();
        let o = settings(&mut a, &info, &mut seen).await.unwrap();
        assert_eq!(o.get("compress"), Some(&Value::Bool(true)));
        assert_eq!(seen.get("seenSettingsAt"), Some(&Value::from(5)));

        // Older than what this seat saw: not taken.
        seen.insert("seenSettingsAt".into(), Value::from(9));
        assert!(settings(&mut a, &info, &mut seen).await.is_none());

        // Signed by someone else: not the owner's settings.
        let stranger = Identity::generate("x");
        let forged = stranger
            .sign(
                serde_json::json!({ "what": "channel-settings", "room": "ROOM", "at": 50 })
                    .as_object()
                    .unwrap(),
            )
            .map(Value::Object)
            .unwrap();
        let info = serde_json::json!({ "settings": seal(forged) });
        assert!(settings(&mut a, &info, &mut Map::new()).await.is_none());
    }
}
