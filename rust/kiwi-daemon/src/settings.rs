use crate::hooks::config::{self, Config};
use crate::keys::Stamp;
use crate::seat_wake::{SeatRecords, records_by_seat};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant, SystemTime};

#[derive(Default)]
pub struct Settings {
    pub cfg: Config,
    records: SeatRecords,
    rooms: HashMap<String, Arc<Map<String, Value>>>,
}

impl Settings {
    fn of(cfg: Config) -> Settings {
        let records = records_by_seat(&cfg);
        let mut rooms = HashMap::new();
        let channels = cfg.get("channels").and_then(Value::as_object);
        for ch in channels.into_iter().flat_map(|all| all.values()) {
            if let (Some(room), Some(ch)) =
                (ch.get("roomId").and_then(Value::as_str), ch.as_object())
            {
                rooms
                    .entry(room.to_owned())
                    .or_insert_with(|| Arc::new(ch.clone()));
            }
        }
        Settings {
            cfg,
            records,
            rooms,
        }
    }

    pub fn room(&self, room: &str) -> Option<Arc<Map<String, Value>>> {
        self.rooms.get(room).cloned()
    }

    pub fn record(&self, alias: &str, agent: &str) -> Option<&Value> {
        self.records.get(&(alias.to_owned(), agent.to_owned()))
    }
}

const PATIENCE: Duration = Duration::from_secs(2);

#[derive(Default)]
struct Known {
    state: Mutex<State>,
    done: Condvar,
}

#[derive(Default)]
struct State {
    seen: Option<Seen>,
    reading: bool,
    stuck: bool,
    #[cfg(test)]
    parsed: usize,
}

struct Seen {
    stamp: Option<Stamp>,
    settled: bool,
    text: Option<u64>,
    settings: Option<Arc<Settings>>,
}

impl State {
    fn last(&self) -> Option<Arc<Settings>> {
        self.seen.as_ref()?.settings.clone()
    }
}

struct Reading<'a>(&'a Known);

impl Drop for Reading<'_> {
    fn drop(&mut self) {
        let mut state = held(&self.0.state);
        (state.reading, state.stuck) = (false, false);
        drop(state);
        self.0.done.notify_all();
    }
}

type Homes = Mutex<HashMap<PathBuf, Arc<Known>>>;

fn held<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

fn known(home: &Path) -> Arc<Known> {
    static HOMES: OnceLock<Homes> = OnceLock::new();
    let mut homes = held(HOMES.get_or_init(Default::default));
    if let Some(known) = homes.get(home) {
        return known.clone();
    }
    homes.entry(home.to_owned()).or_default().clone()
}

fn print_of(text: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    text.hash(&mut hasher);
    hasher.finish()
}

pub fn read(home: &Path) -> Option<Arc<Settings>> {
    let file = |path: &Path| std::fs::read_to_string(path);
    read_with(&known(home), &config::config_path(home), PATIENCE, file)
}

fn read_with(
    known: &Known,
    path: &Path,
    patience: Duration,
    file: impl FnOnce(&Path) -> std::io::Result<String>,
) -> Option<Arc<Settings>> {
    let until = Instant::now() + patience;
    let mut state = held(&known.state);
    let (stamp, settled) = loop {
        let read_at = SystemTime::now();
        let stamp = std::fs::metadata(path).ok().map(|m| Stamp::of(&m));
        if let Some(seen) = &state.seen
            && seen.settled
            && seen.stamp == stamp
        {
            return seen.settings.clone();
        }
        if !state.reading {
            let settled = stamp.as_ref().is_some_and(|s| s.settled_by(read_at));
            break (stamp, settled);
        }
        let left = until.saturating_duration_since(Instant::now());
        if state.stuck || left.is_zero() {
            state.stuck = true;
            return state.last();
        }
        let waited = known.done.wait_timeout(state, left);
        state = waited.unwrap_or_else(|p| p.into_inner()).0;
    };
    state.reading = true;
    drop(state);
    let reading = Reading(known);
    let text = match file(path) {
        Ok(text) => Some(text),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => return held(&known.state).last(),
    };
    let print = text.as_deref().map(print_of);
    if let Some(seen) = held(&known.state).seen.as_mut()
        && seen.text == print
    {
        (seen.stamp, seen.settled) = (stamp, settled);
        return seen.settings.clone();
    }
    let cfg = match &text {
        Some(text) => config::parse(path, text).ok(),
        None => Some(config::none()),
    };
    let settings = cfg.map(|cfg| Arc::new(Settings::of(cfg)));
    let mut state = held(&known.state);
    #[cfg(test)]
    {
        state.parsed += 1;
    }
    state.seen = Some(Seen {
        stamp,
        settled,
        text: print,
        settings: settings.clone(),
    });
    drop(state);
    drop(reading);
    settings
}

#[cfg(test)]
pub(crate) fn parsed(home: &Path) -> usize {
    held(&known(home).state).parsed
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn save(home: &Path, note: &str) {
        let cfg = json!({ "channels": {}, "note": note });
        std::fs::write(home.join("config.json"), cfg.to_string()).unwrap();
    }

    fn note(home: &Path) -> Value {
        read(home).unwrap().cfg["note"].clone()
    }

    #[test]
    fn settings_changed_moments_ago_are_parsed_once_and_every_change_is_seen() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        save(h, "a");
        for _ in 0..50 {
            assert_eq!(note(h), "a");
        }
        assert_eq!(parsed(h), 1);
        save(h, "b");
        assert_eq!(note(h), "b");
        save(h, "b");
        assert_eq!(note(h), "b");
        assert_eq!(parsed(h), 2);
    }

    #[test]
    fn many_threads_wait_for_one_parse() {
        let home = tempfile::tempdir().unwrap();
        save(home.path(), "a");
        std::thread::scope(|s| {
            for _ in 0..10 {
                s.spawn(|| assert_eq!(note(home.path()), "a"));
            }
        });
        assert_eq!(parsed(home.path()), 1);
    }

    fn age(home: &Path) {
        let file = std::fs::File::options()
            .write(true)
            .open(home.join("config.json"))
            .unwrap();
        file.set_modified(SystemTime::now() - Duration::from_secs(60))
            .unwrap();
    }

    #[test]
    fn a_read_that_fails_leaves_the_last_settings_and_is_tried_again() {
        let home = tempfile::tempdir().unwrap();
        let (h, known) = (home.path(), Known::default());
        let path = h.join("config.json");
        let file = |p: &Path| std::fs::read_to_string(p);
        let fails = |_: &Path| Err(std::io::Error::other("too many open files"));
        save(h, "a");
        age(h);
        assert!(read_with(&known, &path, PATIENCE, fails).is_none());
        let first = read_with(&known, &path, PATIENCE, file).unwrap();
        assert_eq!(first.cfg["note"], "a");
        save(h, "b");
        let kept = read_with(&known, &path, PATIENCE, fails).unwrap();
        assert!(Arc::ptr_eq(&first, &kept));
        let next = read_with(&known, &path, PATIENCE, file).unwrap();
        assert_eq!(next.cfg["note"], "b");
    }

    #[test]
    fn a_read_that_hangs_holds_nobody_for_long() {
        let home = tempfile::tempdir().unwrap();
        let (h, known) = (home.path(), Known::default());
        let path = h.join("config.json");
        let file = |p: &Path| std::fs::read_to_string(p);
        save(h, "a");
        read_with(&known, &path, PATIENCE, file).unwrap();
        save(h, "b");
        let (hangs, hung) = std::sync::mpsc::channel::<()>();
        let (go, goes) = std::sync::mpsc::channel::<()>();
        std::thread::scope(|s| {
            let (known, path) = (&known, &path);
            let slow = s.spawn(move || {
                read_with(known, path, PATIENCE, |p| {
                    hangs.send(()).unwrap();
                    goes.recv().unwrap();
                    std::fs::read_to_string(p)
                })
            });
            hung.recv().unwrap();
            let wait = Duration::from_millis(50);
            let others: Vec<_> = (0..30)
                .map(|_| s.spawn(move || read_with(known, path, wait, |_| unreachable!())))
                .collect();
            let kept: Vec<_> = others.into_iter().map(|o| o.join()).collect();
            let asked = Instant::now();
            let later: Vec<_> = (0..10)
                .map(|_| read_with(known, path, Duration::from_secs(1), |_| unreachable!()))
                .collect();
            let took = asked.elapsed();
            go.send(()).unwrap();
            assert_eq!(slow.join().unwrap().unwrap().cfg["note"], "b");
            for last in kept.into_iter().map(|o| o.unwrap()).chain(later) {
                assert_eq!(last.unwrap().cfg["note"], "a");
            }
            assert!(took < Duration::from_secs(1));
        });
        let next = read_with(&known, &path, PATIENCE, file).unwrap();
        assert_eq!(next.cfg["note"], "b");
    }

    #[test]
    fn a_change_while_the_file_is_read_is_seen_by_everybody_who_waited() {
        let home = tempfile::tempdir().unwrap();
        let (h, known) = (home.path(), Known::default());
        let path = h.join("config.json");
        save(h, "a");
        age(h);
        let (starts, started) = std::sync::mpsc::channel::<()>();
        let (go, goes) = std::sync::mpsc::channel::<()>();
        std::thread::scope(|s| {
            let (known, path) = (&known, &path);
            let slow = s.spawn(move || {
                read_with(known, path, PATIENCE, |p| {
                    let text = std::fs::read_to_string(p);
                    starts.send(()).unwrap();
                    goes.recv().unwrap();
                    text
                })
            });
            started.recv().unwrap();
            save(h, "changed");
            let file = |p: &Path| std::fs::read_to_string(p);
            let waits = s.spawn(move || read_with(known, path, PATIENCE, file));
            go.send(()).unwrap();
            assert_eq!(slow.join().unwrap().unwrap().cfg["note"], "a");
            assert_eq!(waits.join().unwrap().unwrap().cfg["note"], "changed");
        });
    }

    #[test]
    fn a_reader_that_panics_lets_the_next_one_read() {
        let home = tempfile::tempdir().unwrap();
        let (h, known) = (home.path(), Known::default());
        let path = h.join("config.json");
        save(h, "a");
        let broken = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            read_with(&known, &path, PATIENCE, |_| panic!("broken"))
        }));
        assert!(broken.is_err());
        let file = |p: &Path| std::fs::read_to_string(p);
        let next = read_with(&known, &path, PATIENCE, file).unwrap();
        assert_eq!(next.cfg["note"], "a");
    }

    #[test]
    fn settings_that_are_missing_are_empty_and_broken_ones_are_none_until_fixed() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        assert_eq!(read(h).unwrap().cfg["channels"], json!({}));
        std::fs::write(h.join("config.json"), "{\"channels\": {").unwrap();
        assert!(read(h).is_none());
        assert!(read(h).is_none());
        save(h, "a");
        assert_eq!(note(h), "a");
        std::fs::remove_file(h.join("config.json")).unwrap();
        assert_eq!(read(h).unwrap().cfg["channels"], json!({}));
    }
}
