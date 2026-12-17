//! The relay's answers to `/members` and `/info`, kept per room with their etag, so a later
//! read sends If-None-Match and an unchanged answer comes back as a 304 (relay.ts
//! fileAnswerMemory: `answers/<room>/<what>.json`).

use serde_json::Value;
use std::path::PathBuf;

fn path(room: &str, what: &str) -> PathBuf {
    crate::paths::kiwi_home()
        .join("answers")
        .join(crate::keys::safe(room))
        .join(format!("{what}.json"))
}

/// The kept answer for `what` in `room`: its etag and data.
pub fn get(room: &str, what: &str) -> Option<(String, Value)> {
    let text = std::fs::read_to_string(path(room, what)).ok()?;
    let v: Value = serde_json::from_str(&text).ok()?;
    let etag = v.get("etag")?.as_str()?.to_string();
    let data = v.get("data").filter(|d| d.is_object())?.clone();
    Some((etag, data))
}

/// Keep `data` as the answer for `what` in `room`, with its etag. A failed write only means
/// the next read is a full one.
pub fn set(room: &str, what: &str, etag: &str, data: &Value) {
    let p = path(room, what);
    if let Some(dir) = p.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let body = serde_json::json!({ "etag": etag, "data": data }).to_string();
    let _ = std::fs::write(&p, body);
}
