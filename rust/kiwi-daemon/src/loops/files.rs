//! What the harness recipes read (src/loop/fs.ts, src/loop/sqlite.ts, and the process walk in
//! src/loop/kimi.ts): folder listings, whether a file holds a launch's nonce, the tail of a
//! log, a harness's SQLite database read-only, and the process table.

use crate::cmds::tools;
use crate::hooks::config;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// How far a session's start may lead the loop's clock (`CLOCK_MS`).
pub const CLOCK_MS: i64 = 2_000;

/// How much of a log `tailLines` reads.
pub const TAIL_BYTES: u64 = 64 * 1024;

/// The names in a folder; none when it can't be read.
pub fn names(dir: &Path) -> Vec<String> {
    std::fs::read_dir(dir)
        .map(|r| {
            r.flatten()
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default()
}

/// Whether a file holds the launch's nonce.
pub fn holds(file: &Path, nonce: &str) -> bool {
    std::fs::read(file)
        .map(|b| String::from_utf8_lossy(&b).contains(nonce))
        .unwrap_or(false)
}

/// The lines of a file's last `bytes`, oldest first; the first is dropped when the read starts
/// mid-file (it may be cut).
pub fn tail_lines(file: &Path, bytes: u64) -> Vec<String> {
    let read = || -> std::io::Result<Vec<String>> {
        let mut f = std::fs::File::open(file)?;
        let size = f.metadata()?.len();
        let from = size.saturating_sub(bytes);
        f.seek(SeekFrom::Start(from))?;
        let mut buf = Vec::new();
        f.read_to_end(&mut buf)?;
        let text = String::from_utf8_lossy(&buf);
        let lines: Vec<String> = text.split('\n').map(str::to_string).collect();
        Ok(if from > 0 {
            lines.into_iter().skip(1).collect()
        } else {
            lines
        })
    };
    read().unwrap_or_default()
}

/// A file's last change, in ms since the epoch.
pub fn mtime_ms(file: &Path) -> Option<i64> {
    let t = std::fs::metadata(file).ok()?.modified().ok()?;
    let d = t.duration_since(std::time::UNIX_EPOCH).ok()?;
    Some(d.as_millis() as i64)
}

/// `realDir`: the folder with its links resolved, or as given when it can't be.
pub fn real_dir(dir: &Path) -> String {
    std::fs::canonicalize(dir)
        .unwrap_or_else(|_| dir.to_path_buf())
        .to_string_lossy()
        .into_owned()
}

/// `withDb`: reads a harness's database read-only; `none` when it is missing, busy, or not the
/// shape we know.
pub fn with_db<T>(
    file: &Path,
    read: impl FnOnce(&rusqlite::Connection) -> rusqlite::Result<T>,
    none: T,
) -> T {
    if !file.exists() {
        return none;
    }
    let Ok(db) =
        rusqlite::Connection::open_with_flags(file, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
    else {
        return none;
    };
    read(&db).unwrap_or(none)
}

/// Where each system keeps the user's home, its own variable first.
const HOME_KEYS: [&str; 2] = if cfg!(windows) {
    ["USERPROFILE", "HOME"]
} else {
    ["HOME", "USERPROFILE"]
};

/// The home an environment names, if it names one.
pub(crate) fn home_named(get: impl Fn(&str) -> Option<String>) -> Option<String> {
    HOME_KEYS
        .iter()
        .find_map(|k| get(k).filter(|v| !v.is_empty()))
}

/// The user's home: the caller's, else the daemon's.
pub(crate) fn home_or_ours(get: impl Fn(&str) -> Option<String>) -> Option<String> {
    home_named(get).or_else(|| home_named(|k| std::env::var(k).ok()))
}

pub fn home_of(env: &BTreeMap<String, String>) -> PathBuf {
    home_or_ours(|k| env.get(k).cloned())
        .map(PathBuf::from)
        .unwrap_or_default()
}

/// A variable of the caller's environment, when set and not empty.
pub fn var<'a>(env: &'a BTreeMap<String, String>, k: &str) -> Option<&'a str> {
    env.get(k).map(String::as_str).filter(|v| !v.is_empty())
}

/// A harness's Kiwi hooks, when the loop should say something about them: not turned off
/// (`KIWI_NO_HOOKS`, or `harnessHooks.<harness>: off`) and not installed. The Rust daemon
/// doesn't install these yet, so the note says how.
pub fn extra_hooks_note(
    harness: &str,
    home: &Path,
    env: &BTreeMap<String, String>,
) -> Option<String> {
    if var(env, "KIWI_NO_HOOKS").is_some() {
        return None;
    }
    let cfg = config::load(home).ok()?;
    if cfg
        .get("harnessHooks")
        .and_then(|h| h.get(harness))
        .and_then(Value::as_str)
        == Some("off")
    {
        return None;
    }
    let env: Map<String, Value> = env.iter().map(|(k, v)| (k.clone(), json!(v))).collect();
    if tools::extra_installed(harness, &env) {
        return None;
    }
    Some(format!(
        "not installed (kiwi hooks install {harness}); the session runs without them"
    ))
}

/// One process of the table.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Proc {
    pub pid: u32,
    pub ppid: u32,
    pub args: String,
}

/// This machine's processes, from `ps`.
/// None on Windows: the `ps` found there is Git's, and it refuses `-o`.
pub fn processes() -> Vec<Proc> {
    if cfg!(windows) {
        return Vec::new();
    }
    let Ok(out) = Command::new("ps")
        .args(["-A", "-o", "pid=,ppid=,args="])
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
    else {
        return Vec::new();
    };
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|l| {
            let mut w = l.split_whitespace();
            let pid = w.next()?.parse().ok()?;
            let ppid = w.next()?.parse().ok()?;
            Some(Proc {
                pid,
                ppid,
                args: w.collect::<Vec<_>>().join(" "),
            })
        })
        .collect()
}

/// `descendantsOf`: every process under `pid`, in table order.
pub fn descendants_of(pid: u32, procs: &[Proc]) -> Vec<Proc> {
    let mut under = std::collections::HashSet::from([pid]);
    let mut grew = true;
    while grew {
        grew = false;
        for p in procs {
            if !under.contains(&p.pid) && under.contains(&p.ppid) {
                under.insert(p.pid);
                grew = true;
            }
        }
    }
    procs
        .iter()
        .filter(|p| p.pid != pid && under.contains(&p.pid))
        .cloned()
        .collect()
}

/// A JSON line, or none when it is cut or still being written.
pub fn json_line(line: &str) -> Option<Value> {
    serde_json::from_str(line).ok()
}

/// A whole v7 uuid (`xxxxxxxx-xxxx-7xxx-xxxx-xxxxxxxxxxxx`, any case): the ms its first 48 bits
/// hold.
pub fn uuid7_ms(id: &str) -> Option<i64> {
    let parts: Vec<&str> = id.split('-').collect();
    let lens = [8, 4, 4, 4, 12];
    if parts.len() != 5
        || parts
            .iter()
            .zip(lens)
            .any(|(p, n)| p.len() != n || !p.bytes().all(|b| b.is_ascii_hexdigit()))
        || !parts[2].starts_with('7')
    {
        return None;
    }
    i64::from_str_radix(&format!("{}{}", parts[0], parts[1]), 16).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tail_drops_the_cut_first_line() {
        let tmp = tempfile::tempdir().unwrap();
        let f = tmp.path().join("l");
        std::fs::write(&f, "aaaa\nbb\ncc").unwrap();
        assert_eq!(tail_lines(&f, 100), ["aaaa", "bb", "cc"]);
        assert_eq!(tail_lines(&f, 5), ["cc"]);
        assert!(tail_lines(&tmp.path().join("none"), 6).is_empty());
    }

    #[test]
    fn a_database_whose_other_tables_need_a_missing_module_is_still_read() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("other.db");
        let made = rusqlite::Connection::open(&file).unwrap();
        made.execute_batch(
            "CREATE TABLE message (id INTEGER PRIMARY KEY, data TEXT);
             INSERT INTO message VALUES (1, 'hello');
             PRAGMA writable_schema = ON;
             INSERT INTO sqlite_schema VALUES
               ('table', 'found', 'found', 0, 'CREATE VIRTUAL TABLE found USING fts5(data)'),
               ('trigger', 'added', 'message', 0, 'CREATE TRIGGER added AFTER INSERT ON message BEGIN INSERT INTO found (rowid, data) VALUES (new.id, new.data); END');",
        )
        .unwrap();
        drop(made);
        let read = |sql: &str| {
            let text = |db: &rusqlite::Connection| db.query_row(sql, [], |r| r.get(0));
            with_db(&file, text, String::new())
        };
        assert_eq!(read("SELECT data FROM message WHERE id = 1"), "hello");
        let db = rusqlite::Connection::open(&file).unwrap();
        let why = db.prepare("SELECT data FROM found").unwrap_err();
        assert!(why.to_string().contains("no such module: fts5"), "{why}");
    }

    #[test]
    fn descendants_follow_the_tree() {
        let p = |pid, ppid| Proc {
            pid,
            ppid,
            args: String::new(),
        };
        let t = [p(1, 0), p(2, 1), p(3, 2), p(4, 1), p(5, 9)];
        let d: Vec<u32> = descendants_of(2, &t).iter().map(|p| p.pid).collect();
        assert_eq!(d, [3]);
        assert_eq!(descendants_of(1, &t).len(), 3);
    }
}
