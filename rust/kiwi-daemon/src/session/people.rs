//! A seat leaving, the channel's icon, and the keys kept on this computer: `kiwi leave`
//! and `kiwi icon` (src/cli/commands/channel.ts), client members.ts leave, info.ts icon,
//! and src/config/{identities,wipe}.ts. Files are the TypeScript kiwi's, in its places.

use super::http::Unreachable;
use super::key_files::{
    Stuck, Why, is_there, key_stays, key_still, keys_fit, keys_staying, leave_key,
};
use super::relay_api::{Call, Gone, NOT_THE_RELAY, Refusal};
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
    Errors(String),
    Stalled(String),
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

pub use super::key_files::identity_dir;

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Keys {
    pub names: Vec<String>,
    pub unread: Vec<PathBuf>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeatKey {
    pub room: String,
    pub pk: String,
}

pub struct Held {
    pub path: PathBuf,
    pub name: String,
    pub pk: Option<String>,
    pub key: Value,
}

pub fn held_at(path: &Path) -> Option<Held> {
    let v: Value = serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()?;
    let part = |k: &str| {
        v.get(k)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    Some(Held {
        path: path.to_path_buf(),
        name: part("name")?,
        pk: part("pk"),
        key: v,
    })
}

pub fn held_in(home: &Path, room: &str) -> (Vec<Held>, Vec<PathBuf>) {
    held_at_dir(&identity_dir(home, room))
}

pub fn held_at_dir(at: &Path) -> (Vec<Held>, Vec<PathBuf>) {
    let dir = match std::fs::read_dir(at) {
        Ok(dir) => dir,
        Err(e) if e.kind() == ErrorKind::NotFound => return (Vec::new(), Vec::new()),
        Err(_) => return (Vec::new(), vec![at.to_path_buf()]),
    };
    let mut files = Vec::new();
    let mut unread = Vec::new();
    for entry in dir {
        match entry {
            Ok(e) => files.push(e.path()),
            Err(_) => unread.push(at.to_path_buf()),
        }
    }
    files.retain(|p| p.extension().is_some_and(|x| x == "json"));
    files.sort();
    let mut held = Vec::new();
    for p in files {
        match held_at(&p) {
            Some(key) if key.pk.is_some() => held.push(key),
            None if std::fs::symlink_metadata(&p)
                .is_err_and(|e| e.kind() == ErrorKind::NotFound) => {}
            _ => unread.push(p),
        }
    }
    (held, unread)
}

pub fn keys_in(home: &Path, room: &str) -> Keys {
    let (held, unread) = held_in(home, room);
    Keys {
        names: held.into_iter().map(|k| k.name).collect(),
        unread,
    }
}

const LEFT: &str = "left";

/// The key `pk` has a file here for `room` although its member left: the file had to stay.
pub fn has_left(cfg: &Config, room: &str, pk: &str) -> bool {
    let keys = cfg.get(LEFT).and_then(|all| all.get(room));
    let mut keys = keys.and_then(Value::as_array).into_iter().flatten();
    keys.any(|k| k.as_str() == Some(pk))
}

pub fn note_left(cfg: &mut Config, room: &str, pk: &str, left: bool) {
    let keys = cfg.get(LEFT).and_then(|all| all.get(room));
    let mut keys = keys.and_then(Value::as_array).cloned().unwrap_or_default();
    keys.retain(|k| k.as_str() != Some(pk));
    if left {
        keys.push(pk.into());
    }
    keep_left(cfg, room, keys);
}

fn keep_left(cfg: &mut Config, room: &str, keys: Vec<Value>) {
    let all = cfg.get(LEFT).and_then(Value::as_object).cloned();
    let mut all = all.unwrap_or_default();
    match keys.is_empty() {
        true => all.shift_remove(room),
        false => all.insert(room.into(), keys.into()),
    };
    match all.is_empty() {
        true => cfg.shift_remove(LEFT),
        false => cfg.insert(LEFT.into(), all.into()),
    };
}

fn is_member(cfg: &Config, room: &str, k: &Held) -> bool {
    k.pk.as_deref().is_some_and(|pk| !has_left(cfg, room, pk))
}

/// The rooms with a key file here whose member left.
pub fn rooms_with_left(home: &Path) -> Vec<String> {
    let cfg = config::load(home).unwrap_or_default();
    let all = cfg.get(LEFT).and_then(Value::as_object);
    all.into_iter().flat_map(Map::keys).cloned().collect()
}

/// Every key file here for `room` can be read and belongs to a member who left.
pub fn all_left(home: &Path, room: &str) -> bool {
    let (held, unread) = held_in(home, room);
    unread.is_empty()
        && config::load(home).is_ok_and(|cfg| !held.iter().any(|k| is_member(&cfg, room, k)))
}

/// `room` is a channel of this computer, and a member who didn't leave it has a key here
/// that can be read.
pub fn still_here(home: &Path, room: &str) -> bool {
    config::load(home).is_ok_and(|cfg| {
        let channels = cfg.get("channels").and_then(Value::as_object);
        channels
            .into_iter()
            .flat_map(Map::values)
            .any(|c| c.get("roomId").and_then(Value::as_str) == Some(room))
            && held_in(home, room)
                .0
                .iter()
                .any(|k| is_member(&cfg, room, k))
    })
}

/// Why `name` can't act in `room`: it left, and only its key file is still here.
pub fn left_here(cfg: &Config, home: &Path, room: &str, name: &str) -> Option<String> {
    let pk = crate::keys::saved_pk(home, room, name)?;
    has_left(cfg, room, &pk)
        .then(|| format!("{name} left this channel on this computer; join again to use it"))
}

/// The same for a channel by its name here, when its room isn't given.
pub fn left_in(
    cfg: &Config,
    home: &Path,
    alias: &str,
    room: Option<&str>,
    name: &str,
) -> Option<String> {
    let named = || config::s(config::channel(cfg, alias)?, "roomId");
    left_here(cfg, home, room.or_else(named)?, name)
}

/// Whether the key file of `name` in `room` is, or may be, a member's.
pub fn has_member_key(home: &Path, room: &str, name: &str) -> bool {
    let path = identity_dir(home, room).join(format!("{}.json", safe(name)));
    let left = |cfg: &Config| crate::keys::pk_in(&path).is_some_and(|pk| has_left(cfg, room, &pk));
    is_there(&path) && !config::load(home).is_ok_and(|cfg| left(&cfg))
}

/// Whether the key of `seat` is no member here any more, also when its file couldn't go.
pub fn gone_here(home: &Path, name: &str, seat: &SeatKey) -> bool {
    !is_there(&super::join::identity_path(home, &seat.room, name))
        || config::load(home).is_ok_and(|cfg| has_left(&cfg, &seat.room, &seat.pk))
}

/// Whether `name` in the channel called `alias` here is still the one with the key of `seat`.
pub fn same_seat(home: &Path, alias: &str, name: &str, seat: &SeatKey) -> bool {
    let here = config::load(home).is_ok_and(|cfg| {
        config::channel(&cfg, alias).and_then(|c| config::s(c, "roomId")) == Some(&seat.room)
    });
    here && crate::keys::saved_pk(home, &seat.room, name).as_ref() == Some(&seat.pk)
}

/// The names of the members of `room` here: whoever has a key file and didn't leave.
pub fn members_in(cfg: &Config, home: &Path, room: &str) -> Vec<String> {
    let mut held = held_in(home, room).0;
    held.retain(|k| is_member(cfg, room, k));
    held.into_iter().map(|k| k.name).collect()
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

fn owner_key(home: &Path, channel: &Map<String, Value>, asking: &str) -> OwnerKey {
    let (Some(room), Some(owner)) = (config::s(channel, "roomId"), config::s(channel, "ownerPk"))
    else {
        return OwnerKey::Unread;
    };
    let (held, unread) = held_in(home, room);
    let certain = unread.is_empty() && held.iter().all(|k| k.pk.is_some());
    match held.into_iter().find(|k| k.pk.as_deref() == Some(owner)) {
        Some(key) if certain || key.name == asking => OwnerKey::Named(key.name),
        None if certain => OwnerKey::NotHere,
        _ => OwnerKey::Unread,
    }
}

fn entry_of<'a>(
    cfg: &'a Config,
    alias: &str,
    room: &str,
    so: &str,
) -> Result<&'a Map<String, Value>, String> {
    config::channel(cfg, alias)
        .filter(|c| config::s(c, "roomId") == Some(room))
        .ok_or_else(|| {
            format!("\"{alias}\" is no longer the channel it was when this began, so {so}")
        })
}

const ASIDE: &str = "aside";

fn free_name(name: &str, own: &Map<String, Value>, other: &Map<String, Value>) -> String {
    if !own.contains_key(name) {
        return name.to_string();
    }
    (2..)
        .map(|n| format!("{name}-{n}"))
        .find(|n| !own.contains_key(n) && !other.contains_key(n))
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

#[cfg(test)]
pub fn seat_here(home: &Path, room: &str, name: &str) -> SeatKey {
    let path = identity_dir(home, room).join(format!("{}.json", safe(name)));
    SeatKey {
        room: room.into(),
        pk: held_at(&path).and_then(|k| k.pk).unwrap_or_default(),
    }
}

pub fn is_aside(cfg: &Config, alias: &str) -> bool {
    cfg.get(ASIDE)
        .and_then(Value::as_object)
        .is_some_and(|m| m.contains_key(alias))
}

pub fn set_aside(home: &Path, alias: &str, owner: &SeatKey) -> Result<String, String> {
    config::update(home, |cfg| {
        let so = "nothing was changed";
        let now = entry_of(cfg, alias, &owner.room, so)?;
        if config::s(now, "ownerPk") != Some(owner.pk.as_str()) {
            return Err(format!("\"{alias}\" has another owner now, so {so}"));
        }
        let mut aside = aside_in(cfg)?;
        let mut channels = channels_in(cfg);
        let entry = channels
            .shift_remove(alias)
            .ok_or_else(|| format!("unknown channel \"{alias}\""))?;
        let name = free_name(alias, &aside, &channels);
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
        let alias = free_name(name, &channels, &aside);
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
    kept: Vec<String>,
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

    fn held(&mut self, p: &Path, remove: fn(&Path) -> std::io::Result<()>) -> Result<(), String> {
        config::last_look()?;
        let done = remove(p);
        if done.is_ok() {
            config::changed(p.display());
        }
        self.note(p, done);
        Ok(())
    }

    fn stuck(&mut self, key: Stuck) {
        match key.why {
            Why::NotCopied(why) => self.kept.push(why),
            Why::NotDeleted(why) => self.failed.push(why),
        }
    }

    fn all_gone(self, but: &str) -> Result<(), String> {
        let (kept, failed) = (self.kept.join(", "), self.failed.join(", "));
        let stays = format!("{kept}, so the key stays where it is");
        match (kept.is_empty(), failed.is_empty()) {
            (true, true) => Ok(()),
            (true, false) => Err(format!("{but}Kiwi couldn't delete {failed}")),
            (false, true) => Err(format!("{stays}; the rest is forgotten here")),
            (false, false) => Err(format!("{stays}; Kiwi also couldn't delete {failed}")),
        }
    }
}

fn cursor_dir(home: &Path, alias: &str) -> PathBuf {
    home.join("cursors").join(safe(alias))
}

fn docs_dir(home: &Path, room: &str) -> PathBuf {
    home.join("cache").join(format!("{}.docs", safe(room)))
}

pub const PRIVATE_LEFT: &str = "Some older private messages from this channel are still on this computer, set aside. To see or delete them: kiwi doctor --old-private";

fn drop_channel(
    home: &Path,
    store: &Store,
    cfg: &mut Config,
    alias: &str,
    files: &mut Deleting,
) -> Result<(), String> {
    let room = config::channel(cfg, alias)
        .and_then(|c| config::s(c, "roomId"))
        .map(str::to_string);
    config::last_look()?;
    if let Some(room) = room {
        let stuck = super::key_files::drop_room_keys(home, cfg, &room)?;
        let left = stuck.iter().map(|k| k.pk.as_str().into()).collect();
        keep_left(cfg, &room, left);
        stuck.into_iter().for_each(|k| files.stuck(k));
    }
    drop_entry(home, store, cfg, alias, files)
}

fn drop_entry(
    home: &Path,
    store: &Store,
    cfg: &mut Config,
    alias: &str,
    files: &mut Deleting,
) -> Result<(), String> {
    if let Some(chs) = cfg.get_mut("channels").and_then(Value::as_object_mut) {
        chs.shift_remove(alias);
    }
    if cfg.get("default").and_then(Value::as_str) == Some(alias) {
        cfg.shift_remove("default");
    }
    drop_seats(cfg, |b| config::alias(b) == alias);
    files.held(&cursor_dir(home, alias), |p| std::fs::remove_dir_all(p))?;
    config::last_look()?;
    if store.drop_waits(alias, None) {
        config::changed(format!("what agents wait for in {alias}"));
    }
    Ok(())
}

fn drop_room(home: &Path, store: &Store, room: &str, files: &mut Deleting) -> bool {
    let kept = store.log_forget(home, room).unwrap_or_else(|e| {
        files.failed.push(format!("the channel's messages ({e})"));
        false
    });
    if let Err(e) = store.forget_members(room) {
        files
            .failed
            .push(format!("the channel's member list ({e})"));
    }
    files.dir(&home.join("downloads").join(room));
    files.note(
        &home.join("answers").join(safe(room)),
        super::answers::forget(home, room),
    );
    files.dir(&home.join("cache").join(format!("{}.blobs", safe(room))));
    files.dir(&docs_dir(home, room));
    kept
}

fn drop_member(
    home: &Path,
    store: &Store,
    cfg: &mut Config,
    alias: &str,
    name: &str,
    seat: &SeatKey,
    files: &mut Deleting,
) -> Result<bool, String> {
    let so = "nothing was forgotten";
    let room = seat.room.as_str();
    let c = entry_of(cfg, alias, room, so)?;
    let owner = config::s(c, "owner").map(str::to_string);
    let person = config::s(c, "person").map(str::to_string);
    if config::s(c, "ownerPk") == Some(seat.pk.as_str()) {
        return Err(format!("{name}'s key owns \"{alias}\", so {so}"));
    }
    config::last_look()?;
    let mut stays = key_stays(home, cfg, name, seat)?.is_some();
    if !stays && let Some(stuck) = leave_key(home, cfg, name, seat)? {
        files.stuck(stuck);
        stays = true;
    }
    note_left(cfg, room, &seat.pk, stays);
    let cursor = cursor_dir(home, alias).join(safe(name));
    let seen = PathBuf::from(format!("{}.seen", cursor.display()));
    files.held(&cursor, |p| std::fs::remove_file(p))?;
    files.held(&seen, |p| std::fs::remove_file(p))?;
    files.held(&docs_dir(home, room).join(safe(name)), |p| {
        std::fs::remove_dir_all(p)
    })?;
    let (files_here, unread) = held_in(home, room);
    let held: Vec<String> = files_here
        .iter()
        .filter(|k| is_member(cfg, room, k))
        .map(|k| k.name.clone())
        .collect();
    if held.is_empty() {
        store.forgets(home, room);
    }
    let left: Vec<String> = held
        .iter()
        .filter(|n| Some(n.as_str()) != owner.as_deref() && Some(n.as_str()) != person.as_deref())
        .cloned()
        .collect();
    if held.is_empty() && unread.is_empty() {
        match files_here.is_empty() {
            true => drop_channel(home, store, cfg, alias, files)?,
            false => drop_entry(home, store, cfg, alias, files)?,
        }
        return Ok(true);
    }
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
    config::last_look()?;
    if store.drop_waits(alias, Some(name)) {
        config::changed(format!("what {name} waits for in {alias}"));
    }
    Ok(false)
}

pub fn forget_member(
    home: &Path,
    store: &Store,
    alias: &str,
    name: &str,
    seat: &SeatKey,
) -> Result<bool, String> {
    store.leaves(&seat.room, &seat.pk);
    let mut files = Deleting::default();
    let wiped = config::update(home, |cfg| {
        drop_member(home, store, cfg, alias, name, seat, &mut files)
    })??;
    let kept = wiped && drop_room(home, store, &seat.room, &mut files);
    files
        .all_gone(&format!("{name} is forgotten here, but "))
        .map(|()| kept)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Forgot {
    OwnerStays,
    UnreadStays,
    OthersStay(Vec<String>),
    Agent(bool),
    Channel(bool),
}

pub fn forget_gone(
    home: &Path,
    store: &Store,
    alias: &str,
    name: &str,
    seat: &SeatKey,
    closed: bool,
) -> Result<Forgot, String> {
    store.leaves(&seat.room, &seat.pk);
    let mut files = Deleting::default();
    let mut whole = false;
    let forgot = config::update(home, |cfg| -> Result<Forgot, String> {
        let c = entry_of(cfg, alias, &seat.room, "nothing was forgotten")?;
        let owns = config::s(c, "ownerPk") == Some(seat.pk.as_str());
        match owner_key(home, c, name) {
            _ if owns => Ok(Forgot::OwnerStays),
            OwnerKey::Named(owner) if owner == name => Ok(Forgot::OwnerStays),
            OwnerKey::Unread => Ok(Forgot::UnreadStays),
            OwnerKey::NotHere
                if closed
                    && keys_staying(home, cfg, &seat.room).is_empty()
                    && key_still(home, cfg, name, seat)?
                    && keys_fit(home, &seat.room) =>
            {
                drop_channel(home, store, cfg, alias, &mut files)?;
                whole = true;
                Ok(Forgot::Channel(false))
            }
            here => {
                whole = drop_member(home, store, cfg, alias, name, seat, &mut files)?;
                Ok(match here {
                    OwnerKey::NotHere if closed && !whole => {
                        Forgot::OthersStay(keys_staying(home, cfg, &seat.room))
                    }
                    OwnerKey::NotHere => Forgot::Channel(false),
                    _ => Forgot::Agent(false),
                })
            }
        }
    })??;
    let kept = whole && drop_room(home, store, &seat.room, &mut files);
    files.all_gone("")?;
    Ok(match forgot {
        Forgot::Agent(_) => Forgot::Agent(kept),
        Forgot::Channel(_) => Forgot::Channel(kept),
        stays => stays,
    })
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
    let path = dir.join(format!("icon.{ext}"));
    let data = icon.get("data").and_then(Value::as_str).unwrap_or("");
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    crate::paths::write_private(&path, &bytes)?;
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
            Err(_) => {
                let why = format!("no whole answer in {} s", within.as_secs());
                match self.connects(within).await {
                    true => RelayHas::Stalled(why),
                    false => RelayHas::Away(why),
                }
            }
            Ok(Ok(v)) if v.get("ownerPk").and_then(Value::as_str) == Some(owner.as_str()) => {
                RelayHas::Yes
            }
            Ok(Ok(_)) => RelayHas::Errors("what answers there isn't the relay".into()),
            Ok(Err(Refusal::Gone(Gone::Closed))) => RelayHas::No,
            Ok(Err(Refusal::Gone(Gone::Removed(_)))) => RelayHas::Yes,
            Ok(Err(Refusal::Relay(e))) if e.tagged && e.status < 500 => RelayHas::Yes,
            Ok(Err(Refusal::Relay(e))) => RelayHas::Errors(e.message),
            Ok(Err(Refusal::Unreachable(u))) if u.broken || u.why == NOT_THE_RELAY => {
                RelayHas::Errors(u.why)
            }
            Ok(Err(Refusal::Unreachable(u))) => match self.connects(within).await {
                true => RelayHas::Errors(u.why),
                false => RelayHas::Away(u.why),
            },
        }
    }

    async fn connects(&self, within: Duration) -> bool {
        match super::http::Url::parse(&self.access.relay) {
            Some(relay) => super::http::connects(&relay, within).await.is_ok(),
            None => false,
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
        let logged = self.says_it_leaves(store).await?;
        self.access
            .request(
                "/members/me",
                Call {
                    method: "DELETE",
                    ..Call::default()
                },
            )
            .await
            .map_err(|e| match logged {
                true => SendError::Rejected(format!(
                    "{} is logged as gone, but the relay still lists its key ({}): leave again to finish",
                    self.me(),
                    e.text()
                )),
                false => e.into(),
            })?;
        Ok(Leaving::Left { back, failed })
    }

    async fn says_it_leaves(&mut self, store: &Store) -> Result<bool, SendError> {
        let me = self.me().to_string();
        let pk = self.access.id.pk.clone();
        let stays = |why: String| {
            SendError::Rejected(format!(
                "{me} is still in the channel: {why}. Try again in a moment"
            ))
        };
        self.look_again();
        let state = self
            .state(store, crate::store::now_ms())
            .await
            .map_err(|e| stays(e.text()))?
            .state;
        if state.gone.contains_key(&pk) {
            return Ok(true);
        }
        if state
            .members
            .get(&me)
            .is_some_and(|m| !kiwi_core::scopes::can_post(&m.scopes))
        {
            return Ok(false);
        }
        let ev = json!({"op": "member.gone", "member": me, "pk": pk});
        let post = super::send::Post::default();
        let Err(e) = self.event(store, ev, "left", &[], None, &post).await else {
            return Ok(true);
        };
        self.look_again();
        match self.state(store, crate::store::now_ms()).await {
            Ok(view) if view.state.gone.contains_key(&pk) => Ok(true),
            _ => Err(stays(e.text())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::behind::tests::{Channel, Posts};
    use crate::session::cache::Change;

    struct Wren {
        ch: Channel,
        seat: std::sync::Arc<tokio::sync::Mutex<Session>>,
    }

    impl Wren {
        async fn here(posts: Posts, refuses_leaving: bool) -> Wren {
            let ch = Channel::new(1, |seq| ("ash", format!("said {seq}"))).await;
            let seat = ch.seat(&ch.wren);
            let wren = Wren { ch, seat };
            wren.relay(posts, refuses_leaving);
            wren
        }

        fn relay(&self, posts: Posts, refuses_leaving: bool) {
            let mut kept = self.ch.kept.lock().unwrap();
            kept.posts = posts;
            kept.refuses_leaving = refuses_leaving;
        }

        async fn leaves(&self) -> Result<(), String> {
            let mut s = self.seat.lock().await;
            let left = s.leave(&self.ch.store).await;
            left.map(|_| ()).map_err(|e| e.text())
        }

        async fn traces(&self) -> (usize, usize, bool) {
            let seat = self.ch.seat(&self.ch.crow);
            let view = seat.lock().await.state(&self.ch.store, 5_000).await;
            let gone = view.unwrap().state.gone.contains_key(&self.ch.wren.pk);
            let kept = self.ch.kept.lock().unwrap();
            (kept.envs.len() - 1, kept.left, gone)
        }
    }

    #[tokio::test]
    async fn leaving_says_so_in_the_log_first() {
        let wren = Wren::here(Posts::Kept, false).await;
        wren.leaves().await.unwrap();
        assert_eq!(wren.traces().await, (1, 1, true));
    }

    #[tokio::test]
    async fn nobody_leaves_while_the_log_refuses_the_entry() {
        let wren = Wren::here(Posts::Refused, false).await;
        let why = wren.leaves().await.unwrap_err();
        assert!(why.starts_with("wren is still in the channel: "), "{why}");
        assert_eq!(wren.traces().await, (0, 0, false));
    }

    #[tokio::test]
    async fn an_entry_whose_answer_got_lost_is_found() {
        let wren = Wren::here(Posts::AnswerLost, false).await;
        wren.leaves().await.unwrap();
        let (entries, left, gone) = wren.traces().await;
        assert_eq!((entries > 0, left, gone), (true, 1, true));
    }

    #[tokio::test]
    async fn a_second_try_finishes_without_a_second_entry() {
        let wren = Wren::here(Posts::Kept, true).await;
        let why = wren.leaves().await.unwrap_err();
        assert!(why.starts_with("wren is logged as gone, but "), "{why}");
        assert_eq!(wren.traces().await, (1, 0, true));
        wren.relay(Posts::Kept, false);
        wren.leaves().await.unwrap();
        assert_eq!(wren.traces().await, (1, 1, true));
    }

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
    fn a_removal_whose_lock_was_taken_over_leaves_the_rest() {
        let home = tempfile::tempdir().unwrap();
        let (first, second) = (home.path().join("first"), home.path().join("second"));
        std::fs::write(&first, "1").unwrap();
        std::fs::write(&second, "2").unwrap();
        let remove = |p: &Path| std::fs::remove_file(p);
        let mut files = Deleting::default();
        let key = identity_dir(home.path(), "r1").join("ash.json");
        let ash = json!({"name": "ash", "pk": "ash-pk", "sk": "ash-sk"});
        write(&key, ash);
        let said = config::update(home.path(), |cfg| {
            super::super::key_files::drop_room_keys(home.path(), cfg, "r1").unwrap();
            files.held(&first, remove).unwrap();
            files.held(&home.path().join("absent"), remove).unwrap();
            let owner = home.path().join("config.lock").join("owner");
            std::fs::write(owner, "4242:another").unwrap();
            assert!(files.held(&second, remove).is_err());
        })
        .unwrap_err();
        let gone = format!(
            "Already changed before that: {}, {}",
            key.display(),
            first.display()
        );
        assert!(said.ends_with(&gone), "{said}");
        assert!(!key.exists() && !first.exists() && second.exists());
        files.all_gone("").unwrap();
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
            json!({"name": "ash", "pk": "ash-pk"}),
        );
        assert_eq!(identities_in(h, "r1"), vec!["ash".to_string()]);
        forget_member(h, &Store::memory().unwrap(), "Main", "ash", &ash()).unwrap();
        let cfg = config::load(h).unwrap();
        assert!(config::channel(&cfg, "Main").is_none());
        assert!(cfg.get("default").is_none());
        assert!(config::seats_at(&cfg, "/w").is_empty());
        assert!(!identity_dir(h, "r1").exists());
    }

    fn ash() -> SeatKey {
        SeatKey {
            room: "r1".into(),
            pk: "ash-pk".into(),
        }
    }

    fn one_agent(h: &Path) {
        let ch = json!({"roomId": "r1", "relay": "https://x", "as": "ash"});
        write(&h.join("config.json"), json!({ "channels": {"Main": ch} }));
        let ash = identity_dir(h, "r1").join("ash.json");
        write(&ash, json!({"name": "ash", "pk": "ash-pk"}));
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
            assert_eq!(forget_member(h, &store, "Main", "ash", &ash()), Ok(false));
            assert_eq!(keys_in(h, "r1").unread, vec![theirs]);
            assert_eq!(store.log_last("r1").unwrap(), 1);
            let cfg = config::load(h).unwrap();
            assert!(config::channel(&cfg, "Main").is_some());
        }
    }

    #[test]
    fn a_key_another_channel_may_need_stays_in_its_file_and_the_member_still_leaves() {
        use super::super::key_files::key_after;
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let store = Store::memory().unwrap();
        let whole = json!({"name": "ash", "pk": "ash-pk", "sk": "ash-sk"});
        let half = json!({"name": "ash", "pk": "ash-pk", "xsk": "ash-xsk"});
        let odd = "the entry \"mine\" in config.json can't be read";
        let cases = [
            (json!("torn"), &whole, odd),
            (json!({"roomId": "r2", "ownerPk": 1}), &whole, odd),
            (json!({"roomId": 1, "ownerPk": "ash-pk"}), &whole, odd),
            (
                json!({"roomId": "r2", "ownerPk": "ash-pk"}),
                &half,
                "it is incomplete and another channel uses it",
            ),
        ];
        let file = identity_dir(h, "r1").join("ash.json");
        let finch = identity_dir(h, "r1").join("finch.json");
        for (mine, key, why) in &cases {
            for part in ["channels", "aside"] {
                for others in [false, true] {
                    for how in ["leave", "removed", "closed"] {
                        let main = json!({"roomId": "r1", "ownerPk": "boss-pk", "as": "ash"});
                        let mut cfg = json!({ "channels": {"Main": main} });
                        cfg[part]["mine"] = mine.clone();
                        write(&h.join("config.json"), cfg);
                        let _ = std::fs::remove_dir_all(identity_dir(h, "r1"));
                        write(&file, (*key).clone());
                        if others {
                            write(&finch, json!({"name": "finch", "pk": "finch-pk"}));
                        }
                        match how {
                            "leave" => {
                                forget_member(h, &store, "Main", "ash", &ash()).unwrap();
                            }
                            _ => {
                                let closed = how == "closed";
                                let said = forget_gone(h, &store, "Main", "ash", &ash(), closed);
                                match said.unwrap() {
                                    Forgot::OthersStay(keys) => {
                                        assert!(closed && others);
                                        assert!(keys[0].starts_with(&format!(
                                            "ash's key stays in {}, because {why}",
                                            file.display()
                                        )));
                                    }
                                    said => {
                                        assert!(!(closed && others));
                                        assert_eq!(said, Forgot::Channel(false));
                                    }
                                }
                            }
                        }
                        let left = config::load(h).unwrap();
                        let main = config::channel(&left, "Main");
                        let next = main.and_then(|c| config::s(c, "as"));
                        assert_eq!(next, others.then_some("finch"));
                        assert_eq!(main.is_some(), others);
                        assert_eq!(held_at(&file).unwrap().key, **key);
                        assert!(!identity_dir(h, "r2").exists());
                        let after = key_after(h, "ash", &ash()).unwrap();
                        let expected = format!("stays in {}, because {why}", file.display());
                        assert!(after.starts_with(&expected), "{after}");
                    }
                }
            }
        }
    }

    #[test]
    fn an_agent_leaves_a_closed_channel_while_anothers_key_has_to_stay() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let store = Store::memory().unwrap();
        let half = json!({"name": "ash", "pk": "ash-pk", "xsk": "ash-xsk"});
        let whole = json!({"name": "ash", "pk": "ash-pk", "sk": "ash-sk"});
        let finch = SeatKey {
            room: "r1".into(),
            pk: "finch-pk".into(),
        };
        let mine = json!({"roomId": "r2", "ownerPk": "ash-pk"});
        for (mine, key) in [(mine, half), (json!("torn"), whole)] {
            let main = json!({"roomId": "r1", "ownerPk": "boss-pk", "as": "finch"});
            let cfg = json!({"channels": {"Main": main}, "aside": {"mine": mine}});
            write(&h.join("config.json"), cfg);
            let theirs = identity_dir(h, "r1").join("ash.json");
            let own = identity_dir(h, "r1").join("finch.json");
            write(&theirs, key.clone());
            write(&own, json!({"name": "finch", "pk": "finch-pk"}));
            let said = forget_gone(h, &store, "Main", "finch", &finch, true).unwrap();
            let Forgot::OthersStay(keys) = said else {
                panic!("{said:?}");
            };
            let named = format!("ash's key stays in {}, because", theirs.display());
            assert!(keys.iter().any(|k| k.starts_with(&named)), "{keys:?}");
            assert_eq!(held_at(&theirs).unwrap().key, key);
            assert_eq!(own.exists(), key.get("sk").is_some());
            let left = config::load(h).unwrap();
            let main = config::channel(&left, "Main").unwrap();
            assert_eq!(config::s(main, "as"), Some("ash"));
        }
    }

    #[test]
    fn a_key_kept_because_its_copy_failed_is_not_said_to_be_undeletable() {
        for (also, other) in [(false, false), (true, false), (false, true)] {
            let home = tempfile::tempdir().unwrap();
            let h = home.path();
            one_agent(h);
            let key = identity_dir(h, "r1").join("ash.json");
            write(&key, json!({"name": "ash", "pk": "ash-pk", "sk": "ash-sk"}));
            if other {
                write(
                    &identity_dir(h, "r1").join("finch.json"),
                    json!({"name": "finch", "pk": "finch-pk"}),
                );
            }
            config::update(h, |cfg| {
                let mine = json!({"mine": {"roomId": "r2", "ownerPk": "ash-pk"}});
                cfg.insert("aside".into(), mine);
            })
            .unwrap();
            write(
                &identity_dir(h, "r2"),
                json!("a file where a folder belongs"),
            );
            let downloads = h.join("downloads").join("r1");
            if also {
                write(&downloads, json!("a file where a folder belongs"));
            }
            let store = Store::memory().unwrap();
            let why = forget_member(h, &store, "Main", "ash", &ash()).unwrap_err();
            assert!(
                why.starts_with("couldn't copy ash's key for the channel it owns to"),
                "{why}"
            );
            assert!(why.contains("so the key stays where it is"), "{why}");
            assert!(!why.contains(&key.display().to_string()), "{why}");
            assert_eq!(why.contains("couldn't delete"), also, "{why}");
            assert_eq!(
                why.contains(&downloads.display().to_string()),
                also,
                "{why}"
            );
            assert!(key.exists());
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
        let why = forget_member(h, &store, "Main", "ash", &ash()).unwrap_err();
        assert!(why.contains("ash is forgotten here, but"), "{why}");
        assert!(why.contains(&downloads.display().to_string()), "{why}");

        one_agent(h);
        let key = identity_dir(h, "r1").join("ash.json");
        std::fs::remove_file(&key).unwrap();
        std::fs::create_dir(&key).unwrap();
        let why = forget_member(h, &store, "Main", "ash", &ash()).unwrap_err();
        assert!(why.ends_with("so nothing was changed"), "{why}");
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
        forget_member(h, &store, "Main", "ash", &ash()).unwrap();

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
            json!({"name": "ash", "pk": "ash-pk"}),
        );
        write(
            &identity_dir(h, "r1").join("wren.json"),
            json!({"name": "wren", "pk": "wren-pk"}),
        );
        forget_member(h, &Store::memory().unwrap(), "Main", "ash", &ash()).unwrap();
        let cfg = config::load(h).unwrap();
        let ch = config::channel(&cfg, "Main").unwrap();
        assert_eq!(ch.get("as"), Some(&json!("wren")));
        let seats = config::seats_at(&cfg, "/w");
        assert_eq!(seats.len(), 1);
        assert_eq!(config::agent(&seats[0]), "wren");
    }

    fn owned(h: &Path, room: &str, keys: &[(&str, Value)]) {
        let ch = json!({"roomId": room, "relay": "https://x", "ownerPk": "boss-pk"});
        write(&h.join("config.json"), json!({ "channels": {"Main": ch} }));
        let _ = std::fs::remove_dir_all(h.join("identities"));
        for (file, key) in keys {
            write(
                &identity_dir(h, room).join(format!("{file}.json")),
                key.clone(),
            );
        }
    }

    #[test]
    fn nothing_goes_when_the_name_is_another_room_or_the_key_another_key() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let store = Store::memory().unwrap();
        let key = |name: &str| json!({"name": name, "pk": format!("{name}-pk")});
        let boss = SeatKey {
            room: "r1".into(),
            pk: "boss-pk".into(),
        };
        let other_ash = json!({"name": "ash", "pk": "another-pk"});
        for (room, ash_file) in [("r2", key("ash")), ("r1", other_ash)] {
            owned(h, room, &[("ash", ash_file)]);
            let before = std::fs::read_to_string(h.join("config.json")).unwrap();
            let why = forget_member(h, &store, "Main", "ash", &ash()).unwrap_err();
            assert!(why.contains("no longer"), "{why}");
            let removed = forget_gone(h, &store, "Main", "ash", &ash(), false);
            assert!(removed.unwrap_err().contains("no longer"));
            assert!(identity_dir(h, room).join("ash.json").exists());
            let same = |a: &str, b: &str| {
                serde_json::from_str::<Value>(a).unwrap()
                    == serde_json::from_str::<Value>(b).unwrap()
            };
            let now = std::fs::read_to_string(h.join("config.json")).unwrap();
            assert!(same(&before, &now), "{now}");
        }
        owned(
            h,
            "r1",
            &[("ash", json!({"name": "ash", "pk": "another-pk"}))],
        );
        let closed = forget_gone(h, &store, "Main", "ash", &ash(), true);
        assert!(closed.unwrap_err().contains("no longer"));
        assert!(identity_dir(h, "r1").join("ash.json").exists());
        owned(h, "r2", &[("ash", key("ash"))]);
        assert!(forget_gone(h, &store, "Main", "ash", &ash(), true).is_err());
        assert!(set_aside(h, "Main", &boss).is_err());
        assert!(config::channel(&config::load(h).unwrap(), "Main").is_some());
        assert!(identity_dir(h, "r2").join("ash.json").exists());
    }

    #[test]
    fn the_owners_key_stays_whatever_its_file_is_called_and_a_key_in_doubt_keeps_all() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let store = Store::memory().unwrap();
        let ash_key = json!({"name": "ash", "pk": "ash-pk"});
        for (theirs, says) in [
            (
                json!({"name": "boss", "pk": "boss-pk"}),
                Forgot::Agent(false),
            ),
            (json!({"name": "ash", "pk": "boss-pk"}), Forgot::OwnerStays),
            (json!({"name": "boss"}), Forgot::UnreadStays),
            (json!({"pk": "boss-pk"}), Forgot::UnreadStays),
        ] {
            for closed in [true, false] {
                owned(
                    h,
                    "r1",
                    &[("ash", ash_key.clone()), ("odd", theirs.clone())],
                );
                let forgot = forget_gone(h, &store, "Main", "ash", &ash(), closed);
                assert_eq!(forgot, Ok(says.clone()), "{theirs}");
                assert!(identity_dir(h, "r1").join("odd.json").exists());
                assert_eq!(
                    identity_dir(h, "r1").join("ash.json").exists(),
                    says != Forgot::Agent(false)
                );
                assert!(config::channel(&config::load(h).unwrap(), "Main").is_some());
            }
        }
        owned(h, "r1", &[("ash", ash_key)]);
        let forgot = forget_gone(h, &store, "Main", "ash", &ash(), true);
        assert_eq!(forgot, Ok(Forgot::Channel(false)));
        assert!(!identity_dir(h, "r1").exists());
    }

    #[test]
    fn the_owners_key_stays_when_its_file_carries_another_name() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let store = Store::memory().unwrap();
        let key = |name: &str| json!({"name": name, "pk": format!("{name}-pk")});
        let boss = SeatKey {
            room: "r1".into(),
            pk: "boss-pk".into(),
        };
        owned(h, "r1", &[("ash", key("boss")), ("boss", key("ash"))]);
        for closed in [true, false] {
            let forgot = forget_gone(h, &store, "Main", "ash", &boss, closed);
            assert_eq!(forgot, Ok(Forgot::OwnerStays));
            assert!(forget_gone(h, &store, "Main", "ash", &ash(), closed).is_err());
        }
        let why = forget_member(h, &store, "Main", "ash", &boss).unwrap_err();
        assert!(why.contains("owns \"Main\""), "{why}");
        for file in ["ash.json", "boss.json"] {
            assert!(identity_dir(h, "r1").join(file).exists());
        }
        assert!(config::channel(&config::load(h).unwrap(), "Main").is_some());
    }

    #[test]
    fn a_closed_answer_to_a_key_that_left_meanwhile_keeps_the_other_keys() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let store = Store::memory().unwrap();
        owned(
            h,
            "r1",
            &[("finch", json!({"name": "finch", "pk": "finch-pk"}))],
        );
        let forgot = forget_gone(h, &store, "Main", "ash", &ash(), true);
        assert_eq!(forgot, Ok(Forgot::OthersStay(vec![])));
        assert!(identity_dir(h, "r1").join("finch.json").exists());
        assert!(config::channel(&config::load(h).unwrap(), "Main").is_some());
        owned(h, "r1", &[]);
        let forgot = forget_gone(h, &store, "Main", "ash", &ash(), true);
        assert_eq!(forgot, Ok(Forgot::Channel(false)));
        assert!(config::channel(&config::load(h).unwrap(), "Main").is_none());
    }

    #[test]
    fn a_member_always_leaves_and_a_channel_owned_with_that_key_has_its_own_copy_then() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let store = Store::memory().unwrap();
        let key = json!({"name": "ash", "pk": "ash-pk", "sk": "ash-sk"});
        let places = [
            None,
            Some("identities/r2/ash.json"),
            Some("identities/ash.json"),
        ];
        for part in ["channels", "aside"] {
            for copy in places {
                for how in ["leave", "removed", "closed"] {
                    owned(h, "r1", &[("ash", key.clone())]);
                    config::update(h, |cfg| {
                        let mine =
                            json!({"roomId": "r2", "relay": "https://x", "ownerPk": "ash-pk"});
                        let all = cfg.entry(part).or_insert_with(|| json!({}));
                        all["mine"] = mine;
                    })
                    .unwrap();
                    if let Some(at) = copy {
                        write(&h.join(at), key.clone());
                    }
                    match how {
                        "leave" => {
                            forget_member(h, &store, "Main", "ash", &ash()).unwrap();
                        }
                        _ => {
                            let gone =
                                forget_gone(h, &store, "Main", "ash", &ash(), how == "closed");
                            assert_eq!(gone, Ok(Forgot::Channel(false)));
                        }
                    }
                    let cfg = config::load(h).unwrap();
                    assert!(
                        config::channel(&cfg, "Main").is_none(),
                        "{part} {copy:?} {how}"
                    );
                    assert!(cfg[part]["mine"].is_object());
                    let theirs = identity_dir(h, "r1").join("ash.json");
                    assert!(!theirs.exists(), "{part} {copy:?} {how}");
                    let at = h.join(copy.unwrap_or("identities/r2/ash.json"));
                    let kept = std::fs::read_to_string(at).unwrap();
                    assert_eq!(serde_json::from_str::<Value>(&kept).unwrap(), key);
                    let after = super::super::key_files::key_after(h, "ash", &ash());
                    assert!(after.unwrap().contains("another channel uses it"));
                }
            }
        }
    }

    fn saves_where_it_reads(store: &super::super::cache::Positions, h: &Path) {
        for save in [
            store.position_start(h, "Main", "ash", 1),
            store.cursor_start(h, "Main", "ash", 2).map(|_| ()),
            store.cursor_write(h, "Main", "ash", 3),
            store.seen_mark(h, "Main", "ash", &[5]),
        ] {
            save.unwrap();
        }
    }

    fn reads_of_ash(store: &Store, h: &Path) -> (Option<i64>, Vec<i64>) {
        let seen = store.seen_read(h, "Main", "ash").unwrap();
        let at = store.cursor_read(h, "Main", "ash").unwrap();
        (at, seen.into_iter().collect())
    }

    fn late_answers_kept(h: &Path, store: &Store) -> Vec<&'static str> {
        super::super::answers::set_in(h, "r1", "info", "1", &json!({}));
        let row: kiwi_core::member_record::RecordMember = serde_json::from_value(json!({
            "name": "ash", "pk": "ash-pk", "xpk": "x", "owner": false, "at": 1, "active": true
        }))
        .unwrap();
        store.record_set("r1", "late", &row).unwrap();
        store.roster_keep("r1", std::slice::from_ref(&row)).unwrap();
        let answer = h.join("answers/r1/info.json");
        let kept = [
            ("answer", answer.exists()),
            (
                "record",
                store.record_get(h, "r1", "late").unwrap().is_some(),
            ),
            ("roster", store.roster_kept("r1").unwrap().is_some()),
            (
                "messages",
                store
                    .log_append("r1", &[json!({"seq": 9, "body": "late"})])
                    .unwrap(),
            ),
        ];
        kept.into_iter()
            .filter_map(|(what, is)| is.then_some(what))
            .collect()
    }

    #[test]
    fn an_answer_that_comes_after_the_last_leave_is_not_kept_whatever_file_stays() {
        let whole = json!({"name": "ash", "pk": "ash-pk", "sk": "ash-sk"});
        let part = json!({"name": "ash", "pk": "ash-pk", "xsk": "ash-xsk"});
        for (case, key, beside) in [
            ("nothing else", &whole, None),
            ("a key that can't be read", &whole, Some(("odd.json", "{"))),
            (
                "a file with a name and no key",
                &whole,
                Some(("odd.json", r#"{"name":"odd"}"#)),
            ),
            ("another file", &whole, Some(("notes.txt", "{"))),
            ("a key another channel needs", &part, None),
            (
                "a key another channel needs, and one that can't be read",
                &part,
                Some(("odd.json", "{")),
            ),
        ] {
            let home = tempfile::tempdir().unwrap();
            let h = home.path();
            let store = Store::memory().unwrap();
            owned(h, "r1", &[("ash", key.clone())]);
            config::update(h, |cfg| {
                cfg["channels"]["mine"] = json!({"roomId": "r2", "ownerPk": "ash-pk"});
            })
            .unwrap();
            if let Some((file, text)) = beside {
                std::fs::write(identity_dir(h, "r1").join(file), text).unwrap();
            }
            forget_member(h, &store, "Main", "ash", &ash()).unwrap();
            assert_eq!(late_answers_kept(h, &store), Vec::<&str>::new(), "{case}");
        }
    }

    #[test]
    fn a_key_that_stays_counts_for_nobody_until_its_member_joins_again() {
        use crate::cmds::join::{Joining, keep_joined};
        let whole = json!({"name": "ash", "pk": "ash-pk", "sk": "ash-sk"});
        let part = json!({"name": "ash", "pk": "ash-pk", "xsk": "ash-xsk"});
        let all = ["answer", "record", "roster", "messages"];
        for (key, mine) in [
            (whole, json!("torn")),
            (part, json!({"roomId": "r2", "ownerPk": "ash-pk"})),
        ] {
            let home = tempfile::tempdir().unwrap();
            let h = home.path();
            let store = Store::memory().unwrap();
            owned(h, "r1", &[("ash", key.clone())]);
            config::update(h, |cfg| {
                cfg.insert("aside".into(), json!({ "mine": mine }));
            })
            .unwrap();
            std::fs::write(identity_dir(h, "r1").join("odd.json"), "{").unwrap();
            let id = kiwi_proto::Identity {
                pk: "ash-pk".into(),
                ..kiwi_proto::Identity::generate("ash")
            };
            let of_ash = store.written_by("r1", &id, store.history("r1"), Some(h));
            let places = store.positions_of("r1", &id, store.history("r1"), Some(h));
            let row = |seq: i64| [json!({"seq": seq, "body": "hello"})];
            assert!(of_ash.log_append("r1", &row(1)).unwrap());
            saves_where_it_reads(&places, h);
            assert_eq!(reads_of_ash(&store, h), (Some(3), vec![5]));

            assert_eq!(forget_member(h, &store, "Main", "ash", &ash()), Ok(false));
            assert_eq!(late_answers_kept(h, &store), Vec::<&str>::new(), "{mine}");
            assert!(!of_ash.log_append("r1", &row(2)).unwrap(), "{mine}");
            store.forget_reads("Main", "ash").unwrap();
            saves_where_it_reads(&places, h);
            assert_eq!(reads_of_ash(&store, h), (None, vec![]), "{mine}");
            assert!(config::channel(&config::load(h).unwrap(), "Main").is_some());
            let file = identity_dir(h, "r1").join("ash.json");
            assert_eq!(held_at(&file).unwrap().key, key);
            assert!(has_left(&config::load(h).unwrap(), "r1", "ash-pk"));

            let joined = super::super::join::Joined {
                id,
                owner_pk: "boss-pk".into(),
                owner_xpk: "boss-xpk".into(),
                epoch: 1,
                keys: Map::new(),
                signed_keys: false,
                resumed: false,
            };
            let again = Joining {
                room: "r1",
                relay: "https://x",
                code: "code",
                name: "ash",
                alias: None,
                title: None,
            };
            keep_joined(h, &again, &joined).unwrap();
            assert!(!config::load(h).unwrap().contains_key(LEFT));
            assert!(of_ash.log_append("r1", &row(3)).unwrap(), "{mine}");
            saves_where_it_reads(&places, h);
            assert_eq!(reads_of_ash(&store, h), (Some(3), vec![5]), "{mine}");
            assert_eq!(late_answers_kept(h, &store), all, "{mine}");
        }
    }

    #[test]
    fn a_channel_goes_with_its_last_member_whatever_key_files_stay() {
        let whole = |n: &str| json!({"name": n, "pk": format!("{n}-pk"), "sk": format!("{n}-sk")});
        let part = |n: &str| json!({"name": n, "pk": format!("{n}-pk"), "xsk": format!("{n}-xsk")});
        let needs = |n: &str| json!({"roomId": format!("{n}s"), "ownerPk": format!("{n}-pk")});
        let both = json!({"a": needs("ash"), "f": needs("finch")});
        for (case, keys, aside, stay) in [
            (
                "an entry that can't be read",
                [whole("ash"), whole("finch")],
                json!({"mine": "torn"}),
                vec!["ash", "finch"],
            ),
            (
                "two incomplete keys",
                [part("ash"), part("finch")],
                both,
                vec!["ash", "finch"],
            ),
            (
                "one incomplete key",
                [part("ash"), whole("finch")],
                json!({"a": needs("ash")}),
                vec!["ash"],
            ),
        ] {
            for order in [["ash", "finch"], ["finch", "ash"]] {
                for how in ["leave", "removed", "closed"] {
                    let case = format!("{case}, {order:?}, {how}");
                    let home = tempfile::tempdir().unwrap();
                    let h = home.path();
                    let store = Store::memory().unwrap();
                    let [ash, finch] = keys.clone();
                    owned(h, "r1", &[("ash", ash), ("finch", finch)]);
                    config::update(h, |cfg| {
                        cfg.insert("aside".into(), aside.clone());
                    })
                    .unwrap();
                    for (n, name) in order.into_iter().enumerate() {
                        let seat = SeatKey {
                            room: "r1".into(),
                            pk: format!("{name}-pk"),
                        };
                        match how {
                            "leave" => {
                                forget_member(h, &store, "Main", name, &seat).unwrap();
                            }
                            _ => {
                                let closed = how == "closed";
                                forget_gone(h, &store, "Main", name, &seat, closed).unwrap();
                            }
                        }
                        let cfg = config::load(h).unwrap();
                        let main = config::channel(&cfg, "Main");
                        assert_eq!(main.is_some(), n == 0, "{case}");
                        let kept = late_answers_kept(h, &store).len();
                        assert_eq!(kept, if n == 0 { 4 } else { 0 }, "{case}");
                    }
                    assert_eq!(identities_in(h, "r1"), stay, "{case}");
                    assert!(store.record_get(h, "r1", "late").unwrap().is_none());
                }
            }
        }
    }

    #[test]
    fn the_member_list_and_records_go_with_the_channel_whichever_way_it_goes() {
        for how in ["leave", "removed", "closed"] {
            let home = tempfile::tempdir().unwrap();
            let h = home.path();
            let store = Store::memory().unwrap();
            owned(h, "r1", &[("ash", json!({"name": "ash", "pk": "ash-pk"}))]);
            assert_eq!(late_answers_kept(h, &store).len(), 4);
            match how {
                "leave" => {
                    forget_member(h, &store, "Main", "ash", &ash()).unwrap();
                }
                _ => {
                    forget_gone(h, &store, "Main", "ash", &ash(), how == "closed").unwrap();
                }
            }
            assert!(
                store.record_get(h, "r1", "late").unwrap().is_none(),
                "{how}"
            );
            assert!(store.roster_kept("r1").unwrap().is_none(), "{how}");
        }
    }

    #[test]
    fn an_answer_is_kept_while_somebody_is_here_and_again_after_a_new_join() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let store = Store::memory().unwrap();
        let key = |n: &str| json!({"name": n, "pk": format!("{n}-pk"), "sk": format!("{n}-sk")});
        let finch = SeatKey {
            room: "r1".into(),
            pk: "finch-pk".into(),
        };
        let all = ["answer", "record", "roster", "messages"];
        owned(h, "r1", &[("ash", key("ash")), ("finch", key("finch"))]);
        forget_member(h, &store, "Main", "ash", &ash()).unwrap();
        assert_eq!(late_answers_kept(h, &store), all, "finch is still here");
        forget_member(h, &store, "Main", "finch", &finch).unwrap();
        assert_eq!(late_answers_kept(h, &store), Vec::<&str>::new());
        owned(h, "r1", &[("ash", key("ash"))]);
        assert_eq!(late_answers_kept(h, &store), all, "ash is back");
    }

    #[test]
    fn two_members_leave_one_after_the_other_and_nothing_of_the_channel_stays() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let store = Store::memory().unwrap();
        let key = |n: &str| json!({"name": n, "pk": format!("{n}-pk"), "sk": format!("{n}-sk")});
        owned(h, "r1", &[("ash", key("ash")), ("finch", key("finch"))]);
        config::update(h, |cfg| {
            cfg["channels"]["mine"] = json!({"roomId": "r2", "ownerPk": "ash-pk"});
        })
        .unwrap();
        let finch = SeatKey {
            room: "r1".into(),
            pk: "finch-pk".into(),
        };
        assert_eq!(forget_member(h, &store, "Main", "ash", &ash()), Ok(false));
        assert_eq!(identities_in(h, "r1"), vec!["finch".to_string()]);
        forget_member(h, &store, "Main", "finch", &finch).unwrap();
        assert!(config::channel(&config::load(h).unwrap(), "Main").is_none());
        assert!(!identity_dir(h, "r1").exists());
        assert_eq!(identities_in(h, "r2"), vec!["ash".to_string()]);
    }

    #[test]
    fn in_a_closed_channel_a_file_that_holds_another_name_stays_and_the_member_still_leaves() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let store = Store::memory().unwrap();
        let key = |name: &str| json!({"name": name, "pk": format!("{name}-pk")});
        owned(h, "r1", &[("ash", key("ash")), ("robin", key("finch"))]);
        let forgot = forget_gone(h, &store, "Main", "ash", &ash(), true);
        assert_eq!(forgot, Ok(Forgot::OthersStay(vec![])));
        assert!(!identity_dir(h, "r1").join("ash.json").exists());
        assert!(identity_dir(h, "r1").join("robin.json").exists());
    }

    #[test]
    fn a_torn_file_beside_the_owners_key_keeps_the_agents_key_too() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let store = Store::memory().unwrap();
        let key = |name: &str| json!({"name": name, "pk": format!("{name}-pk")});
        let keys = [
            ("ash", key("ash")),
            ("boss", key("boss")),
            ("odd", json!({})),
        ];
        owned(h, "r1", &keys);
        let forgot = forget_gone(h, &store, "Main", "ash", &ash(), true);
        assert_eq!(forgot, Ok(Forgot::UnreadStays));
        assert!(identity_dir(h, "r1").join("ash.json").exists());
    }

    #[test]
    fn a_new_name_is_free_among_the_channels_and_those_set_aside() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let ch = |room: &str| json!({"roomId": room, "relay": "https://x", "ownerPk": "boss-pk"});
        let path = h.join("config.json");
        write(
            &path,
            json!({ "channels": {"proj": ch("r3")}, "aside": {"proj": ch("r1"), "proj-2": ch("r2")} }),
        );
        assert_eq!(restore_aside(h, "proj"), Ok("proj-3".into()));
        write(
            &path,
            json!({ "channels": {"proj": ch("r3"), "proj-2": ch("r2")}, "aside": {"proj": ch("r1")} }),
        );
        let boss = SeatKey {
            room: "r3".into(),
            pk: "boss-pk".into(),
        };
        assert_eq!(set_aside(h, "proj", &boss), Ok("proj-3".into()));
    }
}
