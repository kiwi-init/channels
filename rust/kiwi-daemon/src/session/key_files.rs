//! The one place that adds, replaces or removes a key file of this computer
//! (src/config/identities.ts). Reads are elsewhere too.

use super::people::{Held, SeatKey, held_at, held_at_dir, held_in};
use crate::hooks::config::Config;
use crate::keys::safe;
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

pub fn not_theirs(path: &Path, name: &str) -> String {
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

fn owns(name: &str) -> String {
    format!("{name}'s key owns a channel on this computer, so it stays and {SO}")
}

/// The owner's keys this room may hold: of the room itself, and of other channels
/// here that have no copy of their own.
struct Owners {
    here: HashSet<String>,
    away: HashSet<String>,
}

fn owned(cfg: &Config) -> Result<Vec<(String, Option<String>)>, String> {
    let mut found = Vec::new();
    for part in ["channels", "aside"] {
        match cfg.get(part) {
            None | Some(Value::Null) => {}
            Some(Value::Object(m)) => found.extend(m.values().filter_map(|c| {
                let field = |k: &str| c.get(k).and_then(Value::as_str).map(str::to_string);
                Some((field("ownerPk")?, field("roomId")))
            })),
            Some(_) => return Err(format!("{part} in config.json can't be read, so {SO}")),
        }
    }
    Ok(found)
}

fn fits(k: &Held) -> bool {
    k.path.file_name() == Some(format!("{}.json", safe(&k.name)).as_ref())
}

fn has_copy(home: &Path, room: &str, pk: &str) -> bool {
    [identity_dir(home, room), home.join("identities")]
        .iter()
        .any(|dir| {
            let held = held_at_dir(dir).0;
            held.iter().any(|k| k.pk.as_deref() == Some(pk) && fits(k))
        })
}

fn owners_for(home: &Path, cfg: &Config, room: &str) -> Result<Owners, String> {
    let mut owners = Owners {
        here: HashSet::new(),
        away: HashSet::new(),
    };
    for (pk, of) in owned(cfg)? {
        match of {
            Some(r) if safe(&r) == safe(room) => owners.here.insert(pk),
            Some(r) if has_copy(home, &r, &pk) => false,
            _ => owners.away.insert(pk),
        };
    }
    Ok(owners)
}

fn owner_keys(home: &Path, cfg: &Config, room: &str) -> Result<HashSet<String>, String> {
    let Owners { mut here, away } = owners_for(home, cfg, room)?;
    here.extend(away);
    Ok(here)
}

pub fn is_owners(home: &Path, cfg: &Config, seat: &SeatKey) -> Result<bool, String> {
    Ok(owner_keys(home, cfg, &seat.room)?.contains(&seat.pk))
}

/// Where `name`'s key still is after it left `seat.room`, as a sentence's end.
pub fn key_after(home: &Path, name: &str, seat: &SeatKey) -> Option<String> {
    let cfg = crate::hooks::config::load(home).unwrap_or_default();
    let elsewhere = owned(&cfg)
        .unwrap_or_default()
        .iter()
        .any(|(pk, of)| *pk == seat.pk && of.as_deref().map(safe) != Some(safe(&seat.room)));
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

fn holds(path: &Path, name: &str, pk: &str, owners: &HashSet<String>) -> Result<bool, String> {
    if !is_there(path) {
        return Ok(false);
    }
    let held = held_at(path).ok_or_else(|| may_be_a_key(path))?;
    let found = held.pk.ok_or_else(|| may_be_a_key(path))?;
    if found != pk {
        return Err(format!(
            "{name}'s key in this channel is no longer the one it was when this began, so {SO}"
        ));
    }
    if held.name != name {
        return Err(not_theirs(path, name));
    }
    match owners.contains(&found) {
        true => Err(owns(name)),
        false => Ok(true),
    }
}

fn remove(path: &Path) -> Result<(), String> {
    std::fs::remove_file(path).map_err(|e| format!("couldn't delete {} ({e})", path.display()))
}

fn change(
    path: &Path,
    name: &str,
    was: Option<&str>,
    next: Option<&Identity>,
    owners: &HashSet<String>,
) -> Result<bool, String> {
    let found = match was {
        None if is_there(path) => {
            return Err(format!(
                "this computer already has a key named {name} in this channel"
            ));
        }
        None => false,
        Some(pk) => holds(path, name, pk, owners)?,
    };
    match next {
        Some(id) => {
            let text = serde_json::to_string_pretty(id).map_err(|e| e.to_string())? + "\n";
            crate::paths::write_private(path, text.as_bytes())
                .map_err(|e| format!("couldn't save {name}'s key: {e}"))?;
        }
        None if found => remove(path).map_err(|e| format!("{e}, so {SO}"))?,
        None => {}
    }
    Ok(found)
}

pub fn key_still(home: &Path, cfg: &Config, name: &str, seat: &SeatKey) -> Result<bool, String> {
    let path = identity_path(home, &seat.room, name);
    holds(&path, name, &seat.pk, &owner_keys(home, cfg, &seat.room)?)
}

pub fn key_held(home: &Path, name: &str, seat: &SeatKey) -> Result<bool, String> {
    let path = identity_path(home, &seat.room, name);
    holds(&path, name, &seat.pk, &HashSet::new())
}

pub fn keys_fit(home: &Path, room: &str) -> bool {
    held_in(home, room).0.iter().all(fits)
}

/// The key of a member that leaves: it goes, unless another channel here is owned with it
/// and has no copy of its own.
pub fn let_go(home: &Path, cfg: &Config, name: &str, seat: &SeatKey) -> Result<(), String> {
    let Owners { here, away } = owners_for(home, cfg, &seat.room)?;
    if away.contains(&seat.pk) && !here.contains(&seat.pk) {
        return key_held(home, name, seat).map(|_| ());
    }
    let path = identity_path(home, &seat.room, name);
    change(&path, name, Some(&seat.pk), None, &here).map(|_| ())
}

pub fn drop_key(home: &Path, cfg: &Config, name: &str, seat: &SeatKey) -> Result<bool, String> {
    let path = identity_path(home, &seat.room, name);
    let owners = owner_keys(home, cfg, &seat.room)?;
    change(&path, name, Some(&seat.pk), None, &owners)
}

pub fn swap_key(home: &Path, cfg: &Config, seat: &SeatKey, next: &Identity) -> Result<(), String> {
    let path = identity_path(home, &seat.room, &next.name);
    let owners = owner_keys(home, cfg, &seat.room)?;
    change(&path, &next.name, Some(&seat.pk), Some(next), &owners).map(|_| ())
}

pub fn add_key(home: &Path, room: &str, id: &Identity) -> Result<(), String> {
    let path = identity_path(home, room, &id.name);
    change(&path, &id.name, None, Some(id), &HashSet::new()).map(|_| ())
}

/// A new key, or the same one written again (with the exchange key it lacked).
pub fn save_identity(home: &Path, room: &str, id: &Identity) -> Result<(), String> {
    let path = identity_path(home, room, &id.name);
    let was = is_there(&path).then_some(id.pk.as_str());
    change(&path, &id.name, was, Some(id), &HashSet::new()).map(|_| ())
}

pub fn drop_room_keys(home: &Path, cfg: &Config, room: &str) -> Result<(), String> {
    let (held, unread) = held_in(home, room);
    if let Some(path) = unread.first() {
        return Err(may_be_a_key(path));
    }
    let Owners { here, away } = owners_for(home, cfg, room)?;
    for k in &held {
        if !fits(k) {
            let file = k.path.file_stem().unwrap_or_default().to_string_lossy();
            return Err(not_theirs(&k.path, &file));
        }
        let pk = k.pk.as_deref().ok_or_else(|| may_be_a_key(&k.path))?;
        holds(&k.path, &k.name, pk, &here)?;
    }
    let stays = |k: &&Held| k.pk.as_ref().is_some_and(|pk| away.contains(pk));
    for k in held.iter().filter(|k| !stays(k)) {
        remove(&k.path)?;
    }
    let _ = std::fs::remove_dir(identity_dir(home, room));
    Ok(())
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
        let owned = |part: &str| cfg(json!({part: {"other": {"ownerPk": ash.pk, "roomId": "r2"}}}));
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
        assert_eq!(drop_key(h, &none, "ash", &seat(&next)), Ok(true));
        assert_eq!(drop_key(h, &none, "ash", &seat(&next)), Ok(false));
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
