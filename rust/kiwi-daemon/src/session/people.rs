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
use serde_json::{Map, Value, json};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// protocol.ts ROBOT_FACES.
pub const ROBOT_FACES: [&str; 12] = [
    "blue", "purple", "red", "lime", "orange", "sky", "mint", "pink", "lilac", "teal", "gold",
    "coral",
];

pub fn owner_cant_leave(flags: &str) -> String {
    format!(
        "this key owns the channel; close it from the Channels app. If its relay is gone for good, `kiwi leave --here {flags}` sets the channel aside on this computer and keeps the key"
    )
}

#[derive(Debug, PartialEq, Eq)]
pub enum RelayHas {
    Yes,
    No,
    Away(String),
}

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

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Keys {
    pub names: Vec<String>,
    pub unread: Vec<PathBuf>,
}

pub fn keys_in(home: &Path, room: &str) -> Keys {
    let at = identity_dir(home, room);
    let dir = match std::fs::read_dir(&at) {
        Ok(dir) => dir,
        Err(e) if e.kind() == ErrorKind::NotFound => return Keys::default(),
        Err(_) => {
            return Keys {
                names: Vec::new(),
                unread: vec![at],
            };
        }
    };
    let mut files: Vec<PathBuf> = dir
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "json"))
        .collect();
    files.sort();
    let mut keys = Keys::default();
    for p in files {
        let name = std::fs::read_to_string(&p)
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .and_then(|v| v.get("name")?.as_str().map(str::to_string))
            .filter(|n| !n.is_empty());
        match name {
            Some(name) => keys.names.push(name),
            None if p.exists() => keys.unread.push(p),
            None => {}
        }
    }
    keys
}

/// identities.ts identitiesIn: the names of the keys kept for `room`.
pub fn identities_in(home: &Path, room: &str) -> Vec<String> {
    keys_in(home, room).names
}

#[derive(Debug, PartialEq, Eq)]
pub enum OwnerKey {
    Named(String),
    Unread,
    NotHere,
}

pub fn owner_key(home: &Path, alias: &str) -> OwnerKey {
    let Ok(cfg) = config::load(home) else {
        return OwnerKey::Unread;
    };
    let Some(c) = config::channel(&cfg, alias) else {
        return OwnerKey::NotHere;
    };
    let (Some(room), Some(pk)) = (config::s(c, "roomId"), config::s(c, "ownerPk")) else {
        return OwnerKey::Unread;
    };
    let keys = keys_in(home, room);
    let named = keys.names.into_iter().find(|name| {
        let path = identity_dir(home, room).join(format!("{}.json", safe(name)));
        std::fs::read_to_string(path)
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .is_some_and(|v| v.get("pk").and_then(Value::as_str) == Some(pk))
    });
    match named {
        Some(name) => OwnerKey::Named(name),
        None if keys.unread.is_empty() => OwnerKey::NotHere,
        None => OwnerKey::Unread,
    }
}

const ASIDE: &str = "aside";

fn free_name(name: &str, taken: &Map<String, Value>) -> String {
    if !taken.contains_key(name) {
        return name.to_string();
    }
    (2..)
        .map(|n| format!("{name}-{n}"))
        .find(|n| !taken.contains_key(n))
        .unwrap_or_default()
}

fn channels_in(cfg: &Config) -> Map<String, Value> {
    cfg.get("channels")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

fn aside_in(cfg: &Config) -> Result<Map<String, Value>, String> {
    match cfg.get(ASIDE) {
        None | Some(Value::Null) => Ok(Map::new()),
        Some(Value::Object(m)) => Ok(m.clone()),
        Some(_) => Err(
            "the channels set aside in config.json can't be read, so nothing was changed".into(),
        ),
    }
}

pub fn set_aside(home: &Path, alias: &str) -> Result<String, String> {
    config::update(home, |cfg| {
        let mut aside = aside_in(cfg)?;
        let mut channels = channels_in(cfg);
        let entry = channels
            .shift_remove(alias)
            .ok_or_else(|| format!("unknown channel \"{alias}\""))?;
        let name = free_name(alias, &aside);
        aside.insert(name.clone(), entry);
        cfg.insert("channels".into(), Value::Object(channels));
        cfg.insert(ASIDE.into(), Value::Object(aside));
        if cfg.get("default").and_then(Value::as_str) == Some(alias) {
            cfg.shift_remove("default");
        }
        drop_seats(cfg, |b| config::alias(b) == alias);
        Ok(name)
    })?
}

pub fn restore_aside(home: &Path, name: &str) -> Result<String, String> {
    config::update(home, |cfg| {
        let mut aside = aside_in(cfg)?;
        let mut channels = channels_in(cfg);
        let entry = aside
            .get(name)
            .ok_or_else(|| {
                format!("no channel \"{name}\" is set aside on this computer (see: kiwi channels)")
            })?
            .clone();
        let part = |k: &str| entry.get(k).and_then(Value::as_str);
        let (Some(room), Some(_), Some(_)) = (part("roomId"), part("relay"), part("ownerPk"))
        else {
            return Err(format!(
                "what is kept of \"{name}\" in config.json can't be read, so nothing was changed"
            ));
        };
        if let Some((alias, _)) = channels
            .iter()
            .find(|(_, c)| c.get("roomId").and_then(Value::as_str) == Some(room))
        {
            return Err(format!(
                "this computer is already in that channel as \"{alias}\", so nothing was changed"
            ));
        }
        let alias = free_name(name, &channels);
        channels.insert(alias.clone(), entry);
        aside.shift_remove(name);
        cfg.insert("channels".into(), Value::Object(channels));
        match aside.is_empty() {
            true => {
                cfg.shift_remove(ASIDE);
            }
            false => {
                cfg.insert(ASIDE.into(), Value::Object(aside));
            }
        }
        Ok(alias)
    })?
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

#[derive(Default)]
struct Deleting {
    failed: Vec<String>,
}

impl Deleting {
    fn note(&mut self, p: &Path, done: std::io::Result<()>) {
        if let Err(e) = done
            && e.kind() != ErrorKind::NotFound
        {
            self.failed.push(format!("{} ({e})", p.display()));
        }
    }

    fn dir(&mut self, p: &Path) {
        self.note(p, std::fs::remove_dir_all(p));
    }

    fn file(&mut self, p: &Path) {
        self.note(p, std::fs::remove_file(p));
    }

    fn all_gone(self) -> Result<(), String> {
        match self.failed.is_empty() {
            true => Ok(()),
            false => Err(format!("couldn't delete {}", self.failed.join(", "))),
        }
    }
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
    let mut files = Deleting::default();
    if let Some(room) = c
        .as_ref()
        .and_then(|c| c.get("roomId"))
        .and_then(Value::as_str)
    {
        files.dir(&identity_dir(home, room));
        match store.log_forget(home, room) {
            Ok(aside) => kept = aside,
            Err(e) => files.failed.push(format!("the channel's messages ({e})")),
        }
        files.dir(&home.join("downloads").join(room));
        files.note(
            &home.join("answers").join(safe(room)),
            super::answers::forget(home, room),
        );
        files.dir(&home.join("cache").join(format!("{}.blobs", safe(room))));
        files.dir(&docs_dir(home, room));
    }
    files.dir(&cursor_dir(home, alias));
    store.drop_waits(alias, None);
    files.all_gone().map(|()| kept)
}

/// wipe.ts forgetMember: `name`'s key, cursor, seen set and docs off this computer, its
/// seats dropped; the whole channel wiped once no key of it is left here. A key file that
/// can't be read is somebody's, so it keeps the channel.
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
    let mut key = Deleting::default();
    key.file(&identity_dir(home, &room).join(format!("{}.json", safe(name))));
    key.all_gone()
        .map_err(|e| format!("{e}, so nothing was forgotten"))?;
    let but = |e: String| format!("{name}'s key is deleted, but Kiwi {e}");
    let mut files = Deleting::default();
    let cursor = cursor_dir(home, alias).join(safe(name));
    files.file(&cursor);
    files.file(&PathBuf::from(format!("{}.seen", cursor.display())));
    files.dir(&docs_dir(home, &room).join(safe(name)));
    let Keys {
        names: held,
        unread,
    } = keys_in(home, &room);
    let left: Vec<String> = held
        .iter()
        .filter(|n| Some(n.as_str()) != owner.as_deref() && Some(n.as_str()) != person.as_deref())
        .cloned()
        .collect();
    let owner_here = owner.as_ref().is_some_and(|o| held.contains(o));
    let person_here = person.as_ref().is_some_and(|p| held.contains(p));
    if left.is_empty() && !owner_here && !person_here && unread.is_empty() {
        let kept = wipe_channel(home, store, alias).map_err(but)?;
        return files.all_gone().map(|()| kept).map_err(but);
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
    store.drop_waits(alias, Some(name));
    files.all_gone().map(|()| false).map_err(but)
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

    pub async fn relay_has(&mut self, within: Duration) -> RelayHas {
        let params = super::info::owner_fingerprint(&self.access.owner_pk)
            .map(|fp| vec![("fp", fp)])
            .unwrap_or_default();
        let probe = Call {
            params,
            ..Call::default()
        };
        let owner = self.access.owner_pk.clone();
        match tokio::time::timeout(within, self.access.request("/info", probe)).await {
            Err(_) => RelayHas::Away(format!("no answer in {} s", within.as_secs())),
            Ok(Ok(v)) if v.get("ownerPk").and_then(Value::as_str) == Some(owner.as_str()) => {
                RelayHas::Yes
            }
            Ok(Ok(_)) => RelayHas::Away("what answers there isn't the relay".into()),
            Ok(Err(Refusal::Gone(_))) => RelayHas::No,
            Ok(Err(Refusal::Relay(e))) if e.tagged => RelayHas::Yes,
            Ok(Err(Refusal::Unreachable(u))) => RelayHas::Away(u.why),
            Ok(Err(e)) => RelayHas::Away(e.text()),
        }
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
    use crate::session::cache::Change;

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

    fn one_agent(h: &Path) {
        let ch = json!({"roomId": "r1", "relay": "https://x", "as": "ash"});
        write(&h.join("config.json"), json!({ "channels": {"Main": ch} }));
        let ash = identity_dir(h, "r1").join("ash.json");
        write(&ash, json!({"name": "ash"}));
    }

    #[test]
    fn a_key_that_cannot_be_read_keeps_the_channel() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        for torn in ["{ torn", "{}", "[]"] {
            one_agent(h);
            let theirs = identity_dir(h, "r1").join("boss.json");
            std::fs::write(&theirs, torn).unwrap();
            let store = Store::memory().unwrap();
            store.log_append("r1", &[json!({"seq": 1})]).unwrap();
            assert_eq!(forget_member(h, &store, "Main", "ash"), Ok(false));
            assert_eq!(keys_in(h, "r1").unread, vec![theirs]);
            assert_eq!(store.log_last("r1").unwrap(), 1);
            let cfg = config::load(h).unwrap();
            assert!(config::channel(&cfg, "Main").is_some());
        }
    }

    #[test]
    fn what_could_not_be_deleted_is_said() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        one_agent(h);
        let downloads = h.join("downloads").join("r1");
        write(&downloads, json!("a file where a folder belongs"));
        let store = Store::memory().unwrap();
        let why = forget_member(h, &store, "Main", "ash").unwrap_err();
        assert!(why.contains("ash's key is deleted, but"), "{why}");
        assert!(why.contains(&downloads.display().to_string()), "{why}");

        one_agent(h);
        let key = identity_dir(h, "r1").join("ash.json");
        std::fs::remove_file(&key).unwrap();
        std::fs::create_dir(&key).unwrap();
        let why = forget_member(h, &store, "Main", "ash").unwrap_err();
        assert!(why.ends_with("so nothing was forgotten"), "{why}");
        assert!(config::channel(&config::load(h).unwrap(), "Main").is_some());
    }

    #[test]
    fn a_read_that_ends_after_the_leave_writes_nothing_back() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let store = Store::memory().unwrap();
        let said = [json!({"seq": 1, "body": "hello"})];
        one_agent(h);
        store.log_append("r1", &said).unwrap();
        forget_member(h, &store, "Main", "ash").unwrap();

        store.log_append("r1", &said).unwrap();
        let merge = Change::Merge { rows: &said };
        assert!(!store.log_change("r1", merge).unwrap());
        store
            .put_doc_of("r1", "records:r1", "pk", &said[0])
            .unwrap();
        assert_eq!(store.log_last("r1").unwrap(), 0);
        assert!(store.doc("records:r1", "pk").unwrap().is_none());

        one_agent(h);
        store.log_append("r1", &said).unwrap();
        assert_eq!(store.log_last("r1").unwrap(), 1, "back with a new key");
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
