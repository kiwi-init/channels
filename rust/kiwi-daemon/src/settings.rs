use crate::hooks::config::{self, Config};
use crate::keys::{Opened, SHARED_FOR, Stamp};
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
    opened: Mutex<Opened>,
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
            opened: Mutex::default(),
        }
    }

    pub fn room(&self, room: &str) -> Option<&Arc<Map<String, Value>>> {
        self.rooms.get(room)
    }

    pub fn record(&self, alias: &str, agent: &str) -> Option<&Value> {
        self.records.get(&(alias.to_owned(), agent.to_owned()))
    }

    pub(crate) fn opened(&self) -> MutexGuard<'_, Opened> {
        held(&self.opened)
    }
}

struct Limits {
    patience: Duration,
    given_up: Duration,
    round: Duration,
    idle: Duration,
}

const LIMITS: Limits = Limits {
    patience: Duration::from_secs(2),
    given_up: Duration::from_secs(30),
    round: SHARED_FOR,
    idle: Duration::from_secs(60),
};

const READERS: usize = 2;

trait Files: Send + Sync {
    fn stamp(&self, path: &Path) -> Option<Stamp> {
        std::fs::metadata(path).ok().map(|m| Stamp::of(&m))
    }
    fn text(&self, path: &Path) -> std::io::Result<String> {
        std::fs::read_to_string(path)
    }
}

struct Disk;
impl Files for Disk {}

struct Known {
    path: PathBuf,
    files: Box<dyn Files>,
    limits: Limits,
    state: Mutex<State>,
    asks: Condvar,
    answers: Condvar,
}

#[derive(Default)]
struct State {
    asked: u64,
    answered: u64,
    now: Option<Arc<Settings>>,
    seen: Option<Seen>,
    reader: Option<Reader>,
    turn: u64,
    readers: usize,
    #[cfg(test)]
    parsed: usize,
}

struct Reader {
    turn: u64,
    looking: Option<(Instant, u64)>,
}

#[derive(Clone)]
struct Seen {
    stamp: Option<Stamp>,
    settled: bool,
    text: Option<u64>,
    settings: Option<Arc<Settings>>,
}

enum Look {
    Same,
    Read(Seen),
    Failed,
}

struct AtWork<'a> {
    known: &'a Known,
    turn: u64,
}

impl Drop for AtWork<'_> {
    fn drop(&mut self) {
        let mut state = held(&self.known.state);
        state.readers -= 1;
        if let Some(reader) = state.reader.take_if(|r| r.turn == self.turn)
            && let Some((_, asked)) = reader.looking
        {
            state.answer(asked, None);
        }
        drop(state);
        self.known.answers.notify_all();
    }
}

impl State {
    fn answer(&mut self, asked: u64, now: Option<Arc<Settings>>) {
        self.answered = asked;
        if now.is_none() {
            self.forget_opened();
        }
        self.now = now;
    }

    fn last(&self) -> Option<Arc<Settings>> {
        self.seen.as_ref()?.settings.clone()
    }

    fn forget_opened(&self) {
        if let Some(last) = self.last() {
            *last.opened() = Opened::default();
        }
    }

    fn sweep(&self, now: Instant) -> Option<Duration> {
        self.last()?.opened().sweep(now)
    }

    fn at_work(&mut self, turn: u64) -> Option<&mut Reader> {
        self.reader.as_mut().filter(|r| r.turn == turn)
    }
}

fn held<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

fn waited<'a, T>(on: &Condvar, held: MutexGuard<'a, T>, most: Duration) -> MutexGuard<'a, T> {
    let woken = on.wait_timeout(held, most);
    woken.unwrap_or_else(|p| p.into_inner()).0
}

type Homes = HashMap<PathBuf, Arc<Known>>;

fn homes() -> MutexGuard<'static, Homes> {
    static HOMES: OnceLock<Mutex<Homes>> = OnceLock::new();
    held(HOMES.get_or_init(Default::default))
}

fn known(home: &Path) -> Arc<Known> {
    let mut homes = homes();
    if let Some(known) = homes.get(home) {
        return known.clone();
    }
    let known = Known::new(home, Box::new(Disk), LIMITS);
    homes.insert(home.to_owned(), known.clone());
    known
}

fn print_of(text: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    text.hash(&mut hasher);
    hasher.finish()
}

pub fn read(home: &Path) -> Option<Arc<Settings>> {
    known(home).read()
}

pub fn shown(home: &Path) -> Option<Arc<Settings>> {
    known(home).shown()
}

impl Known {
    fn new(home: &Path, files: Box<dyn Files>, limits: Limits) -> Arc<Known> {
        Arc::new(Known {
            path: config::config_path(home),
            files,
            limits,
            state: Mutex::default(),
            asks: Condvar::new(),
            answers: Condvar::new(),
        })
    }

    fn shown(self: &Arc<Known>) -> Option<Arc<Settings>> {
        self.read().or_else(|| held(&self.state).last())
    }

    fn read(self: &Arc<Known>) -> Option<Arc<Settings>> {
        let until = Instant::now() + self.limits.patience;
        let mut state = held(&self.state);
        state.asked += 1;
        let mine = state.asked;
        while state.answered < mine {
            let now = Instant::now();
            let looking = state.reader.as_ref().and_then(|r| r.looking);
            let hangs = |most| looking.is_some_and(|(since, _)| now - since >= most);
            let vacant = state.reader.is_none() || hangs(self.limits.given_up);
            if vacant && state.readers < READERS {
                self.start(&mut state)?;
            } else if state.reader.is_none() || hangs(self.limits.patience) || now >= until {
                state.forget_opened();
                return None;
            }
            self.asks.notify_all();
            state = waited(&self.answers, state, until.saturating_duration_since(now));
        }
        state.now.clone()
    }

    fn start(self: &Arc<Known>, state: &mut State) -> Option<()> {
        state.turn += 1;
        let (known, turn) = (self.clone(), state.turn);
        std::thread::Builder::new()
            .name("settings".into())
            .spawn(move || known.work(turn))
            .ok()?;
        state.readers += 1;
        state.reader = Some(Reader {
            turn,
            looking: None,
        });
        Some(())
    }

    fn next_ask(&self, turn: u64, idle_since: Instant) -> Option<(u64, Option<Seen>)> {
        let mut state = held(&self.state);
        loop {
            let now = Instant::now();
            let expires = state.sweep(now);
            let (asked, waits) = (state.asked, state.answered < state.asked);
            let reader = state.at_work(turn)?;
            if waits {
                reader.looking = Some((now, asked));
                return Some((asked, state.seen.clone()));
            }
            if expires.is_none() && now - idle_since >= self.limits.idle {
                return None;
            }
            state = waited(&self.asks, state, expires.unwrap_or(self.limits.round));
        }
    }

    fn work(&self, turn: u64) {
        let _at_work = AtWork { known: self, turn };
        let mut idle_since = Instant::now();
        while let Some((asked, seen)) = self.next_ask(turn, idle_since) {
            let look = self.look(seen.as_ref());
            let mut state = held(&self.state);
            let Some(reader) = state.at_work(turn) else {
                return;
            };
            reader.looking = None;
            let now = match look {
                Look::Same => state.last(),
                Look::Read(new) => {
                    #[cfg(test)]
                    if seen.is_none_or(|s| s.text != new.text) {
                        state.parsed += 1;
                    }
                    let (old, now) = (state.last(), new.settings.clone());
                    state.seen = Some(new);
                    if let Some(old) = old
                        && !now.as_ref().is_some_and(|now| Arc::ptr_eq(&old, now))
                    {
                        old.opened().close();
                    }
                    now
                }
                Look::Failed => None,
            };
            state.answer(asked, now);
            drop(state);
            self.answers.notify_all();
            idle_since = Instant::now();
        }
    }

    fn look(&self, seen: Option<&Seen>) -> Look {
        let read_at = SystemTime::now();
        let stamp = self.files.stamp(&self.path);
        if seen.is_some_and(|s| s.settled && s.stamp == stamp) {
            return Look::Same;
        }
        let settled = stamp.as_ref().is_some_and(|s| s.settled_by(read_at));
        let text = match self.files.text(&self.path) {
            Ok(text) => Some(text),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => return Look::Failed,
        };
        let print = text.as_deref().map(print_of);
        let settings = match seen.filter(|s| s.text == print) {
            Some(same) => same.settings.clone(),
            None => {
                let cfg = match &text {
                    Some(text) => config::parse(&self.path, text).ok(),
                    None => Some(config::none()),
                };
                cfg.map(|cfg| Arc::new(Settings::of(cfg)))
            }
        };
        Look::Read(Seen {
            stamp,
            settled,
            text: print,
            settings,
        })
    }
}

#[cfg(test)]
pub(crate) fn parsed(home: &Path) -> usize {
    held(&known(home).state).parsed
}

#[cfg(test)]
type Acts = Box<dyn Fn(usize, &Path) -> std::io::Result<String> + Send + Sync>;

#[cfg(test)]
struct Acted {
    stamps: std::sync::atomic::AtomicUsize,
    texts: std::sync::atomic::AtomicUsize,
    at_stamp: Box<dyn Fn(usize) + Send + Sync>,
    at_text: Acts,
    undated: bool,
}

#[cfg(test)]
impl Acted {
    fn texts(at_text: Acts) -> Box<Acted> {
        Box::new(Acted {
            stamps: Default::default(),
            texts: Default::default(),
            at_stamp: Box::new(|_| {}),
            at_text,
            undated: false,
        })
    }
}

#[cfg(test)]
impl Files for Acted {
    fn stamp(&self, path: &Path) -> Option<Stamp> {
        (self.at_stamp)(
            self.stamps
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst),
        );
        Disk.stamp(path).filter(|_| !self.undated)
    }
    fn text(&self, path: &Path) -> std::io::Result<String> {
        let n = self.texts.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        (self.at_text)(n, path)
    }
}

#[cfg(test)]
fn undated(home: &Path, at_text: Acts) {
    let mut files = Acted::texts(at_text);
    files.undated = true;
    homes().insert(home.to_owned(), Known::new(home, files, LIMITS));
}

#[cfg(test)]
pub(crate) fn texts_in_turn(home: &Path, texts: Vec<String>) {
    let next = move |n: usize, _: &Path| Ok(texts[n.min(texts.len() - 1)].clone());
    undated(home, Box::new(next));
}

#[cfg(test)]
pub(crate) fn fails_after(home: &Path, left: Arc<std::sync::atomic::AtomicUsize>) {
    use std::sync::atomic::Ordering::SeqCst;
    let reads = move |_: usize, path: &Path| {
        let before = left.load(SeqCst);
        left.store(before.saturating_sub(1), SeqCst);
        match before {
            1 => Err(std::io::Error::other("too many open files")),
            _ => std::fs::read_to_string(path),
        }
    };
    undated(home, Box::new(reads));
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

    #[derive(Clone, Default)]
    struct Gate(Arc<(Mutex<(usize, bool)>, Condvar)>);

    impl Gate {
        fn pass(&self) {
            let mut at = held(&self.0.0);
            at.0 += 1;
            self.0.1.notify_all();
            drop(self.0.1.wait_while(at, |at| !at.1).unwrap());
        }
        fn reached(&self, by: usize) {
            let wait = Duration::from_secs(10);
            let at = held(&self.0.0);
            let (at, late) = self
                .0
                .1
                .wait_timeout_while(at, wait, |at| at.0 < by)
                .unwrap();
            assert!(!late.timed_out(), "only {} of {by} came", at.0);
        }
        fn open(&self) {
            held(&self.0.0).1 = true;
            self.0.1.notify_all();
        }
    }

    const SHORT: Limits = Limits {
        patience: Duration::from_millis(200),
        given_up: Duration::from_millis(1500),
        round: Duration::from_millis(50),
        idle: Duration::from_secs(60),
    };

    fn hanging_from(first: usize, gate: &Gate) -> Acts {
        let gate = gate.clone();
        Box::new(move |n, path| {
            let text = std::fs::read_to_string(path);
            if n >= first {
                gate.pass();
            }
            text
        })
    }

    fn with_channel(home: &Path) {
        let cfg = json!({ "channels": { "main": { "roomId": "ROOM" } }, "note": "old" });
        std::fs::write(home.join("config.json"), cfg.to_string()).unwrap();
    }

    fn soon(what: &str, ok: impl Fn() -> bool) {
        let until = Instant::now() + Duration::from_secs(10);
        while !ok() {
            assert!(Instant::now() < until, "{what}");
            std::thread::sleep(Duration::from_millis(10));
        }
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

    #[test]
    fn after_a_read_that_fails_nobody_may_act_and_the_last_settings_only_show() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let fails = |n: usize, path: &Path| match n {
            0 | 2 => Err(std::io::Error::other("too many open files")),
            _ => std::fs::read_to_string(path),
        };
        let known = Known::new(h, Acted::texts(Box::new(fails)), LIMITS);
        save(h, "a");
        assert!(known.read().is_none());
        let first = known.read().unwrap();
        assert_eq!(first.cfg["note"], "a");
        save(h, "b");
        assert!(known.read().is_none());
        assert!(Arc::ptr_eq(&first, &held(&known.state).last().unwrap()));
        assert_eq!(known.read().unwrap().cfg["note"], "b");
    }

    #[test]
    fn while_a_read_hangs_nobody_acts_and_a_new_reader_sees_that_the_channel_is_gone() {
        let home = tempfile::tempdir().unwrap();
        let (h, gate) = (home.path(), Gate::default());
        let hangs = hanging_from(1, &gate);
        let once = move |n: usize, path: &Path| match n {
            0 | 1 => hangs(n, path),
            _ => std::fs::read_to_string(path),
        };
        let known = Known::new(h, Acted::texts(Box::new(once)), SHORT);
        with_channel(h);
        assert!(known.read().unwrap().room("ROOM").is_some());
        std::thread::scope(|s| {
            let asks: Vec<_> = (0..30).map(|_| s.spawn(|| known.read())).collect();
            gate.reached(1);
            save(h, "new");
            for ask in asks {
                assert!(ask.join().unwrap().is_none());
            }
        });
        let asked = Instant::now();
        for _ in 0..20 {
            assert!(known.read().is_none());
        }
        assert!(asked.elapsed() < SHORT.patience);
        assert_eq!(known.shown().unwrap().cfg["note"], "old");
        soon("no new reader started", || known.read().is_some());
        let new = known.read().unwrap();
        assert!(new.room("ROOM").is_none());
        gate.open();
        soon("the old reader never ended", || {
            held(&known.state).readers == 1
        });
        assert_eq!(held(&known.state).last().unwrap().cfg["note"], "new");
        assert_eq!(known.read().unwrap().cfg["note"], "new");
    }

    #[test]
    fn looking_at_the_date_of_the_file_may_hang_too() {
        let home = tempfile::tempdir().unwrap();
        let (h, gate) = (home.path(), Gate::default());
        let mut files = Acted::texts(Box::new(|_, path| std::fs::read_to_string(path)));
        let hangs = gate.clone();
        files.at_stamp = Box::new(move |n| {
            if n == 1 {
                hangs.pass();
            }
        });
        let known = Known::new(h, files, SHORT);
        with_channel(h);
        assert!(known.read().is_some());
        save(h, "new");
        let asked = Instant::now();
        assert!(known.read().is_none());
        assert!(asked.elapsed() < SHORT.given_up);
        assert_eq!(known.shown().unwrap().cfg["note"], "old");
        soon("no new reader started", || known.read().is_some());
        assert!(known.read().unwrap().room("ROOM").is_none());
        gate.open();
    }

    #[test]
    fn at_most_two_readers_hang() {
        let home = tempfile::tempdir().unwrap();
        let (h, gate) = (home.path(), Gate::default());
        let known = Known::new(h, Acted::texts(hanging_from(0, &gate)), SHORT);
        save(h, "a");
        let until = Instant::now() + SHORT.given_up * 4;
        while Instant::now() < until {
            assert!(known.read().is_none());
            assert!(held(&known.state).readers <= READERS);
            std::thread::sleep(Duration::from_millis(10));
        }
        gate.reached(2);
        assert_eq!(held(&gate.0.0).0, 2);
        gate.open();
        soon("nobody read again", || known.read().is_some());
    }

    #[test]
    fn a_change_while_the_file_is_read_is_seen_by_everybody_who_asks_after_it() {
        let home = tempfile::tempdir().unwrap();
        let (h, gate) = (home.path(), Gate::default());
        let hangs = hanging_from(0, &gate);
        let known = Known::new(h, Acted::texts(hangs), LIMITS);
        save(h, "a");
        std::thread::scope(|s| {
            let slow = s.spawn(|| known.read());
            gate.reached(1);
            save(h, "changed");
            let later = s.spawn(|| known.read());
            soon("the second never asked", || held(&known.state).asked == 2);
            gate.open();
            assert_eq!(later.join().unwrap().unwrap().cfg["note"], "changed");
            assert!(slow.join().unwrap().is_some());
        });
    }

    #[test]
    fn a_reader_that_panics_lets_the_next_one_read() {
        let home = tempfile::tempdir().unwrap();
        let breaks = |n: usize, path: &Path| match n {
            0 => panic!("broken"),
            _ => std::fs::read_to_string(path),
        };
        let known = Known::new(home.path(), Acted::texts(Box::new(breaks)), LIMITS);
        save(home.path(), "a");
        assert!(known.read().is_none());
        assert_eq!(known.read().unwrap().cfg["note"], "a");
    }

    #[test]
    fn a_reader_nobody_asks_ends_and_the_next_ask_starts_one() {
        let home = tempfile::tempdir().unwrap();
        let limits = Limits {
            idle: Duration::from_millis(100),
            ..SHORT
        };
        let known = Known::new(home.path(), Box::new(Disk), limits);
        save(home.path(), "a");
        assert!(known.read().is_some());
        soon("the reader never ended", || held(&known.state).readers == 0);
        assert_eq!(known.read().unwrap().cfg["note"], "a");
        assert_eq!(held(&known.state).parsed, 1);
    }

    #[test]
    fn what_was_opened_goes_after_its_time_also_when_nobody_asks() {
        let home = tempfile::tempdir().unwrap();
        let known = Known::new(home.path(), Box::new(Disk), SHORT);
        save(home.path(), "a");
        let settings = known.read().unwrap();
        let opened = Arc::new(json!("secret"));
        let left = Duration::from_millis(300);
        let since = Instant::now() - (SHARED_FOR - left);
        settings.opened().keep_for_test("one", &opened, since);
        assert_eq!(Arc::strong_count(&opened), 2);
        let asked = held(&known.state).asked;
        soon("it stayed", || Arc::strong_count(&opened) == 1);
        assert!(since.elapsed() >= SHARED_FOR);
        assert_eq!(held(&known.state).asked, asked);
    }

    #[test]
    fn what_was_opened_goes_at_once_when_the_settings_change_or_cannot_be_read() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let known = Known::new(h, Box::new(Disk), LIMITS);
        let opened = Arc::new(json!("secret"));
        let keep = || {
            let settings = known.read().unwrap();
            let mut shared = settings.opened();
            shared.keep_for_test("one", &opened, Instant::now());
            drop(shared);
            settings
        };
        with_channel(h);
        let old = keep();
        assert_eq!(Arc::strong_count(&opened), 2);
        save(h, "left");
        assert!(known.read().is_some());
        assert_eq!(Arc::strong_count(&opened), 1);
        old.opened().keep_for_test("one", &opened, Instant::now());
        assert_eq!(Arc::strong_count(&opened), 1);
        let _left = keep();
        std::fs::write(h.join("config.json"), "{ half").unwrap();
        assert!(known.read().is_none());
        assert_eq!(Arc::strong_count(&opened), 1);

        save(h, "fails next");
        let fails = |n: usize, path: &Path| match n {
            1 => Err(std::io::Error::other("too many open files")),
            _ => std::fs::read_to_string(path),
        };
        let known = Known::new(h, Acted::texts(Box::new(fails)), LIMITS);
        let settings = known.read().unwrap();
        let since = Instant::now();
        settings.opened().keep_for_test("one", &opened, since);
        assert!(known.read().is_none());
        assert_eq!(Arc::strong_count(&opened), 1);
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
