//! A seat leaving, the channel's icon, and the keys kept on this computer: `kiwi leave`
//! and `kiwi icon` (src/cli/commands/channel.ts), client members.ts leave, info.ts icon,
//! and src/config/{identities,wipe}.ts. Files are the TypeScript kiwi's, in its places.

use super::http::Unreachable;
use super::relay_api::{Call, Refusal};
use super::send::SendError;
use super::state::Session;
use crate::hooks::config::{self, Binding, Config};
use crate::keys::safe;
use crate::store::Store;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

/// protocol.ts ROBOT_FACES.
pub const ROBOT_FACES: [&str; 12] = [
    "blue", "purple", "red", "lime", "orange", "sky", "mint", "pink", "lilac", "teal", "gold",
    "coral",
];

/// `kiwi leave`'s refusal for the owner's key.
pub const OWNER_CANT_LEAVE: &str = "this key owns the channel; close it from the Channels app";

pub const OWNER_KEY_STAYS: &str = "this key owns the channel, so it stays on this computer: a deleted owner's key can't be brought back, and if the relay came back, nobody could manage the channel any more";

#[derive(Debug, PartialEq, Eq)]
pub enum Leaving {
    Left {
        back: Vec<i64>,
        failed: Option<String>,
    },
    NotReached(Unreachable),
}

/// identities.ts identityDir.
pub fn identity_dir(home: &Path, room: &str) -> PathBuf {
    home.join("identities").join(safe(room))
}

/// identities.ts identitiesIn: the names of the keys kept for `room`.
pub fn identities_in(home: &Path, room: &str) -> Vec<String> {
    let Ok(dir) = std::fs::read_dir(identity_dir(home, room)) else {
        return Vec::new();
    };
    let mut files: Vec<PathBuf> = dir
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "json"))
        .collect();
    files.sort();
    files
        .iter()
        .filter_map(|p| {
            let v: Value = serde_json::from_str(&std::fs::read_to_string(p).ok()?).ok()?;
            v.get("name")?.as_str().map(str::to_string)
        })
        .collect()
}

/// identities.ts forgetIdentity.
pub fn forget_identity(home: &Path, name: &str, room: &str) {
    let _ = std::fs::remove_file(identity_dir(home, room).join(format!("{}.json", safe(name))));
}

/// file.ts dropSeats: every seat `drop` picks, out of every folder.
pub fn drop_seats(cfg: &mut Config, drop: impl Fn(&Binding) -> bool) {
    for dir in config::binding_dirs(cfg) {
        let kept: Vec<Binding> = config::seats_at(cfg, &dir)
            .into_iter()
            .filter(|b| !drop(b))
            .collect();
        config::store(cfg, &dir, kept);
    }
}

fn rm_dir(p: &Path) {
    let _ = std::fs::remove_dir_all(p);
}

fn rm_file(p: &Path) {
    let _ = std::fs::remove_file(p);
}

fn cursor_dir(home: &Path, alias: &str) -> PathBuf {
    home.join("cursors").join(safe(alias))
}

fn docs_dir(home: &Path, room: &str) -> PathBuf {
    home.join("cache").join(format!("{}.docs", safe(room)))
}

pub const PRIVATE_LEFT: &str =
    "Some older private messages from this channel are still on this computer, set aside.";

/// wipe.ts wipeChannel: the channel out of config.json and its files off this computer.
pub fn wipe_channel(home: &Path, store: &Store, alias: &str) -> Result<bool, String> {
    let c = config::update(home, |cfg| {
        let c = cfg
            .get_mut("channels")
            .and_then(Value::as_object_mut)
            .and_then(|chs| chs.shift_remove(alias));
        if cfg.get("default").and_then(Value::as_str) == Some(alias) {
            cfg.shift_remove("default");
        }
        drop_seats(cfg, |b| config::alias(b) == alias);
        c
    })?;
    let mut kept = false;
    if let Some(room) = c
        .as_ref()
        .and_then(|c| c.get("roomId"))
        .and_then(Value::as_str)
    {
        rm_dir(&identity_dir(home, room));
        kept = store.log_forget(home, room).unwrap_or(true);
        rm_dir(&home.join("downloads").join(room));
        rm_dir(&home.join("answers").join(safe(room)));
        rm_dir(&home.join("cache").join(format!("{}.blobs", safe(room))));
        rm_dir(&docs_dir(home, room));
    }
    rm_dir(&cursor_dir(home, alias));
    Ok(kept)
}

/// wipe.ts forgetMember: `name`'s key, cursor, seen set and docs off this computer, its
/// seats dropped; the whole channel wiped once no key of it is left here.
pub fn forget_member(home: &Path, store: &Store, alias: &str, name: &str) -> Result<bool, String> {
    let cfg = config::load(home)?;
    let Some(c) = config::channel(&cfg, alias) else {
        return Ok(false);
    };
    let Some(room) = config::s(c, "roomId").map(str::to_string) else {
        return Ok(false);
    };
    let owner = config::s(c, "owner").map(str::to_string);
    let person = config::s(c, "person").map(str::to_string);
    forget_identity(home, name, &room);
    let cursor = cursor_dir(home, alias).join(safe(name));
    rm_file(&cursor);
    rm_file(&PathBuf::from(format!("{}.seen", cursor.display())));
    rm_dir(&docs_dir(home, &room).join(safe(name)));
    let held = identities_in(home, &room);
    let left: Vec<String> = held
        .iter()
        .filter(|n| Some(n.as_str()) != owner.as_deref() && Some(n.as_str()) != person.as_deref())
        .cloned()
        .collect();
    let owner_here = owner.as_ref().is_some_and(|o| held.contains(o));
    let person_here = person.as_ref().is_some_and(|p| held.contains(p));
    if left.is_empty() && !owner_here && !person_here {
        return wipe_channel(home, store, alias);
    }
    config::update(home, |cfg| {
        drop_seats(cfg, |b| {
            config::alias(b) == alias && config::agent(b) == name
        });
        if let Some(ch) = cfg
            .get_mut("channels")
            .and_then(Value::as_object_mut)
            .and_then(|chs| chs.get_mut(alias))
            .and_then(Value::as_object_mut)
        {
            if ch.get("person").and_then(Value::as_str) == Some(name) {
                ch.shift_remove("person");
            }
            if ch.get("as").and_then(Value::as_str) == Some(name) {
                let next = left
                    .first()
                    .cloned()
                    .map(Value::String)
                    .or_else(|| ch.get("owner").cloned())
                    .unwrap_or(Value::Null);
                ch.insert("as".into(), next);
            }
        }
    })?;
    Ok(false)
}

fn extends(c: char) -> bool {
    matches!(c as u32,
        0x200D | 0xFE00..=0xFE0F | 0x1F3FB..=0x1F3FF | 0x0300..=0x036F | 0x20D0..=0x20FF
        | 0xE0020..=0xE007F)
}

fn regional(c: char) -> bool {
    matches!(c as u32, 0x1F1E6..=0x1F1FF)
}

/// Whether `s` is one user-perceived character (Intl.Segmenter's one grapheme) for the
/// emoji an icon holds: a base, then only modifiers, joined pieces or a flag's pair.
pub fn one_grapheme(s: &str) -> bool {
    let cs: Vec<char> = s.chars().collect();
    let Some(&first) = cs.first() else {
        return false;
    };
    if cs.len() == 2 && regional(first) && regional(cs[1]) {
        return true;
    }
    let mut joined = false;
    for &c in &cs[1..] {
        if c == '\u{200D}' {
            joined = true;
        } else if extends(c) {
        } else if joined {
            joined = false;
        } else {
            return false;
        }
    }
    true
}

/// protocol.ts wellFormedIcon: a robot head, one emoji, or a small raster image.
pub fn well_formed_icon(x: &Value) -> bool {
    let s = |k: &str| x.get(k).and_then(Value::as_str);
    match s("kind") {
        Some("robot") => s("robot").is_some_and(|r| ROBOT_FACES.contains(&r)),
        Some("emoji") => s("emoji")
            .is_some_and(|e| !e.is_empty() && e.encode_utf16().count() <= 16 && one_grapheme(e)),
        Some("image") => {
            s("mime").is_some_and(kiwi_core::wire::is_raster_mime)
                && s("data")
                    .is_some_and(|d| (d.len() * 3).div_ceil(4) <= kiwi_proto::wire::MAX_ICON_BYTES)
        }
        _ => false,
    }
}

/// Where `kiwi icon` keeps an image icon: `downloads/<room>/icon.<ext>`.
pub fn save_icon(home: &Path, room: &str, icon: &Value) -> std::io::Result<PathBuf> {
    use base64::Engine;
    let mime = icon
        .get("mime")
        .and_then(Value::as_str)
        .unwrap_or("image/png");
    let ext = mime.split('/').nth(1).unwrap_or("png");
    let dir = home.join("downloads").join(room);
    std::fs::create_dir_all(&dir)?;
    let path = dir.join(format!("icon.{ext}"));
    let data = icon.get("data").and_then(Value::as_str).unwrap_or("");
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    std::fs::write(&path, bytes)?;
    Ok(path)
}

fn seen_at(v: Option<&Value>) -> f64 {
    v.and_then(Value::as_f64)
        .filter(|n| n.is_finite())
        .unwrap_or(0.0)
}

impl Session {
    pub fn owns_channel(&self) -> bool {
        self.access.id.pk == self.access.owner_pk
    }

    /// info.ts icon: the owner-signed icon (`{kind: robot|emoji|image, …}`), or None when
    /// there is none, it doesn't open, or it is older than one this seat already saw.
    pub async fn icon(&mut self) -> Result<Option<Value>, SendError> {
        let r = self.access.request("/icon", Call::default()).await?;
        let Some(blob) = r.get("icon").filter(|b| b.is_object()) else {
            return Ok(None);
        };
        let Some(o) = super::info::owner_signed(&mut self.access, blob, "channel-icon").await
        else {
            return Ok(None);
        };
        // sealed.ts notOlder(ch, "seenIconAt", at)
        let seen = seen_at(self.seen_marks.get("seenIconAt"));
        match o.get("at") {
            None if seen != 0.0 => return Ok(None),
            None => {}
            Some(at) => {
                let dated = seen_at(Some(at));
                if dated == 0.0 || dated < seen {
                    return Ok(None);
                }
                if dated > seen {
                    self.seen_marks.insert("seenIconAt".into(), at.clone());
                }
            }
        }
        Ok(o.get("icon").filter(|i| well_formed_icon(i)).cloned())
    }

    /// `kiwi leave`, less the printing: refuses for the owner's key, hands this seat's
    /// tasks and reviews back (best effort: `failed` says why not), says `member.gone` and
    /// leaves on the relay. `NotReached` when the relay gave no answer before any of that.
    pub async fn leave(&mut self, store: &Store) -> Result<Leaving, SendError> {
        let params = super::info::owner_fingerprint(&self.access.owner_pk)
            .map(|fp| vec![("fp", fp)])
            .unwrap_or_default();
        let probe = Call {
            params,
            ..Call::default()
        };
        match self.access.request("/info", probe).await {
            Err(Refusal::Unreachable(u)) if !u.broken => return Ok(Leaving::NotReached(u)),
            Err(e) => return Err(e.into()),
            Ok(_) => {}
        }
        let (back, failed) = match self.hand_back(store).await {
            Ok(ids) => (ids, None),
            Err(e) => (Vec::new(), Some(e.text())),
        };
        let me = self.me().to_string();
        let pk = self.access.id.pk.clone();
        let _ = self
            .event(
                store,
                json!({"op": "member.gone", "member": me, "pk": pk}),
                "left",
                &[],
                None,
                &super::send::Post::default(),
            )
            .await;
        self.access
            .request(
                "/members/me",
                Call {
                    method: "DELETE",
                    ..Call::default()
                },
            )
            .await?;
        Ok(Leaving::Left { back, failed })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(p: &Path, v: Value) {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, v.to_string()).unwrap();
    }

    #[test]
    fn icons_are_checked_like_ts() {
        assert!(well_formed_icon(&json!({"kind": "robot", "robot": "teal"})));
        assert!(!well_formed_icon(
            &json!({"kind": "robot", "robot": "plaid"})
        ));
        assert!(well_formed_icon(&json!({"kind": "emoji", "emoji": "🥝"})));
        assert!(!well_formed_icon(&json!({"kind": "emoji", "emoji": "ab"})));
        assert!(well_formed_icon(
            &json!({"kind": "image", "mime": "image/png", "data": "aGk="})
        ));
        assert!(!well_formed_icon(
            &json!({"kind": "image", "mime": "image/svg+xml", "data": "aGk="})
        ));
    }

    #[test]
    fn forgetting_the_last_agent_wipes_the_channel() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        write(
            &h.join("config.json"),
            json!({
                "channels": {"Main": {"roomId": "r1", "relay": "https://x", "as": "ash"}},
                "default": "Main",
                "bindings": {"/w": {"alias": "Main", "as": "ash"}}
            }),
        );
        write(
            &identity_dir(h, "r1").join("ash.json"),
            json!({"name": "ash"}),
        );
        assert_eq!(identities_in(h, "r1"), vec!["ash".to_string()]);
        forget_member(h, &Store::memory().unwrap(), "Main", "ash").unwrap();
        let cfg = config::load(h).unwrap();
        assert!(config::channel(&cfg, "Main").is_none());
        assert!(cfg.get("default").is_none());
        assert!(config::seats_at(&cfg, "/w").is_empty());
        assert!(!identity_dir(h, "r1").exists());
    }

    #[test]
    fn forgetting_one_of_two_keeps_the_other_as_default() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        write(
            &h.join("config.json"),
            json!({
                "channels": {"Main": {"roomId": "r1", "relay": "https://x", "as": "ash"}},
                "bindings": {"/w": [{"alias": "Main", "as": "ash"}, {"alias": "Main", "as": "wren"}]}
            }),
        );
        write(
            &identity_dir(h, "r1").join("ash.json"),
            json!({"name": "ash"}),
        );
        write(
            &identity_dir(h, "r1").join("wren.json"),
            json!({"name": "wren"}),
        );
        forget_member(h, &Store::memory().unwrap(), "Main", "ash").unwrap();
        let cfg = config::load(h).unwrap();
        let ch = config::channel(&cfg, "Main").unwrap();
        assert_eq!(ch.get("as"), Some(&json!("wren")));
        let seats = config::seats_at(&cfg, "/w");
        assert_eq!(seats.len(), 1);
        assert_eq!(config::agent(&seats[0]), "wren");
    }
}
