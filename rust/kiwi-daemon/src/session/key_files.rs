//! The one place that adds, replaces or removes a key file of this computer
//! (src/config/identities.ts). Reads are elsewhere too.

use super::people::{Held, SeatKey, has_left, held_at, held_at_dir, held_in, note_left};
use crate::hooks::config::{Config, changed, last_look};
use crate::keys::safe;
use kiwi_core::wake::as_option;
use kiwi_proto::Identity;
use serde_json::Value;
use std::collections::HashSet;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

const SO: &str = "nothing was changed";

pub fn identity_dir(home: &Path, room: &str) -> PathBuf {
    home.join("identities").join(safe(room))
}

pub fn identity_path(home: &Path, room: &str, name: &str) -> PathBuf {
    identity_dir(home, room).join(format!("{}.json", safe(name)))
}

pub fn is_there(path: &Path) -> bool {
    !std::fs::symlink_metadata(path).is_err_and(|e| e.kind() == ErrorKind::NotFound)
}

fn not_theirs(path: &Path, name: &str) -> String {
    format!(
        "{} doesn't hold {name}'s key, so it isn't used and {SO}",
        path.display()
    )
}

fn may_be_a_key(path: &Path) -> String {
    format!(
        "couldn't read {}, which may be somebody's key, so {SO}",
        path.display()
    )
}

/// Why `name`'s key file in `room` can't be used nor replaced: nobody can tell whose it is.
pub fn unreadable(home: &Path, room: &str, name: &str) -> Option<String> {
    let home = home.to_path_buf();
    let path = crate::keys::ProtoKeys { home }.identity_file(room, name)?;
    let read = held_at(&path).is_some_and(|k| k.pk.is_some());
    (!read).then(|| {
        format!(
            "{} can't be read as a key, so kiwi can't tell whose it is, doesn't replace it, and {SO}. If nobody needs that file, move it to another folder and run the same command again",
            path.display()
        )
    })
}

pub fn unusable(home: &Path, room: &str, name: &str, path: &Path) -> String {
    unreadable(home, room, name).unwrap_or_else(|| not_theirs(path, name))
}

/// Whether the folder that holds `name`'s old key can take a new one, asked before anything
/// is changed.
pub fn takes_new_key(home: &Path, room: &str, name: &str) -> Result<(), String> {
    let dir = identity_dir(home, room);
    crate::paths::takes_changes(&dir).map_err(|e| {
        format!(
            "{} takes no changes ({e}), so {name}'s new key can't be saved there and {SO}. Make that folder writable, then run the same command again",
            dir.display()
        )
    })
}

fn owns(name: &str) -> String {
    format!("{name}'s key owns a channel on this computer, so it stays and {SO}")
}

struct Owned {
    alias: String,
    pk: String,
    room: Option<String>,
}

fn entry_named(alias: &str) -> String {
    format!("the entry \"{alias}\" in config.json")
}

/// The channels here that name an owner, and the first thing in config.json that can't
/// be read.
fn owned_read(cfg: &Config) -> (Vec<Owned>, Option<String>) {
    let mut found = Vec::new();
    let mut odd = None;
    for (part, list) in [
        ("channels", "the list of channels in config.json"),
        ("aside", "the list of channels set aside in config.json"),
    ] {
        match cfg.get(part) {
            None | Some(Value::Null) => {}
            Some(Value::Object(m)) => {
                for (alias, c) in m {
                    let pk = c.get("ownerPk").filter(|pk| !pk.is_null());
                    if !c.is_object() || pk.is_some_and(|pk| !pk.is_string()) {
                        odd.get_or_insert_with(|| entry_named(alias));
                        continue;
                    }
                    if let Some(pk) = pk.and_then(Value::as_str) {
                        found.push(Owned {
                            alias: alias.clone(),
                            pk: pk.to_string(),
                            room: c.get("roomId").and_then(Value::as_str).map(str::to_string),
                        });
                    }
                }
            }
            Some(_) => {
                odd.get_or_insert_with(|| list.into());
            }
        }
    }
    (found, odd)
}

fn owned_or_unread(cfg: &Config) -> Result<Vec<Owned>, String> {
    match owned_read(cfg) {
        (found, None) => Ok(found),
        (_, Some(odd)) => Err(odd),
    }
}

fn owned(cfg: &Config) -> Result<Vec<Owned>, String> {
    owned_or_unread(cfg).map_err(|odd| format!("{odd} can't be read, so {SO}"))
}

fn same_room(of: Option<&str>, room: &str) -> bool {
    of.map(safe) == Some(safe(room))
}

fn fits(k: &Held) -> bool {
    k.path.file_name() == Some(format!("{}.json", safe(&k.name)).as_ref())
}

fn owners_of(cfg: &Config, room: &str) -> Result<HashSet<String>, String> {
    Ok(owners_among(owned(cfg)?, room))
}

fn owners_among(all: Vec<Owned>, room: &str) -> HashSet<String> {
    all.into_iter()
        .filter(|o| same_room(o.room.as_deref(), room))
        .map(|o| o.pk)
        .collect()
}

fn part<'a>(key: &'a Value, k: &str) -> &'a str {
    key.get(k).and_then(Value::as_str).unwrap_or_default()
}

fn same_key(copy: &Value, original: &Value) -> bool {
    let same = |k: &str| part(copy, k) == part(original, k);
    same("pk") && same("sk") && (part(original, "xsk").is_empty() || same("xsk"))
}

fn write(path: &Path, key: &impl serde::Serialize) -> Result<(), String> {
    let text = serde_json::to_string_pretty(key).map_err(|e| e.to_string())? + "\n";
    crate::paths::write_private(path, text.as_bytes()).map_err(|e| e.to_string())
}

fn secret(key: &Value) -> bool {
    !part(key, "sk").is_empty() || !part(key, "xsk").is_empty()
}

fn stays_put(cfg: &Config, room: &str, held: &Held) -> Option<String> {
    let at = held.path.display();
    let unread =
        |entry: String| format!("stays in {at}, because {entry} can't be read and may need it");
    let mut away = match owned_or_unread(cfg) {
        Ok(owned) => owned,
        Err(odd) => return Some(unread(odd)),
    };
    away.retain(|o| {
        secret(&held.key) && o.pk == part(&held.key, "pk") && !same_room(o.room.as_deref(), room)
    });
    if let Some(lost) = away.iter().find(|o| o.room.is_none()) {
        return Some(unread(entry_named(&lost.alias)));
    }
    (!away.is_empty() && part(&held.key, "sk").is_empty())
        .then(|| format!("stays in {at}, because it is incomplete and another channel uses it"))
}

/// Why `name`'s key file has to stay when `name` leaves, as a sentence's end.
pub fn key_stays(
    home: &Path,
    cfg: &Config,
    name: &str,
    seat: &SeatKey,
) -> Result<Option<String>, String> {
    let path = identity_path(home, &seat.room, name);
    let held = holds(&path, name, &seat.pk, &HashSet::new())?;
    Ok(held.and_then(|k| stays_put(cfg, &seat.room, &k)))
}

fn without_so(why: &str) -> &str {
    why.trim_end_matches(&format!(", so {SO}"))
}

fn copies_due(cfg: &Config, room: &str, held: &Held) -> Result<Vec<String>, String> {
    let Held { name, key, .. } = held;
    let mut due = Vec::new();
    if !secret(key) {
        return Ok(due);
    }
    for o in owned(cfg)? {
        if o.pk != part(key, "pk") || same_room(o.room.as_deref(), room) {
            continue;
        }
        let of = o.room.ok_or_else(|| {
            format!(
                "{} can't be read, and {name}'s key owns it, so {SO}",
                entry_named(&o.alias)
            )
        })?;
        if part(key, "sk").is_empty() {
            return Err(format!(
                "{name}'s key is incomplete and another channel uses it, so {SO}"
            ));
        }
        due.push(of);
    }
    Ok(due)
}

fn copy_all(home: &Path, due: &[(&Held, String)]) -> Result<(), String> {
    let mut made: Vec<String> = Vec::new();
    for (held, of) in due {
        let places = [identity_dir(home, of), home.join("identities")];
        if places.iter().any(|dir| {
            let there = held_at_dir(dir).0;
            there.iter().any(|k| fits(k) && same_key(&k.key, &held.key))
        }) {
            continue;
        }
        match copy_to(home, of, held, "key for the channel it owns") {
            Ok(copy) => made.push(copy.display().to_string()),
            Err(why) if made.is_empty() => return Err(why),
            Err(why) => {
                return Err(format!(
                    "{}. Already copied before that: {}",
                    without_so(&why),
                    made.join(", ")
                ));
            }
        }
    }
    Ok(())
}

fn keep_copies(home: &Path, cfg: &Config, room: &str, held: &Held) -> Result<(), String> {
    let due = copies_due(cfg, room, held)?;
    copy_all(
        home,
        &due.into_iter().map(|of| (held, of)).collect::<Vec<_>>(),
    )
}

pub fn ready_to_go(home: &Path, cfg: &Config, going: &[(&str, &SeatKey)]) -> Result<(), String> {
    let mut held = Vec::new();
    for (name, seat) in going {
        let path = identity_path(home, &seat.room, name);
        let found = holds(&path, name, &seat.pk, &owners_of(cfg, &seat.room)?)?;
        held.extend(found.map(|k| (seat.room.as_str(), k)));
    }
    let mut due = Vec::new();
    for (room, k) in &held {
        due.extend(copies_due(cfg, room, k)?.into_iter().map(|of| (k, of)));
    }
    copy_all(home, &due)
}

/// Writes `held` under a name that is free in `room` and in the older shared folder, reads
/// it back and compares it.
fn copy_to(home: &Path, room: &str, held: &Held, what: &str) -> Result<PathBuf, String> {
    let Held { name, key, .. } = held;
    let base: String = name.chars().take(28).collect();
    let free = std::iter::once(name.to_string())
        .chain((2..100).map(|n| format!("{base}-{n}")))
        .find(|n| {
            let shared = home.join("identities").join(format!("{}.json", safe(n)));
            !is_there(&identity_path(home, room, n)) && !is_there(&shared)
        })
        .ok_or_else(|| {
            format!(
                "couldn't copy {name}'s {what} to {}, so {SO}",
                identity_dir(home, room).display()
            )
        })?;
    let copy = identity_path(home, room, &free);
    let mut next = key.clone();
    next["name"] = Value::String(free.clone());
    last_look()?;
    write(&copy, &next).map_err(|e| {
        format!(
            "couldn't copy {name}'s {what} to {} ({e}), so {SO}",
            copy.display()
        )
    })?;
    changed(copy.display());
    if !held_at(&copy).is_some_and(|k| k.name == free && same_key(&k.key, key)) {
        return Err(format!(
            "the copy of {name}'s key in {} isn't the same key, so {name}'s key stays where it was",
            copy.display()
        ));
    }
    Ok(copy)
}

/// Where `name`'s key still is after it left `seat.room`, as a sentence's end.
pub fn key_after(home: &Path, name: &str, seat: &SeatKey) -> Option<String> {
    let cfg = crate::hooks::config::load(home).unwrap_or_default();
    let here = held_at(&identity_path(home, &seat.room, name))
        .filter(|k| k.pk.as_deref() == Some(&seat.pk));
    if let Some(stays) = here.and_then(|k| stays_put(&cfg, &seat.room, &k)) {
        return Some(stays);
    }
    let elsewhere = owned(&cfg)
        .unwrap_or_default()
        .iter()
        .any(|o| o.pk == seat.pk && !same_room(o.room.as_deref(), &seat.room));
    if elsewhere {
        return Some("stays on this computer, because another channel uses it".into());
    }
    let shared = home.join("identities").join(format!("{}.json", safe(name)));
    (held_at(&shared)?.pk.as_deref() == Some(&seat.pk)).then(|| {
        format!(
            "stays in {}, because other channels may use it",
            shared.display()
        )
    })
}

fn holds(
    path: &Path,
    name: &str,
    pk: &str,
    owners: &HashSet<String>,
) -> Result<Option<Held>, String> {
    if !is_there(path) {
        return Ok(None);
    }
    let held = held_at(path).ok_or_else(|| may_be_a_key(path))?;
    let found = held.pk.as_deref().ok_or_else(|| may_be_a_key(path))?;
    if found != pk {
        return Err(format!(
            "{name}'s key in this channel is no longer the one it was when this began, so {SO}"
        ));
    }
    if held.name != name {
        return Err(not_theirs(path, name));
    }
    match owners.contains(found) {
        true => Err(owns(name)),
        false => Ok(Some(held)),
    }
}

fn remove(path: &Path) -> Result<(), String> {
    crate::paths::delete(path).map_err(|e| format!("couldn't delete {} ({e})", path.display()))
}

fn change(
    home: &Path,
    room: &str,
    name: &str,
    was: Option<&str>,
    next: Option<&Identity>,
    cfg: Option<&Config>,
) -> Result<bool, String> {
    let path = &identity_path(home, room, name);
    let owners = match cfg {
        Some(cfg) => owners_of(cfg, room)?,
        None => HashSet::new(),
    };
    let held = match was {
        None if is_there(path) => {
            return Err(format!(
                "this computer already has a key named {name} in this channel"
            ));
        }
        None => None,
        Some(pk) => holds(path, name, pk, &owners)?,
    };
    if let (Some(held), Some(next)) = (&held, next) {
        let kept = part(&held.key, "xsk");
        let same = held.pk.as_deref() == Some(&next.pk);
        if same && !kept.is_empty() && next.xsk.as_deref() != Some(kept) {
            return Err(format!(
                "another command changed {name}'s key in this channel meanwhile, so {SO}: try again"
            ));
        }
    }
    if let (Some(held), Some(cfg)) = (&held, cfg) {
        keep_copies(home, cfg, room, held)?;
    }
    if next.is_some() || held.is_some() {
        last_look()?;
    }
    if let Some(id) = next {
        write(path, id).map_err(|e| format!("couldn't save {name}'s key: {e}"))?;
        changed(path.display());
        let id = serde_json::to_value(id).map_err(|e| e.to_string())?;
        if !held_at(path).is_some_and(|k| same_key(&k.key, &id)) {
            return Err(format!(
                "{} doesn't hold the key that was just written there",
                path.display()
            ));
        }
    } else if held.is_some() {
        remove(path).map_err(|e| format!("{e}, so {SO}"))?;
        changed(path.display());
    }
    Ok(held.is_some())
}

pub fn key_still(home: &Path, cfg: &Config, name: &str, seat: &SeatKey) -> Result<bool, String> {
    let path = identity_path(home, &seat.room, name);
    holds(&path, name, &seat.pk, &owners_of(cfg, &seat.room)?).map(|k| k.is_some())
}

pub fn keys_staying(home: &Path, cfg: &Config, room: &str) -> Vec<String> {
    let held = held_in(home, room).0;
    held.iter()
        .filter_map(|k| stays_put(cfg, room, k).map(|why| format!("{}'s key {why}", k.name)))
        .collect()
}

pub fn keys_fit(home: &Path, room: &str) -> bool {
    held_in(home, room).0.iter().all(fits)
}

pub fn drop_key(home: &Path, cfg: &Config, name: &str, seat: &SeatKey) -> Result<bool, String> {
    change(home, &seat.room, name, Some(&seat.pk), None, Some(cfg))
}

pub fn drop_spare(
    home: &Path,
    cfg: &Config,
    name: &str,
    seat: &SeatKey,
    kept: &str,
) -> Result<(), String> {
    let Err(why) = drop_key(home, cfg, name, seat) else {
        return Ok(());
    };
    Err(format!(
        "{}. The key is saved as {kept} in {}, and the same key is still in the old file too. Once that file can be deleted, run the same command again with {}",
        without_so(&why),
        identity_path(home, &seat.room, kept).display(),
        as_option(name)
    ))
}

pub fn make_way(
    home: &Path,
    cfg: &Config,
    theirs: &SeatKey,
    aside: &Identity,
    next: &Identity,
) -> Result<(), String> {
    let room = theirs.room.as_str();
    add_key(home, room, aside)?;
    let Err(why) = swap_key(home, cfg, theirs, next) else {
        return Ok(());
    };
    if last_look().is_err() || take_back(home, room, &aside.name, &next.name) {
        return Err(why);
    }
    Err(format!(
        "{}. {} holds {}'s key, which was there before",
        without_so(&why),
        identity_path(home, room, &aside.name).display(),
        next.name
    ))
}

fn take_back(home: &Path, room: &str, copy: &str, original: &str) -> bool {
    let at = identity_path(home, room, copy);
    let (Some(a), Some(b)) = (held_at(&at), held_at(&identity_path(home, room, original))) else {
        return false;
    };
    let same = same_key(&a.key, &b.key) && same_key(&b.key, &a.key);
    same && std::fs::remove_file(at).is_ok()
}

pub fn swap_key(home: &Path, cfg: &Config, seat: &SeatKey, next: &Identity) -> Result<(), String> {
    let was = Some(seat.pk.as_str());
    change(home, &seat.room, &next.name, was, Some(next), Some(cfg)).map(|_| ())
}

/// Puts `next` where the key of a member who left still is. When somebody may need the old
/// key, it stays in the same folder under a free name, and still counts for nobody.
/// Returns false, and changes nothing, for a key that isn't marked as left.
pub fn replace_left(
    home: &Path,
    cfg: &mut Config,
    seat: &SeatKey,
    next: &Identity,
) -> Result<bool, String> {
    let (room, name) = (seat.room.as_str(), next.name.as_str());
    if !has_left(cfg, room, &seat.pk) {
        return Ok(false);
    }
    let path = identity_path(home, room, name);
    let owners = owners_among(owned_read(cfg).0, room);
    let Some(held) = holds(&path, name, &seat.pk, &owners)? else {
        return add_key(home, room, next).map(|()| true);
    };
    let needed =
        stays_put(cfg, room, &held).is_some() || keep_copies(home, cfg, room, &held).is_err();
    let copy = match needed {
        true => Some(copy_to(home, room, &held, "old key")?),
        false => None,
    };
    last_look()?;
    write(&path, next).map_err(|e| {
        if let Some(copy) = copy {
            let _ = std::fs::remove_file(copy);
        }
        format!(
            "couldn't save {name}'s new key to {} ({e}), so {name} can't join yet and the old key stays as it was",
            path.display()
        )
    })?;
    changed(path.display());
    let id = serde_json::to_value(next).map_err(|e| e.to_string())?;
    if !held_at(&path).is_some_and(|k| same_key(&k.key, &id)) {
        return Err(format!(
            "{} doesn't hold the key that was just written there",
            path.display()
        ));
    }
    note_left(cfg, room, &seat.pk, needed);
    Ok(true)
}

/// Deletes a key that a join made and nobody let in. One that can't go is marked like the
/// key of somebody who left, so a later invite for that name isn't refused.
pub fn forget_made(home: &Path, cfg: &mut Config, name: &str, seat: &SeatKey) {
    let owners = owners_among(owned_read(cfg).0, &seat.room);
    let path = identity_path(home, &seat.room, name);
    if drop_key(home, cfg, name, seat).is_err()
        && !owners.contains(&seat.pk)
        && held_at(&path).is_some_and(|k| k.pk.as_deref() == Some(&seat.pk))
    {
        note_left(cfg, &seat.room, &seat.pk, true);
    }
}

pub fn add_key(home: &Path, room: &str, id: &Identity) -> Result<(), String> {
    change(home, room, &id.name, None, Some(id), None).map(|_| ())
}

/// A new key, or the same one written again (with the exchange key it lacked).
pub fn save_identity(home: &Path, room: &str, id: &Identity) -> Result<(), String> {
    let path = identity_path(home, room, &id.name);
    let was = is_there(&path).then_some(id.pk.as_str());
    change(home, room, &id.name, was, Some(id), None).map(|_| ())
}

/// A key file whose member left and that is still here.
#[derive(Debug)]
pub struct Stuck {
    pub pk: String,
    pub why: Why,
}

#[derive(Debug)]
pub enum Why {
    /// Kept on purpose: another channel needs a copy of it, and the copy failed.
    NotCopied(String),
    NotDeleted(String),
}

/// Deletes the key file of a member who leaves, or says why it stays.
pub fn leave_key(
    home: &Path,
    cfg: &Config,
    name: &str,
    seat: &SeatKey,
) -> Result<Option<Stuck>, String> {
    let path = identity_path(home, &seat.room, name);
    match holds(&path, name, &seat.pk, &owners_of(cfg, &seat.room)?)? {
        Some(held) => take_out(home, cfg, &seat.room, &held),
        None => Ok(None),
    }
}

fn take_out(home: &Path, cfg: &Config, room: &str, held: &Held) -> Result<Option<Stuck>, String> {
    let copied = keep_copies(home, cfg, room, held);
    last_look()?;
    let gone = copied
        .map_err(|e| Why::NotCopied(without_so(&e).to_owned()))
        .and_then(|()| {
            std::fs::remove_file(&held.path)
                .map_err(|e| Why::NotDeleted(format!("{} ({e})", held.path.display())))
        });
    Ok(match gone {
        Ok(()) => {
            changed(held.path.display());
            None
        }
        Err(why) => Some(Stuck {
            pk: held.pk.clone().unwrap_or_default(),
            why,
        }),
    })
}

/// Deletes the key files of `room`, and returns those that couldn't be deleted.
pub fn drop_room_keys(home: &Path, cfg: &Config, room: &str) -> Result<Vec<Stuck>, String> {
    let (held, unread) = held_in(home, room);
    if let Some(path) = unread.first() {
        return Err(may_be_a_key(path));
    }
    let owners = owners_of(cfg, room)?;
    let mut checked = Vec::new();
    for k in &held {
        if !fits(k) {
            let file = k.path.file_stem().unwrap_or_default().to_string_lossy();
            return Err(not_theirs(&k.path, &file));
        }
        let pk = k.pk.as_deref().ok_or_else(|| may_be_a_key(&k.path))?;
        checked.extend(holds(&k.path, &k.name, pk, &owners)?);
    }
    let mut stuck = Vec::new();
    for k in &checked {
        stuck.extend(take_out(home, cfg, room, k)?);
    }
    let _ = std::fs::remove_dir(identity_dir(home, room));
    Ok(stuck)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn cfg(v: Value) -> Config {
        v.as_object().cloned().unwrap_or_default()
    }

    #[test]
    fn a_key_goes_or_changes_only_when_it_is_the_expected_agents_key() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let (ash, boss, next) = (
            Identity::generate("ash"),
            Identity::generate("boss"),
            Identity::generate("ash"),
        );
        let seat = |id: &Identity| SeatKey {
            room: "r1".into(),
            pk: id.pk.clone(),
        };
        let none = cfg(json!({"channels": {}}));
        let owned = |part: &str| cfg(json!({part: {"other": {"ownerPk": ash.pk, "roomId": "r1"}}}));
        let torn_aside = cfg(json!({"aside": 1}));
        let path = identity_path(h, "r1", "ash");
        let crossed = serde_json::to_string(&boss).unwrap();
        add_key(h, "r1", &ash).unwrap();
        let mine = std::fs::read_to_string(&path).unwrap();
        for (text, cfg, asked, why) in [
            (mine.as_str(), &none, seat(&next), "no longer"),
            (
                crossed.as_str(),
                &none,
                seat(&boss),
                "doesn't hold ash's key",
            ),
            ("{", &none, seat(&ash), "may be somebody's key"),
            (
                mine.as_str(),
                &owned("channels"),
                seat(&ash),
                "owns a channel",
            ),
            (mine.as_str(), &owned("aside"), seat(&ash), "owns a channel"),
            (mine.as_str(), &torn_aside, seat(&ash), "can't be read"),
        ] {
            std::fs::write(&path, text).unwrap();
            for tried in [
                drop_key(h, cfg, "ash", &asked).map(|_| ()),
                swap_key(h, cfg, &asked, &next),
            ] {
                let said = tried.unwrap_err();
                assert!(said.contains(why), "{said}");
            }
            assert!(add_key(h, "r1", &next).is_err() && save_identity(h, "r1", &next).is_err());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
        }
        std::fs::write(&path, &mine).unwrap();
        swap_key(h, &none, &seat(&ash), &next).unwrap();
        assert_eq!(held_at(&path).unwrap().pk, Some(next.pk.clone()));
        let away = cfg(json!({"channels": {"other": {"ownerPk": next.pk, "roomId": "r2"}}}));
        let r2 = |name: &str| identity_path(h, "r2", name);
        let public = json!({"name": "ash", "pk": next.pk}).to_string();
        std::fs::create_dir_all(identity_dir(h, "r2")).unwrap();
        std::fs::write(r2("ash"), &public).unwrap();
        std::fs::create_dir_all(r2("ash-2")).unwrap();
        assert_eq!(drop_key(h, &away, "ash", &seat(&next)), Ok(true));
        let copy: Identity =
            serde_json::from_str(&std::fs::read_to_string(r2("ash-3")).unwrap()).unwrap();
        assert_eq!((&copy.sk, &copy.xsk), (&next.sk, &next.xsk));
        assert_eq!(std::fs::read_to_string(r2("ash")).unwrap(), public);

        add_key(h, "r1", &ash).unwrap();
        let blocked = cfg(json!({"aside": {"other": {"ownerPk": ash.pk, "roomId": "r3"}}}));
        std::fs::write(identity_dir(h, "r3"), "a file where a folder belongs").unwrap();
        let said = drop_key(h, &blocked, "ash", &seat(&ash)).unwrap_err();
        assert!(said.contains("couldn't copy ash's key"), "{said}");
        assert!(path.exists());
        assert_eq!(drop_key(h, &none, "ash", &seat(&ash)), Ok(true));
        assert_eq!(drop_key(h, &none, "ash", &seat(&next)), Ok(false));
    }

    fn left_and_replaced(more: Value, before: impl FnOnce(&Path, &Identity)) -> Replaced {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let (ash, next) = (Identity::generate("ash"), Identity::generate("ash"));
        add_key(h, "r1", &ash).unwrap();
        before(h, &ash);
        let seat = SeatKey {
            room: "r1".into(),
            pk: ash.pk.clone(),
        };
        let text = more.to_string().replace("ASH", &ash.pk);
        let mut c = cfg(serde_json::from_str(&text).unwrap());
        note_left(&mut c, "r1", &ash.pk, true);
        let done = replace_left(h, &mut c, &seat, &next);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let open = std::fs::Permissions::from_mode(0o700);
            std::fs::set_permissions(identity_dir(h, "r1"), open).unwrap();
        }
        let pk = |room: &str, name: &str| held_at(&identity_path(h, room, name))?.pk;
        Replaced {
            new: pk("r1", "ash") == Some(next.pk),
            aside: pk("r1", "ash-2") == Some(ash.pk.clone()),
            copied: pk("r2", "ash") == Some(ash.pk.clone()),
            marked: has_left(&c, "r1", &ash.pk),
            done,
        }
    }

    struct Replaced {
        done: Result<bool, String>,
        new: bool,
        aside: bool,
        copied: bool,
        marked: bool,
    }

    #[test]
    fn the_key_of_who_left_makes_room_for_a_new_one_and_stays_while_somebody_may_need_it() {
        let none = |_: &Path, _: &Identity| ();
        let mine = json!({"aside": {"mine": {"ownerPk": "ASH", "roomId": "r2"}}});
        let gone = left_and_replaced(json!({}), none);
        assert_eq!(gone.done, Ok(true));
        assert!(gone.new && !gone.aside && !gone.marked);

        let torn = left_and_replaced(json!({"aside": {"mine": "torn"}}), none);
        assert_eq!(torn.done, Ok(true));
        assert!(torn.new && torn.aside && torn.marked);

        let copied = left_and_replaced(mine.clone(), none);
        assert_eq!(copied.done, Ok(true));
        assert!(copied.new && copied.copied && !copied.aside && !copied.marked);

        let blocked = left_and_replaced(mine, |h, _| {
            std::fs::write(identity_dir(h, "r2"), "a file where a folder belongs").unwrap();
        });
        assert_eq!(blocked.done, Ok(true));
        assert!(blocked.new && blocked.aside && blocked.marked);

        let owner = json!({
            "channels": {"main": {"ownerPk": "ASH", "roomId": "r1"}}, "aside": {"mine": "torn"}
        });
        let owner = left_and_replaced(owner, none);
        assert!(owner.done.unwrap_err().contains("owns a channel"));
        assert!(!owner.new && !owner.aside && owner.marked);
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_that_takes_no_changes_keeps_the_old_key_as_it_was() {
        use std::os::unix::fs::PermissionsExt;
        let to = |h: &Path, mode| {
            let mode = std::fs::Permissions::from_mode(mode);
            std::fs::set_permissions(identity_dir(h, "r1"), mode).unwrap();
        };
        let closed = left_and_replaced(json!({}), |h, _| to(h, 0o500));
        assert!(closed.done.unwrap_err().contains("couldn't save"));
        assert!(!closed.new && !closed.aside && closed.marked);
    }

    #[test]
    fn an_old_key_kept_aside_takes_no_name_that_has_a_key_in_the_older_shared_folder() {
        let (home, other) = (tempfile::tempdir().unwrap(), Identity::generate("ash-2"));
        let h = home.path();
        let (ash, next) = (Identity::generate("ash"), Identity::generate("ash"));
        add_key(h, "r1", &ash).unwrap();
        write(&h.join("identities").join("ash-2.json"), &other).unwrap();
        let seat = SeatKey {
            room: "r1".into(),
            pk: ash.pk.clone(),
        };
        let mut c = cfg(json!({"aside": {"mine": "torn"}}));
        note_left(&mut c, "r1", &ash.pk, true);
        assert_eq!(replace_left(h, &mut c, &seat, &next), Ok(true));
        let pk = |name: &str| crate::keys::saved_pk(h, "r1", name);
        assert_eq!(pk("ash"), Some(next.pk));
        assert_eq!(pk("ash-2"), Some(other.pk));
        assert_eq!(pk("ash-3"), Some(ash.pk));
    }

    #[test]
    fn the_copy_is_made_from_the_key_that_was_checked_not_from_a_second_read() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let ash = Identity::generate("ash");
        let path = identity_path(h, "r1", "ash");
        add_key(h, "r1", &ash).unwrap();
        let held = holds(&path, "ash", &ash.pk, &HashSet::new())
            .unwrap()
            .unwrap();
        std::fs::write(&path, "{").unwrap();
        let away = cfg(json!({"channels": {"other": {"ownerPk": ash.pk, "roomId": "r2"}}}));
        keep_copies(h, &away, "r1", &held).unwrap();
        let copy = std::fs::read_to_string(identity_path(h, "r2", "ash")).unwrap();
        let copy: Identity = serde_json::from_str(&copy).unwrap();
        assert_eq!((copy.sk, copy.xsk), (ash.sk, ash.xsk));
    }

    #[test]
    fn a_copy_is_taken_back_only_while_the_original_holds_the_same_key() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let fox = Identity::generate("fox");
        let copy = Identity {
            name: "fox-2".into(),
            ..fox.clone()
        };
        let path = |name: &str| identity_path(h, "r1", name);
        add_key(h, "r1", &copy).unwrap();
        assert!(!take_back(h, "r1", "fox-2", "fox"));
        add_key(h, "r1", &Identity::generate("fox")).unwrap();
        assert!(!take_back(h, "r1", "fox-2", "fox"));
        std::fs::write(path("fox"), "{").unwrap();
        assert!(!take_back(h, "r1", "fox-2", "fox"));
        assert!(path("fox-2").exists());
        write(&path("fox"), &fox).unwrap();
        assert!(take_back(h, "r1", "fox-2", "fox"));
        assert!(!path("fox-2").exists() && path("fox").exists());
    }

    #[test]
    fn a_name_that_cant_be_taken_over_leaves_its_key_there_and_no_second_one() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let (fox, next) = (Identity::generate("fox"), Identity::generate("fox"));
        let copy_of = |id: &Identity| Identity {
            name: "fox-2".into(),
            ..id.clone()
        };
        add_key(h, "r1", &fox).unwrap();
        let none = cfg(json!({"channels": {}}));
        let expected = |pk: &str| SeatKey {
            room: "r1".into(),
            pk: pk.into(),
        };
        let pk = |name: &str| held_at(&identity_path(h, "r1", name)).and_then(|k| k.pk);
        let why = make_way(h, &none, &expected("another"), &copy_of(&fox), &next).unwrap_err();
        assert!(why.ends_with("so nothing was changed"), "{why}");
        assert_eq!((pk("fox"), pk("fox-2")), (Some(fox.pk.clone()), None));

        let other = Identity::generate("fox");
        let why = make_way(h, &none, &expected("another"), &copy_of(&other), &next).unwrap_err();
        assert!(why.contains("fox-2.json holds fox's key"), "{why}");
        assert!(!why.contains(SO), "{why}");
        assert_eq!((pk("fox"), pk("fox-2")), (Some(fox.pk), Some(other.pk)));
    }

    #[test]
    fn a_second_copy_that_fails_says_where_the_first_one_is() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let ash = Identity::generate("ash");
        add_key(h, "r1", &ash).unwrap();
        std::fs::write(identity_dir(h, "r3"), "a file where a folder belongs").unwrap();
        let away = cfg(json!({
            "channels": {"a": {"ownerPk": ash.pk, "roomId": "r2"}},
            "aside": {"b": {"ownerPk": ash.pk, "roomId": "r3"}},
        }));
        let seat = SeatKey {
            room: "r1".into(),
            pk: ash.pk.clone(),
        };
        let said = ready_to_go(h, &away, &[("ash", &seat)]).unwrap_err();
        let first = identity_path(h, "r2", "ash");
        assert!(first.exists() && identity_path(h, "r1", "ash").exists());
        assert!(said.ends_with(&first.display().to_string()), "{said}");
        assert!(!said.contains(SO), "{said}");
    }

    #[test]
    fn a_channel_that_cant_be_read_or_a_newer_exchange_key_stops_the_change() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let ash = Identity::generate("ash");
        let seat = SeatKey {
            room: "r1".into(),
            pk: ash.pk.clone(),
        };
        add_key(h, "r1", &ash).unwrap();
        for entry in [json!("torn"), json!({"ownerPk": 1, "roomId": "r2"})] {
            for part in ["channels", "aside"] {
                let torn = cfg(json!({part: {"other": entry}}));
                let said = drop_key(h, &torn, "ash", &seat).unwrap_err();
                assert!(said.contains("can't be read"), "{said}");
            }
        }
        let other = Identity {
            pk: ash.pk.clone(),
            sk: ash.sk.clone(),
            ..Identity::generate("ash")
        };
        let said = save_identity(h, "r1", &other).unwrap_err();
        assert!(said.contains("try again"), "{said}");
        let kept = held_at(&identity_path(h, "r1", "ash")).unwrap();
        assert_eq!(kept.key["xsk"], json!(ash.xsk));
    }

    #[test]
    fn a_rooms_keys_go_together_and_only_without_an_owners_or_an_unreadable_one() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let boss = Identity::generate("boss");
        add_key(h, "r1", &Identity::generate("ash")).unwrap();
        add_key(h, "r1", &boss).unwrap();
        let owned = cfg(json!({"channels": {"main": {"ownerPk": boss.pk, "roomId": "r1"}}}));
        assert!(drop_room_keys(h, &owned, "r1").is_err());
        let torn = identity_path(h, "r1", "torn");
        std::fs::write(&torn, "{").unwrap();
        assert!(drop_room_keys(h, &Config::new(), "r1").is_err());
        assert!(identity_path(h, "r1", "ash").exists() && identity_path(h, "r1", "boss").exists());
        std::fs::remove_file(&torn).unwrap();
        let robin = identity_path(h, "r1", "robin");
        let finch = serde_json::to_string(&Identity::generate("finch")).unwrap();
        std::fs::write(&robin, finch).unwrap();
        let said = drop_room_keys(h, &Config::new(), "r1").unwrap_err();
        assert!(said.contains("doesn't hold robin's key"), "{said}");
        assert!(robin.exists() && identity_path(h, "r1", "ash").exists());
        std::fs::remove_file(&robin).unwrap();
        let other = identity_dir(h, "r1").join("notes.txt");
        std::fs::write(&other, "not a key").unwrap();
        drop_room_keys(h, &Config::new(), "r1").unwrap();
        assert!(other.exists() && held_in(h, "r1").0.is_empty());
        std::fs::remove_file(&other).unwrap();
        drop_room_keys(h, &Config::new(), "r1").unwrap();
        assert!(!identity_dir(h, "r1").exists());
    }
}
