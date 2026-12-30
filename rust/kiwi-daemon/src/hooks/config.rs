//! config.json as the TypeScript kiwi reads and writes it (src/config/file.ts): the same file,
//! the same `config.lock` folder lock, so a hook answered here and a TS command never write
//! over each other. Seats are kept as plain JSON objects, so fields this port doesn't know
//! survive a rewrite.

use crate::lock::Alive;
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

pub type Config = Map<String, Value>;
pub type Binding = Map<String, Value>;

const LOCK_WAIT_MS: u64 = 5_000;
const LOCK_STALE_MS: u128 = 30_000;
const LOCK_UNWRITTEN_MS: u128 = 2_000;

pub fn config_path(home: &Path) -> PathBuf {
    home.join("config.json")
}

/// The config, or `{"channels": {}}` when there is none. An unreadable file is an error.
pub fn load(home: &Path) -> Result<Config, String> {
    let path = config_path(home);
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let mut c = Map::new();
            c.insert("channels".into(), Value::Object(Map::new()));
            return Ok(c);
        }
        Err(e) => return Err(format!("{}: {e}", path.display())),
    };
    match serde_json::from_str::<Value>(&text) {
        Ok(Value::Object(m)) => Ok(m),
        Ok(_) => Err(format!("{} isn't a JSON object", path.display())),
        Err(e) => Err(format!(
            "{} isn't valid JSON ({e}): fix it, or move it aside and join your channels again",
            path.display()
        )),
    }
}

fn save(home: &Path, cfg: &Config) -> Result<(), String> {
    let mut text = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    text.push('\n');
    crate::paths::write_private(&config_path(home), text.as_bytes()).map_err(|e| e.to_string())
}

fn owner(lock: &Path) -> Option<(String, u32)> {
    let token = std::fs::read_to_string(lock.join("owner")).ok()?;
    let pid = token
        .split(':')
        .next()?
        .parse::<u32>()
        .ok()
        .filter(|p| *p > 0)?;
    Some((token, pid))
}

fn abandoned(lock: &Path, now: SystemTime, alive: impl Fn(u32) -> Alive) -> bool {
    let Ok(meta) = std::fs::metadata(lock) else {
        return false;
    };
    let age = meta
        .modified()
        .ok()
        .and_then(|m| now.duration_since(m).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0);
    match owner(lock) {
        None => age > LOCK_UNWRITTEN_MS,
        Some((_, pid)) => alive(pid) == Alive::Gone || age > LOCK_STALE_MS,
    }
}

fn token() -> String {
    let mut b = [0u8; 16];
    let _ = getrandom::getrandom(&mut b);
    let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}:{hex}", std::process::id())
}

/// Run `f` holding `lock` (a folder, as TS withLock makes it).
pub fn with_lock<T>(lock: &Path, f: impl FnOnce() -> T) -> Result<T, String> {
    let token = token();
    let deadline = std::time::Instant::now() + Duration::from_millis(LOCK_WAIT_MS);
    loop {
        if std::fs::create_dir(lock).is_ok() {
            let _ = std::fs::write(lock.join("owner"), &token);
            break;
        }
        if abandoned(lock, SystemTime::now(), crate::lock::alive) {
            let _ = std::fs::remove_dir_all(lock);
            continue;
        }
        if std::time::Instant::now() > deadline {
            return Err(format!(
                "couldn't lock {}; if no kiwi is running, delete it",
                lock.display()
            ));
        }
        std::thread::sleep(Duration::from_millis(15));
    }
    let out = f();
    if owner(lock).map(|o| o.0) == Some(token) {
        let _ = std::fs::remove_dir_all(lock);
    }
    Ok(out)
}

/// Runs `f` while nobody else changes config.json or a key file (TS lockedConfig).
pub fn locked<T>(home: &Path, f: impl FnOnce() -> T) -> Result<T, String> {
    let _ = std::fs::create_dir_all(home);
    with_lock(&home.join("config.lock"), f)
}

/// Read, change and write config.json under its lock (TS updateConfig).
pub fn update<T>(home: &Path, change: impl FnOnce(&mut Config) -> T) -> Result<T, String> {
    locked(home, || {
        let mut cfg = load(home)?;
        let out = change(&mut cfg);
        save(home, &cfg)?;
        Ok(out)
    })?
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// A string field of a JSON object, when non-empty... or present at all, as TS reads it.
pub fn s<'a>(b: &'a Map<String, Value>, k: &str) -> Option<&'a str> {
    b.get(k).and_then(Value::as_str)
}

pub fn n(b: &Map<String, Value>, k: &str) -> Option<i64> {
    b.get(k).and_then(Value::as_i64)
}

/// The channel's entry in `channels`, when this machine has it.
pub fn channel<'a>(cfg: &'a Config, alias: &str) -> Option<&'a Map<String, Value>> {
    cfg.get("channels")?.as_object()?.get(alias)?.as_object()
}

/// Every directory with seats, in the file's order.
pub fn binding_dirs(cfg: &Config) -> Vec<String> {
    cfg.get("bindings")
        .and_then(Value::as_object)
        .map(|b| b.keys().cloned().collect())
        .unwrap_or_default()
}

/// The seats kept for one directory (TS seatsAt): one seat is stored as a plain object.
pub fn seats_at(cfg: &Config, dir: &str) -> Vec<Binding> {
    let v = cfg.get("bindings").and_then(|b| b.get(dir));
    let list: Vec<&Value> = match v {
        Some(Value::Array(a)) => a.iter().collect(),
        Some(v @ Value::Object(_)) => vec![v],
        _ => vec![],
    };
    list.into_iter()
        .filter_map(Value::as_object)
        .filter(|b| {
            b.get("alias").is_some_and(Value::is_string)
                && b.get("as").is_some_and(Value::is_string)
        })
        .cloned()
        .collect()
}

/// Keep `seats` for `dir` (TS store).
pub fn store(cfg: &mut Config, dir: &str, seats: Vec<Binding>) {
    let mut bindings = cfg
        .get("bindings")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if seats.is_empty() {
        bindings.shift_remove(dir);
    } else if seats.len() == 1 {
        bindings.insert(
            dir.into(),
            Value::Object(seats.into_iter().next().unwrap_or_default()),
        );
    } else {
        bindings.insert(
            dir.into(),
            Value::Array(seats.into_iter().map(Value::Object).collect()),
        );
    }
    cfg.insert("bindings".into(), Value::Object(bindings));
}

pub fn alias(b: &Binding) -> &str {
    s(b, "alias").unwrap_or("")
}

pub fn agent(b: &Binding) -> &str {
    s(b, "as").unwrap_or("")
}

pub fn same_seat(a: &Binding, b: &Binding) -> bool {
    alias(a) == alias(b) && agent(a) == agent(b)
}

/// A copy without these fields (TS omit).
pub fn omit(b: &Binding, keys: &[&str]) -> Binding {
    b.iter()
        .filter(|(k, _)| !keys.contains(&k.as_str()))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn update_keeps_unknown_fields_and_one_seat_as_an_object() {
        let home = tempfile::tempdir().unwrap();
        std::fs::write(
            config_path(home.path()),
            r#"{"channels":{"a":{"code":"x"}},"zz":1,"bindings":{"/w":{"alias":"a","as":"b","odd":[1]}}}"#,
        )
        .unwrap();
        update(home.path(), |c| {
            let mut seats = seats_at(c, "/w");
            seats[0].insert("seen".into(), json!(5));
            store(c, "/w", seats);
        })
        .unwrap();
        let c = load(home.path()).unwrap();
        assert_eq!(c["zz"], json!(1));
        assert_eq!(
            c["bindings"]["/w"],
            json!({"alias":"a","as":"b","odd":[1],"seen":5})
        );
        assert!(!home.path().join("config.lock").exists());
        let text = std::fs::read_to_string(config_path(home.path())).unwrap();
        assert!(text.starts_with("{\n  \"channels\"") && text.ends_with("}\n"));
    }

    #[test]
    fn an_abandoned_lock_is_taken() {
        let home = tempfile::tempdir().unwrap();
        let lock = home.path().join("config.lock");
        std::fs::create_dir(&lock).unwrap();
        std::fs::write(lock.join("owner"), "999999999:x").unwrap();
        assert_eq!(with_lock(&lock, || 7).unwrap(), 7);
    }

    #[test]
    fn a_lock_whose_owner_nobody_can_ask_about_waits_until_it_is_stale() {
        let home = tempfile::tempdir().unwrap();
        let lock = home.path().join("config.lock");
        std::fs::create_dir(&lock).unwrap();
        std::fs::write(lock.join("owner"), "4242:x").unwrap();
        let young = SystemTime::now();
        let stale = young + Duration::from_secs(31);
        assert!(!abandoned(&lock, young, |_| Alive::Runs));
        assert!(!abandoned(&lock, young, |_| Alive::Unknown));
        assert!(abandoned(&lock, young, |_| Alive::Gone));
        assert!(abandoned(&lock, stale, |_| Alive::Runs));
        assert!(abandoned(&lock, stale, |_| Alive::Unknown));
    }
}
