//! config.json as the TypeScript kiwi reads and writes it (src/config/file.ts): the same file,
//! the same `config.lock` folder lock, so a hook answered here and a TS command never write
//! over each other. Seats are kept as plain JSON objects, so fields this port doesn't know
//! survive a rewrite.

use super::procs::{Procs, System, ended, start_now};
use crate::lock::Alive;
use serde_json::{Map, Value};
use std::cell::RefCell;
use std::collections::HashMap;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime};

pub type Config = Map<String, Value>;
pub type Binding = Map<String, Value>;

const LOCK_WAIT_MS: u64 = 5_000;
const LOCK_STALE_MS: u128 = 30_000;
const LOCK_UNWRITTEN_MS: u128 = 2_000;
const LOCK_AHEAD_MS: u128 = 86_400_000;

pub fn config_path(home: &Path) -> PathBuf {
    home.join("config.json")
}

/// The config, or `{"channels": {}}` when there is none. An unreadable file is an error.
pub fn load(home: &Path) -> Result<Config, String> {
    let path = config_path(home);
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(e) if e.kind() == ErrorKind::NotFound => {
            return Ok(none());
        }
        Err(e) => return Err(format!("{}: {e}", path.display())),
    };
    parse(&path, &text)
}

pub(crate) fn none() -> Config {
    Map::from_iter([("channels".to_owned(), Value::Object(Map::new()))])
}

pub(crate) fn parse(path: &Path, text: &str) -> Result<Config, String> {
    match serde_json::from_str::<Value>(text) {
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

struct Owner {
    token: String,
    pid: u32,
    space: Option<String>,
    start: Option<String>,
}

fn owner(lock: &Path) -> Option<Owner> {
    let token = std::fs::read_to_string(lock.join("owner")).ok()?;
    let given = |s: &&str| !s.is_empty();
    let mut parts = token.splitn(3, ':');
    let number = parts
        .next()
        .filter(|n| n.bytes().all(|b| b.is_ascii_digit()))?;
    let pid = number.parse::<u32>().ok().filter(|p| *p > 0)?;
    let space = parts.next().and_then(|r| r.split('@').nth(1));
    let space = space.filter(given).map(str::to_string);
    let start = parts.next().filter(given).map(str::to_string);
    Some(Owner {
        token,
        pid,
        space,
        start,
    })
}

fn pid_space() -> Option<String> {
    if cfg!(target_os = "linux") {
        let link = std::fs::read_link("/proc/self/ns/pid").ok()?;
        let digits = |c: &char| c.is_ascii_digit();
        let id: String = link.to_string_lossy().chars().filter(digits).collect();
        return Some(id).filter(|id| !id.is_empty());
    }
    Some(if cfg!(windows) { "win32" } else { "darwin" }.into())
}

struct Me {
    space: Option<String>,
    start: Option<String>,
}

fn me() -> &'static Me {
    static ME: OnceLock<Me> = OnceLock::new();
    ME.get_or_init(|| Me {
        space: pid_space(),
        start: start_now(std::process::id()),
    })
}

fn elsewhere(o: &Owner) -> bool {
    o.space.is_some() && o.space != me().space
}

fn age(lock: &Path, now: SystemTime) -> Option<Duration> {
    let Ok(taken) = std::fs::metadata(lock).ok()?.modified() else {
        return Some(Duration::ZERO);
    };
    Some(match now.duration_since(taken) {
        Ok(age) => age,
        Err(ahead) if ahead.duration().as_millis() > LOCK_AHEAD_MS => Duration::MAX,
        Err(_) => Duration::ZERO,
    })
}

fn abandoned(
    lock: &Path,
    now: SystemTime,
    alive: impl Fn(u32) -> Alive,
    mut start_of: impl FnMut(u32) -> Option<String>,
) -> bool {
    let Some(age) = age(lock, now).map(|d| d.as_millis()) else {
        return false;
    };
    match owner(lock) {
        None => age > LOCK_UNWRITTEN_MS,
        Some(o) if elsewhere(&o) => age > LOCK_STALE_MS,
        Some(o) if alive(o.pid) == Alive::Gone => true,
        Some(o) => age > LOCK_STALE_MS && (o.start.is_none() || start_of(o.pid) != o.start),
    }
}

fn start_if_running(pid: u32) -> Option<String> {
    (!ended(pid)).then(|| start_now(pid)).flatten()
}

fn take_over(lock: &Path, start_of: impl FnMut(u32) -> Option<String>) -> bool {
    let mut turn = lock.as_os_str().to_owned();
    turn.push(".taking");
    let turn = PathBuf::from(turn);
    if std::fs::create_dir(&turn).is_err() {
        if age(&turn, SystemTime::now()).is_some_and(|d| d.as_millis() > LOCK_STALE_MS) {
            let _ = std::fs::remove_dir_all(&turn);
        }
        return false;
    }
    let gone = abandoned(lock, SystemTime::now(), crate::lock::alive, start_of)
        && std::fs::remove_dir_all(lock).is_ok();
    let _ = std::fs::remove_dir_all(&turn);
    gone
}

fn who_holds(lock: &Path) -> String {
    let Some(o) = owner(lock) else {
        return "if no kiwi is running, delete it".into();
    };
    let held = age(lock, SystemTime::now()).unwrap_or_default();
    let since = match held.as_secs() {
        _ if held == Duration::MAX => "since before the clock was set back".into(),
        seconds @ 0..120 => format!("for {seconds} s"),
        seconds => format!("for {} min", (seconds + 30) / 60),
    };
    if elsewhere(&o) {
        return format!(
            "a process in another container or system has held it {since}. Try again: after 30 s it is free"
        );
    }
    if o.start.is_none() || start_if_running(o.pid) != o.start {
        return format!("process {} has held it {since}", o.pid);
    }
    let name = System.info(o.pid).map(|p| format!(" ({})", p.name));
    format!(
        "process {}{} has held it {since}. It is free again when that process ends, or goes on if it is paused",
        o.pid,
        name.unwrap_or_default()
    )
}

fn token() -> String {
    let mut b = [0u8; 16];
    let _ = getrandom::getrandom(&mut b);
    let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
    let part = |mark: char, v: &Option<String>| {
        v.as_ref().map(|v| format!("{mark}{v}")).unwrap_or_default()
    };
    let Me { space, start } = me();
    let (space, start) = (part('@', space), part(':', start));
    format!("{}:{hex}{space}{start}", std::process::id())
}

struct Taken {
    lock: PathBuf,
    token: String,
    changed: Vec<String>,
}

thread_local! {
    static TAKEN: RefCell<Vec<Taken>> = const { RefCell::new(Vec::new()) };
}

struct Holding;

impl Holding {
    fn note(lock: &Path, token: &str) -> Holding {
        let taken = Taken {
            lock: lock.to_path_buf(),
            token: token.to_string(),
            changed: Vec::new(),
        };
        TAKEN.with_borrow_mut(|all| all.push(taken));
        Holding
    }
}

impl Drop for Holding {
    fn drop(&mut self) {
        TAKEN.with_borrow_mut(|all| all.pop());
    }
}

fn ours(lock: &Path, token: &str) -> bool {
    owner(lock).is_some_and(|o| o.token == token)
}

pub fn last_look() -> Result<(), String> {
    TAKEN.with_borrow(|all| {
        let Some(lost) = all.iter().find(|t| !ours(&t.lock, &t.token)) else {
            return Ok(());
        };
        let changed = match lost.changed.is_empty() {
            true => String::new(),
            false => format!(". Already changed before that: {}", lost.changed.join(", ")),
        };
        Err(format!(
            "config.json was not saved, because another command took {} over while this one was paused: try again{changed}",
            lost.lock.display()
        ))
    })
}

pub fn changed(what: impl std::fmt::Display) {
    TAKEN.with_borrow_mut(|all| {
        if let Some(t) = all.last_mut() {
            t.changed.push(what.to_string());
        }
    });
}

/// Run `f` holding `lock` (a folder, as TS withLock makes it).
pub fn with_lock<T>(lock: &Path, f: impl FnOnce() -> T) -> Result<T, String> {
    let token = token();
    let mut starts = HashMap::new();
    let deadline = std::time::Instant::now() + Duration::from_millis(LOCK_WAIT_MS);
    loop {
        let refused = match std::fs::create_dir(lock) {
            Ok(()) => break,
            Err(e) => e,
        };
        let taken = refused.kind() == ErrorKind::AlreadyExists;
        let being_deleted = cfg!(windows) && refused.kind() == ErrorKind::PermissionDenied;
        if !taken && !being_deleted || std::time::Instant::now() > deadline {
            let why = match taken {
                true => who_holds(lock),
                false => refused.to_string(),
            };
            return Err(format!("couldn't lock {}: {why}", lock.display()));
        }
        let mut start_of = |pid| {
            let start = starts.entry(pid).or_insert_with(|| start_if_running(pid));
            start.clone()
        };
        if abandoned(lock, SystemTime::now(), crate::lock::alive, &mut start_of)
            && take_over(lock, start_of)
        {
            continue;
        }
        std::thread::sleep(Duration::from_millis(15));
    }
    if let Err(e) = std::fs::write(lock.join("owner"), &token) {
        let _ = std::fs::remove_dir(lock);
        return Err(format!(
            "couldn't lock {}: its owner file can't be written ({e})",
            lock.display()
        ));
    }
    let holding = Holding::note(lock, &token);
    let out = f();
    drop(holding);
    if ours(lock, &token) {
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
        last_look()?;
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
    fn one_command_at_a_time_takes_an_abandoned_lock_over() {
        let home = tempfile::tempdir().unwrap();
        let lock = home.path().join("config.lock");
        let turn = home.path().join("config.lock.taking");
        std::fs::create_dir(&lock).unwrap();
        std::fs::write(lock.join("owner"), token()).unwrap();
        assert!(!take_over(&lock, start_if_running));
        assert!(lock.join("owner").exists() && !turn.exists());
        std::fs::write(lock.join("owner"), "999999999:x").unwrap();
        std::fs::create_dir(&turn).unwrap();
        assert!(!take_over(&lock, start_if_running));
        assert!(lock.exists() && turn.exists());
        #[cfg(unix)]
        {
            let old = SystemTime::now() - Duration::from_secs(3_600);
            let opened = std::fs::File::open(&turn).unwrap();
            opened.set_modified(old).unwrap();
            assert_eq!(with_lock(&lock, || 7).unwrap(), 7);
            assert!(!lock.exists() && !turn.exists());
        }
    }

    #[test]
    fn commands_that_find_the_same_abandoned_lock_run_one_after_the_other() {
        let home = tempfile::tempdir().unwrap();
        let lock = home.path().join("config.lock");
        std::fs::create_dir(&lock).unwrap();
        std::fs::write(lock.join("owner"), "999999999:x").unwrap();
        let inside = std::sync::atomic::AtomicUsize::new(0);
        let start = std::sync::Barrier::new(8);
        std::thread::scope(|s| {
            for _ in 0..8 {
                s.spawn(|| {
                    start.wait();
                    with_lock(&lock, || {
                        use std::sync::atomic::Ordering::SeqCst;
                        assert_eq!(inside.fetch_add(1, SeqCst), 0);
                        std::thread::sleep(Duration::from_millis(10));
                        inside.fetch_sub(1, SeqCst);
                    })
                    .unwrap();
                });
            }
        });
        assert!(!lock.exists());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_process_that_ended_but_was_never_cleared_away_holds_no_lock() {
        let mut child = std::process::Command::new("true").spawn().unwrap();
        let pid = child.id();
        while !ended(pid) {
            std::thread::sleep(Duration::from_millis(5));
        }
        let home = tempfile::tempdir().unwrap();
        let lock = home.path().join("config.lock");
        std::fs::create_dir(&lock).unwrap();
        let start = start_now(pid).unwrap();
        std::fs::write(lock.join("owner"), format!("{pid}:x:{start}")).unwrap();
        let old = SystemTime::now() + Duration::from_secs(3_600);
        let alive = crate::lock::alive;
        assert!(abandoned(&lock, old, alive, start_if_running));
        assert!(!who_holds(&lock).contains("ends"));
        child.wait().unwrap();
    }

    #[test]
    fn a_lock_whose_owner_nobody_can_ask_about_waits_until_it_is_stale() {
        let home = tempfile::tempdir().unwrap();
        let lock = home.path().join("config.lock");
        std::fs::create_dir(&lock).unwrap();
        std::fs::write(lock.join("owner"), "4242:x").unwrap();
        let young = SystemTime::now();
        let stale = young + Duration::from_secs(31);
        let never = |_| -> Option<String> { panic!("a lock without a start time asks nobody") };
        assert!(!abandoned(&lock, young, |_| Alive::Runs, never));
        assert!(!abandoned(&lock, young, |_| Alive::Unknown, never));
        assert!(abandoned(&lock, young, |_| Alive::Gone, never));
        assert!(abandoned(&lock, stale, |_| Alive::Runs, never));
        assert!(abandoned(&lock, stale, |_| Alive::Unknown, never));
    }

    #[test]
    fn an_old_lock_is_trusted_while_its_process_started_when_the_lock_says() {
        let home = tempfile::tempdir().unwrap();
        let lock = home.path().join("config.lock");
        std::fs::create_dir(&lock).unwrap();
        let old = SystemTime::now() + Duration::from_secs(3_600);
        for start in ["boot-id:123", "win:134", "Wed Dec 30 13:00:00 2026"] {
            std::fs::write(lock.join("owner"), format!("4242:x:{start}")).unwrap();
            let runs = |_| Alive::Runs;
            assert!(!abandoned(&lock, old, runs, |_| Some(start.into())));
            assert!(abandoned(&lock, old, runs, |_| Some("another".into())));
            assert!(abandoned(&lock, old, runs, |_| None));
            assert!(abandoned(
                &lock,
                old,
                |_| Alive::Gone,
                |_| Some(start.into())
            ));
        }
    }

    #[test]
    fn a_lock_from_before_the_clock_was_set_back_is_old_unless_its_process_is_known() {
        let home = tempfile::tempdir().unwrap();
        let lock = home.path().join("config.lock");
        std::fs::create_dir(&lock).unwrap();
        let day = Duration::from_secs(86_400);
        let runs = |_| Alive::Runs;
        let start = |_| Some("boot:1".to_string());
        for (owner, trusted) in [
            ("", false),
            ("4242:x", false),
            ("4242:x@elsewhere:boot:1", false),
            ("4242:x:boot:1", true),
        ] {
            std::fs::write(lock.join("owner"), owner).unwrap();
            let taken = std::fs::metadata(&lock).unwrap().modified().unwrap();
            let just_over = taken - day - Duration::from_millis(1);
            let just_under = taken - day + Duration::from_millis(1);
            assert_eq!(
                abandoned(&lock, just_over, runs, start),
                !trusted,
                "{owner}"
            );
            assert!(!abandoned(&lock, just_under, runs, start), "{owner}");
        }
    }

    #[test]
    fn only_digits_are_a_process_number() {
        let home = tempfile::tempdir().unwrap();
        let lock = home.path().join("config.lock");
        std::fs::create_dir(&lock).unwrap();
        for (number, read) in [
            ("7", Some(7)),
            ("0007", Some(7)),
            ("4294967295", Some(u32::MAX)),
            ("00004294967295", Some(u32::MAX)),
            ("7\n", None),
            ("7\r\n", None),
            ("00", None),
            ("4294967296", None),
            ("1e0", None),
            ("+7", None),
            (" 7", None),
            ("0x7", None),
            ("0", None),
            ("", None),
        ] {
            std::fs::write(lock.join("owner"), format!("{number}:x")).unwrap();
            assert_eq!(owner(&lock).map(|o| o.pid), read, "{number}");
        }
    }

    #[test]
    fn a_process_number_from_another_container_says_nothing() {
        let home = tempfile::tempdir().unwrap();
        let lock = home.path().join("config.lock");
        std::fs::create_dir(&lock).unwrap();
        let young = SystemTime::now();
        let stale = young + Duration::from_secs(31);
        let here = me().space.clone().unwrap();
        for (space, waits) in [("elsewhere", true), (here.as_str(), false)] {
            std::fs::write(lock.join("owner"), format!("4242:x@{space}:boot:1")).unwrap();
            let start = |_| Some("boot:1".to_string());
            assert_eq!(abandoned(&lock, young, |_| Alive::Gone, start), !waits);
            assert_eq!(abandoned(&lock, stale, |_| Alive::Runs, start), waits);
            assert_eq!(who_holds(&lock).contains("another container"), waits);
        }
    }

    #[test]
    fn a_command_whose_lock_was_taken_over_stops_before_it_changes_anything() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let lock = h.join("config.lock");
        let theirs = json!({"channels": {"theirs": {}}});
        let taken_over = || {
            std::fs::write(lock.join("owner"), "4242:another").unwrap();
            std::fs::write(config_path(h), theirs.to_string()).unwrap();
        };
        let first = h.join("first.json");
        for gone in [false, true] {
            let _ = std::fs::remove_dir_all(&lock);
            let said = update(h, |cfg| {
                cfg.insert("mine".into(), json!(1));
                if gone {
                    changed(first.display());
                }
                taken_over();
                assert!(last_look().is_err());
            })
            .unwrap_err();
            assert!(said.contains("config.json was not saved"), "{said}");
            assert_eq!(said.contains("first.json"), gone, "{said}");
            assert_eq!(Value::Object(load(h).unwrap()), theirs);
            assert!(lock.join("owner").exists());
        }
        last_look().unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_lock_whose_owner_cannot_be_written_is_given_up_at_once_and_leaves_nothing() {
        let longest = if cfg!(target_os = "macos") {
            1024
        } else {
            4096
        };
        let home = tempfile::tempdir().unwrap();
        let mut dir = home.path().canonicalize().unwrap();
        while dir.as_os_str().len() < longest - 250 {
            dir.push("d".repeat(200));
        }
        std::fs::create_dir_all(&dir).unwrap();
        let lock = dir.join("l".repeat(longest - 4 - dir.as_os_str().len() - 1));
        let said = with_lock(&lock, || panic!("ran without an owner")).unwrap_err();
        assert!(said.contains("its owner file can't be written"), "{said}");
        assert!(!lock.exists());
    }

    #[test]
    fn a_lock_that_cannot_be_made_is_refused_at_once_with_the_reason() {
        let home = tempfile::tempdir().unwrap();
        let lock = home.path().join("missing").join("config.lock");
        let why = std::fs::create_dir(&lock).unwrap_err().to_string();
        let began = std::time::Instant::now();
        let said = with_lock(&lock, || panic!("ran without a lock")).unwrap_err();
        assert!(began.elapsed() < Duration::from_millis(LOCK_WAIT_MS));
        assert_eq!(said, format!("couldn't lock {}: {why}", lock.display()));
    }

    #[test]
    fn a_lock_notes_when_this_process_started() {
        let home = tempfile::tempdir().unwrap();
        let lock = home.path().join("config.lock");
        let me = std::process::id();
        let noted = with_lock(&lock, || owner(&lock).unwrap()).unwrap();
        assert_eq!((noted.pid, noted.start), (me, start_now(me)));
        assert!(start_now(me).is_some());
    }
}
