//! Port of packages/core/src/snapshot.ts: the channel snapshot the relay keeps (`/snapshot`),
//! a fold base the owner seals so members resume a fold from it. The pure parts: the
//! envelope's shape, what it is sealed and signed against, and reading the opened
//! plaintext back into a `FoldBase` for `fold_with_base`.
//!
//! `open_snapshot` is the whole of `openSnapshot`, in its order: check the envelope with
//! `well_formed_snapshot`, verify the owner's signature over `statement` (whose `sealed` is
//! the base64url SHA-256 of `"{iv}.{ct}"`), open `ct` with the epoch's key against
//! `bound_to`, inflate it (raw deflate, at most `MAX_PLAIN` bytes), check its SHA-256
//! against `hash`, then read the text with `read_snapshot`. The crypto is kiwi-proto's.
//!
//! Sealing one (`sealSnapshot`) isn't here: Rust's deflate writes other bytes than
//! TypeScript's, which is fine for the hash (taken over the plaintext) but not tested.
//!
//! Not to be confused with `task_snapshot.rs`, a task's working-tree facts.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use std::io::Read;

use kiwi_proto::b64url;
use kiwi_proto::crypto::{blob_id, open_bytes};
use kiwi_proto::identity::verify;

use crate::base_wire::{
    BASE_WIRE_VERSION, from_wire, outgrown, readable_wire, to_wire, well_formed_wire,
};
use crate::checks::safe_integer;
use crate::js;
use crate::state::types::FoldBase;

/// Largest sealed snapshot (`ct`, in characters) the relay keeps.
pub use kiwi_proto::wire::MAX_SNAPSHOT_LENGTH;

/// Largest plaintext a snapshot opens to.
pub const MAX_PLAIN: usize = 64 * 1024 * 1024;

/// A snapshot as the relay keeps it: the base at log position `n`, sealed under epoch `e`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SealedSnapshot {
    pub n: i64,
    pub e: i64,
    pub iv: String,
    pub ct: String,
    pub hash: String,
    pub sig: String,
}

/// `wellFormedSnapshot`: whether `x` reads as a sealed snapshot.
pub fn well_formed_snapshot(x: &Value) -> bool {
    let Some(s) = x.as_object() else { return false };
    let text = |k: &str| s.get(k).and_then(Value::as_str);
    safe_integer(s.get("n")).is_some_and(|n| n >= 1)
        && safe_integer(s.get("e")).is_some_and(|e| e >= 0)
        && text("iv").is_some()
        && text("ct").is_some_and(|ct| {
            let n = js::len(ct);
            n > 0 && n <= MAX_SNAPSHOT_LENGTH
        })
        && text("hash").is_some()
        && text("sig").is_some()
}

/// The sealed snapshot in `x`, if it is well formed.
pub fn read_sealed_snapshot(x: &Value) -> Option<SealedSnapshot> {
    if !well_formed_snapshot(x) {
        return None;
    }
    Some(SealedSnapshot {
        n: safe_integer(x.get("n"))?,
        e: safe_integer(x.get("e"))?,
        iv: x.get("iv")?.as_str()?.into(),
        ct: x.get("ct")?.as_str()?.into(),
        hash: x.get("hash")?.as_str()?.into(),
        sig: x.get("sig")?.as_str()?.into(),
    })
}

/// `boundTo`: the additional data a snapshot is sealed against.
pub fn bound_to(room: &str, n: i64, e: i64) -> String {
    format!("mc/snapshot\n{room}\n{n}\n{e}")
}

/// `statement`: what the owner signs for a snapshot. `sealed` is the base64url SHA-256
/// of `"{iv}.{ct}"`. Verify it with the owner's `pk` and the snapshot's `sig` added.
pub fn statement(room: &str, n: i64, e: i64, hash: &str, sealed: &str) -> Value {
    json!({"what": "channel-snapshot", "room": room, "n": n, "e": e, "hash": hash, "sealed": sealed})
}

/// The plaintext `sealSnapshot` seals (before canonical JSON and raw deflate).
pub fn snapshot_plain(room: &str, base: &FoldBase) -> Value {
    let mut o = Map::new();
    o.insert("v".into(), Value::from(BASE_WIRE_VERSION));
    o.insert("room".into(), Value::String(room.into()));
    o.insert("base".into(), to_wire(base));
    Value::Object(o)
}

/// The end of `openSnapshot`: the opened, inflated and hash-checked plaintext of snapshot
/// `n` back as the base to fold on from, if it is one this build reads, for this room,
/// and not outgrown.
pub fn read_snapshot(plain: &str, room: &str, n: i64) -> Option<FoldBase> {
    let o: Value = serde_json::from_str(plain).ok()?;
    let v = o.get("v")?;
    let readable = v.as_f64() == Some(5.0) || readable_wire(v);
    if !readable || o.get("room").and_then(Value::as_str) != Some(room) {
        return None;
    }
    let wire = o.get("base")?;
    if !well_formed_wire(wire, n) {
        return None;
    }
    from_wire(wire).filter(|b| !outgrown(b))
}

/// SHA-256, base64url (`digest`). kiwi-proto keeps its `sha256` to itself and shows it
/// only as `blob_id`'s hex, so that is read back into bytes.
fn digest(bytes: &[u8]) -> String {
    let hex = blob_id(bytes);
    let raw: Vec<u8> = (0..hex.len())
        .step_by(2)
        .filter_map(|i| u8::from_str_radix(&hex[i..i + 2], 16).ok())
        .collect();
    b64url(&raw)
}

/// Raw deflate undone, refusing past `cap` bytes (`squeeze` with a DecompressionStream).
fn inflate(packed: &[u8], cap: usize) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    flate2::read::DeflateDecoder::new(packed)
        .take(cap as u64 + 1)
        .read_to_end(&mut out)
        .ok()?;
    (out.len() <= cap).then_some(out)
}

/// `openSnapshot`: the base in the snapshot the relay served (`sealed`), if the owner
/// (`owner_pk`) signed it for this room, one of `keys` (epoch, as text, to the channel key)
/// opens it, and what it opens to is a base this build reads.
pub fn open_snapshot(
    room: &str,
    owner_pk: &str,
    keys: &Map<String, Value>,
    sealed: &Value,
) -> Option<FoldBase> {
    let s = read_sealed_snapshot(sealed)?;
    let key = keys.get(&s.e.to_string())?.as_str()?;
    let mut signed = statement(
        room,
        s.n,
        s.e,
        &s.hash,
        &digest(format!("{}.{}", s.iv, s.ct).as_bytes()),
    );
    signed["pk"] = Value::String(owner_pk.into());
    signed["sig"] = Value::String(s.sig.clone());
    if !verify(&signed) {
        return None;
    }
    let packed = open_bytes(key, &s.iv, &s.ct, &bound_to(room, s.n, s.e))?;
    let plain = inflate(&packed, MAX_PLAIN)?;
    if digest(&plain) != s.hash {
        return None;
    }
    // TextDecoder: invalid UTF-8 as U+FFFD, a leading byte order mark dropped.
    let text = String::from_utf8_lossy(&plain);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    read_snapshot(text, room, s.n)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_sealed_snapshot_reads_only_in_its_shape() {
        let ok = json!({"n": 1, "e": 0, "iv": "i", "ct": "c", "hash": "h", "sig": "s"});
        assert!(well_formed_snapshot(&ok));
        assert_eq!(read_sealed_snapshot(&ok).unwrap().n, 1);
        let with = |k: &str, v: Value| {
            let mut s = ok.clone();
            s[k] = v;
            s
        };
        assert!(!well_formed_snapshot(&with("n", json!(0))));
        assert!(!well_formed_snapshot(&with("n", json!(1.5))));
        assert!(!well_formed_snapshot(&with("e", json!(-1))));
        assert!(!well_formed_snapshot(&with("ct", json!(""))));
        assert!(!well_formed_snapshot(&with(
            "ct",
            json!("c".repeat(MAX_SNAPSHOT_LENGTH + 1))
        )));
        assert!(well_formed_snapshot(&with(
            "ct",
            json!("c".repeat(MAX_SNAPSHOT_LENGTH))
        )));
        assert!(!well_formed_snapshot(&with("sig", json!(null))));
        assert!(!well_formed_snapshot(&json!(null)));
        assert_eq!(bound_to("r", 3, 1), "mc/snapshot\nr\n3\n1");
    }

    #[test]
    fn a_plaintext_for_another_room_or_an_unknown_version_is_no_base() {
        assert_eq!(read_snapshot("not json", "r", 1), None);
        assert_eq!(read_snapshot("null", "r", 1), None);
        assert_eq!(
            read_snapshot(r#"{"v":6,"room":"r","base":{}}"#, "r", 1),
            None
        );
        assert_eq!(
            read_snapshot(r#"{"v":8,"room":"q","base":{}}"#, "r", 1),
            None
        );
        assert_eq!(
            read_snapshot(r#"{"v":8,"room":"r","base":{"n":1}}"#, "r", 1),
            None
        );
    }
}
