//! The relay's answers to `/members` and `/info`, kept per room with their etag, so a later
//! read sends If-None-Match and an unchanged answer comes back as a 304 (relay.ts
//! fileAnswerMemory: `answers/<room>/<what>.json`).

use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

static WRITING: Mutex<()> = Mutex::new(());

fn dir(home: &Path, room: &str) -> PathBuf {
    home.join("answers").join(crate::keys::safe(room))
}

/// Delete what is kept for `room`; nothing is kept again until a key for it is here.
pub fn forget(home: &Path, room: &str) -> std::io::Result<()> {
    let _one = WRITING.lock().unwrap_or_else(|p| p.into_inner());
    std::fs::remove_dir_all(dir(home, room))
}

/// The kept answer for `what` in `room`: its etag and data.
pub fn get(room: &str, what: &str) -> Option<(String, Value)> {
    let text =
        std::fs::read_to_string(dir(&crate::paths::kiwi_home(), room).join(format!("{what}.json")))
            .ok()?;
    let v: Value = serde_json::from_str(&text).ok()?;
    let etag = v.get("etag")?.as_str()?.to_string();
    let data = v.get("data").filter(|d| d.is_object())?.clone();
    Some((etag, data))
}

/// Keep `data` as the answer for `what` in `room`, with its etag. A failed write only means
/// the next read is a full one.
pub fn set(room: &str, what: &str, etag: &str, data: &Value) {
    set_in(&crate::paths::kiwi_home(), room, what, etag, data);
}

pub(super) fn set_in(home: &Path, room: &str, what: &str, etag: &str, data: &Value) {
    let _one = WRITING.lock().unwrap_or_else(|p| p.into_inner());
    if !super::people::still_here(home, room) {
        return;
    }
    let file = dir(home, room).join(format!("{what}.json"));
    let body = serde_json::json!({ "etag": etag, "data": data }).to_string();
    let _ = crate::paths::write_note(&file, body.as_bytes());
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn an_answer_that_comes_after_the_leave_is_not_kept() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let keys = super::super::people::identity_dir(h, "ROOM");
        let kept = || dir(h, "ROOM").join("info.json").exists();
        let answers = || set_in(h, "ROOM", "info", "1", &json!({}));
        let channels = json!({ "channels": { "main": { "roomId": "ROOM" } } }).to_string();
        std::fs::write(h.join("config.json"), channels).unwrap();
        let joins = || {
            std::fs::create_dir_all(&keys).unwrap();
            std::fs::write(keys.join("ash.json"), r#"{"name":"ash","pk":"ash-pk"}"#).unwrap();
        };
        joins();
        answers();
        assert!(kept());
        std::fs::remove_dir_all(&keys).unwrap();
        forget(h, "ROOM").unwrap();
        answers();
        assert!(!kept());
        joins();
        answers();
        assert!(kept(), "back in the channel");
    }

    #[test]
    fn an_answer_for_a_channel_that_is_not_listed_is_not_kept_although_a_key_is_there() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let keys = super::super::people::identity_dir(h, "ROOM");
        std::fs::create_dir_all(&keys).unwrap();
        std::fs::write(keys.join("ash.json"), r#"{"name":"ash","pk":"ash-pk"}"#).unwrap();
        for (channels, kept) in [
            (json!({}), false),
            (json!({ "main": { "roomId": "ROOM" } }), true),
        ] {
            let cfg = json!({ "channels": channels }).to_string();
            std::fs::write(h.join("config.json"), cfg).unwrap();
            set_in(h, "ROOM", "info", "1", &json!({}));
            assert_eq!(dir(h, "ROOM").join("info.json").exists(), kept);
        }
    }
}
