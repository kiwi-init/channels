//! A seat's channel keys: port of packages/core/src/client/keys.ts (fetch and unwrap the
//! wrapped keys from `/keys`), the delegation check it uses (delegation.ts readDelegation)
//! and sealed.ts keepHeld/newestEpoch. Crypto primitives are kiwi-proto's.

use kiwi_proto::Identity;
use serde_json::{Map, Value};

const DAY_MS: i64 = 86_400_000;
const DELEGATION_DAYS: i64 = 14;
const SKEW_MS: i64 = 600_000;
const FIELDS: &str = "at,delegate,dxpk,kind,person,pk,room,scope,sig,until,v";

fn key_info(room: &str, e: &str) -> String {
    format!("mc/key\n{room}\n{e}")
}

fn key_statement(room: &str, e: &str, member_pk: &str, b: &str) -> String {
    format!("kiwi-key\n{room}\n{e}\n{member_pk}\n{b}")
}

fn key_ok(k: &Value) -> bool {
    k.as_str().is_some_and(|s| {
        s.len() == 43
            && s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
    })
}

fn safe_int(v: Option<&Value>) -> Option<i64> {
    let v = v?;
    if let Some(i) = v.as_i64() {
        return (i.unsigned_abs() < (1u64 << 53)).then_some(i);
    }
    let f = v.as_f64()?;
    (f.fract() == 0.0 && f.abs() <= 9_007_199_254_740_991.0).then_some(f as i64)
}

/// A checked delegation: the owner lets `delegate` speak for its own agents.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Delegation {
    pub delegate: String,
    pub at: i64,
    pub until: i64,
}

/// delegation.ts readDelegation.
pub fn read_delegation(x: &Value, room: &str, owner_pk: &str) -> Option<Delegation> {
    let parsed;
    let d = match x {
        Value::String(s) => {
            parsed = serde_json::from_str::<Value>(s).ok()?;
            &parsed
        }
        v => v,
    };
    let o = d.as_object()?;
    let mut keys: Vec<&str> = o.keys().map(String::as_str).collect();
    keys.sort_unstable();
    if keys.join(",") != FIELDS {
        return None;
    }
    let s = |k: &str| o.get(k).and_then(Value::as_str);
    if s("kind") != Some("kiwi-delegation")
        || o.get("v").and_then(Value::as_f64) != Some(1.0)
        || s("scope") != Some("own-agents")
        || s("room") != Some(room)
        || s("pk") != Some(owner_pk)
    {
        return None;
    }
    if !["delegate", "dxpk", "person"]
        .iter()
        .all(|k| o.get(*k).is_some_and(key_ok))
    {
        return None;
    }
    let (at, until) = (safe_int(o.get("at"))?, safe_int(o.get("until"))?);
    if until <= at || until - at > DELEGATION_DAYS * DAY_MS {
        return None;
    }
    let delegate = s("delegate")?.to_string();
    if delegate == owner_pk {
        return None;
    }
    kiwi_proto::identity::verify(d).then_some(Delegation {
        delegate,
        at,
        until,
    })
}

pub fn delegation_live(d: &Delegation, now: i64) -> bool {
    d.at - SKEW_MS <= now && now < d.until
}

/// keys.ts unwrapKeys: each wrapped key the owner (or its live delegate) signed, opened.
pub fn unwrap_keys(
    id: &Identity,
    room: &str,
    wrapped: &Map<String, Value>,
    owner_pk: &str,
    delegation: Option<&Value>,
    live_only_at: Option<i64>,
) -> Result<Map<String, Value>, &'static str> {
    let read = delegation.and_then(|d| read_delegation(d, room, owner_pk));
    let delegate = read
        .filter(|d| live_only_at.is_none_or(|now| delegation_live(d, now)))
        .map(|d| d.delegate);
    let xsk = id.xsk.as_deref().ok_or("identity has no exchange key")?;
    let mut out = Map::new();
    for (e, w) in wrapped {
        let Some(w) = w.as_str().filter(|w| w.starts_with('{')) else {
            continue;
        };
        let Ok(Value::Object(p)) = serde_json::from_str::<Value>(w) else {
            continue;
        };
        let (Some(b), Some(sig)) = (
            p.get("box").and_then(Value::as_str),
            p.get("sig").and_then(Value::as_str),
        ) else {
            continue;
        };
        let statement = key_statement(room, e, &id.pk, b);
        let signed = kiwi_proto::identity::verify_text(owner_pk, sig, &statement)
            || delegate
                .as_deref()
                .is_some_and(|d| kiwi_proto::identity::verify_text(d, sig, &statement));
        if !signed {
            continue;
        }
        if let Some(k) = kiwi_proto::crypto::open_from(xsk, b, &key_info(room, e)) {
            out.insert(e.clone(), Value::String(k));
        }
    }
    Ok(out)
}

/// sealed.ts newestEpoch: the largest whole-number epoch named.
pub fn newest_epoch(keys: &Map<String, Value>) -> i64 {
    keys.keys()
        .filter_map(|k| {
            k.parse::<i64>()
                .ok()
                .filter(|n| n.to_string() == *k && *n >= 0)
        })
        .fold(0, i64::max)
}

/// sealed.ts keepHeld: keys this seat holds stay; the epoch moves only as far as its keys.
pub fn keep_held(
    held_epoch: i64,
    held: &Map<String, Value>,
    fetched_epoch: Option<i64>,
    fetched: &Map<String, Value>,
) -> (i64, Map<String, Value>) {
    let mut keys = fetched.clone();
    for (k, v) in held {
        keys.insert(k.clone(), v.clone());
    }
    let named = fetched_epoch.unwrap_or(held_epoch);
    (held_epoch.max(named.min(newest_epoch(&keys))), keys)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn keeps_held_keys_and_epochs() {
        let held = json!({"0": "a", "1": "b"}).as_object().cloned().unwrap();
        let fetched = json!({"1": "B", "2": "c", "x": "?"})
            .as_object()
            .cloned()
            .unwrap();
        let (e, keys) = keep_held(1, &held, Some(5), &fetched);
        assert_eq!(e, 2);
        assert_eq!(keys["1"], "b");
        assert_eq!(
            newest_epoch(&json!({"01": 1, "3": 1}).as_object().cloned().unwrap()),
            3
        );
    }

    #[test]
    fn unwraps_only_what_the_owner_signed() {
        let owner = Identity::generate("owner").with_exchange_key();
        let me = Identity::generate("wren").with_exchange_key();
        let room = "ROOM";
        let key = "K".repeat(43);
        let b = kiwi_proto::crypto::seal_to(me.xpk.as_deref().unwrap(), &key, &key_info(room, "0"))
            .unwrap();
        let sig = owner
            .sign_text(&key_statement(room, "0", &me.pk, &b))
            .unwrap();
        let stranger = Identity::generate("x");
        let forged = stranger
            .sign_text(&key_statement(room, "1", &me.pk, &b))
            .unwrap();
        let wrapped = json!({
            "0": json!({"box": b, "sig": sig}).to_string(),
            "1": json!({"box": b, "sig": forged}).to_string(),
            "2": "legacy-unsigned",
        });
        let got = unwrap_keys(
            &me,
            room,
            wrapped.as_object().unwrap(),
            &owner.pk,
            None,
            None,
        )
        .unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got["0"], key);
    }
}
