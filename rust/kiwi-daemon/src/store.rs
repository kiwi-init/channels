//! One SQLite file (`~/.kiwi/kiwi.db`) in place of the JSON files the TypeScript
//! kiwi scatters over `~/.kiwi`. The first start imports them once and leaves the
//! originals where they are.

use kiwi_proto::Identity;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

const SCHEMA: &str = r#"
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS docs (
  ns TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated INTEGER NOT NULL,
  PRIMARY KEY (ns, key)
);
CREATE TABLE IF NOT EXISTS agents (
  channel TEXT NOT NULL, agent TEXT NOT NULL,
  dir TEXT NOT NULL, harness TEXT NOT NULL,
  model TEXT, effort TEXT, session TEXT,
  worktree TEXT, relay TEXT, room TEXT, brief TEXT, at INTEGER NOT NULL,
  PRIMARY KEY (channel, agent)
);
CREATE TABLE IF NOT EXISTS locks (
  name TEXT PRIMARY KEY, holder TEXT NOT NULL, until INTEGER NOT NULL, at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS log (
  room TEXT NOT NULL, seq INTEGER NOT NULL, msg TEXT NOT NULL,
  PRIMARY KEY (room, seq)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS log_base (room TEXT PRIMARY KEY, n INTEGER NOT NULL, base TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS cursors (
  channel TEXT NOT NULL, agent TEXT NOT NULL, seq INTEGER NOT NULL,
  PRIMARY KEY (channel, agent)
);
CREATE TABLE IF NOT EXISTS seen (
  channel TEXT NOT NULL, agent TEXT NOT NULL, seq INTEGER NOT NULL,
  PRIMARY KEY (channel, agent, seq)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS said (
  n INTEGER PRIMARY KEY AUTOINCREMENT,
  room TEXT NOT NULL, by_pk TEXT NOT NULL, id TEXT NOT NULL,
  channel TEXT NOT NULL, agent TEXT NOT NULL,
  payload TEXT NOT NULL, at INTEGER NOT NULL,
  state TEXT NOT NULL, why TEXT, given INTEGER, reply TEXT,
  out INTEGER, copy TEXT NOT NULL, seq INTEGER, copy_why TEXT,
  tried_head INTEGER, tried_at INTEGER,
  UNIQUE (room, by_pk, id)
);
CREATE TABLE IF NOT EXISTS said_images (
  n INTEGER NOT NULL, blob TEXT NOT NULL, data BLOB NOT NULL,
  PRIMARY KEY (n, blob)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS said_replies (
  id TEXT PRIMARY KEY, room TEXT NOT NULL, channel TEXT NOT NULL, agent TEXT NOT NULL,
  body TEXT NOT NULL, at INTEGER NOT NULL,
  out INTEGER, copy TEXT NOT NULL, seq INTEGER, copy_why TEXT,
  tried_head INTEGER, tried_at INTEGER
);
CREATE TABLE IF NOT EXISTS said_posts (
  channel TEXT NOT NULL, agent TEXT NOT NULL, seq INTEGER NOT NULL,
  id TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (channel, agent, seq)
) WITHOUT ROWID;
"#;

/// Files a TypeScript kiwi keeps under its home, relative to it. Each is copied
/// whole into `docs` under namespace "file"; `agents/runners.json` also fills `agents`.
/// Keys (`identities/`) stay files: they move only when kiwi-proto owns key storage.
pub const IMPORTED_FILES: &[&str] = &[
    "config.json",
    "machine.json",
    "hooks.json",
    "settings.json",
    "running.json",
    "machine-asks.json",
    "agents/runners.json",
    "agents/spawned.json",
    "agents/kits.json",
];
/// Folders whose `*.json` files are imported the same way.
pub const IMPORTED_DIRS: &[&str] = &["cursors", "hook-state", "checks", "records"];

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AgentRow {
    pub channel: String,
    pub agent: String,
    pub dir: String,
    pub harness: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brief: Option<String>,
    pub at: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct LockRow {
    pub name: String,
    pub holder: String,
    pub until: i64,
}

#[derive(Debug, Default, Serialize)]
pub struct ImportReport {
    pub files: Vec<String>,
    pub runners: usize,
    pub skipped: Vec<String>,
}

#[derive(Clone)]
pub struct Store {
    db: Arc<Mutex<Connection>>,
    pub(crate) waits: Arc<Mutex<crate::waits::Waits>>,
    pub(crate) cleaning: Arc<std::sync::atomic::AtomicBool>,
    pub path: PathBuf,
    pub(crate) reads: Arc<crate::session::shown::Reads>,
    forgotten: Arc<Mutex<HashMap<String, PathBuf>>>,
    leavers: Arc<Mutex<HashSet<(String, String)>>>,
    thrown_away: Arc<Mutex<HashMap<String, u64>>>,
    writer: Writer,
}

#[derive(Clone)]
enum Writer {
    Anyone,
    Agent {
        room: String,
        name: String,
        pk: String,
        history: u64,
        keys: Option<PathBuf>,
    },
}

pub type Result<T> = std::result::Result<T, rusqlite::Error>;

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn add_columns(db: &Connection) -> Result<()> {
    let has = |table: &str, name: &str| -> Result<bool> {
        db.query_row(
            "SELECT EXISTS (SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2)",
            [table, name],
            |r| r.get(0),
        )
    };
    for (table, name, kind) in [
        ("log", "form", "INTEGER NOT NULL DEFAULT 0"),
        ("log_base", "form", "INTEGER NOT NULL DEFAULT 0"),
        ("agents", "told", "TEXT"),
        ("agents", "told_part", "TEXT"),
    ] {
        if has(table, name)? {
            continue;
        }
        let added = db.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {name} {kind};"));
        if !has(table, name)? {
            added?;
        }
    }
    Ok(())
}

fn write_doc(db: &Connection, ns: &str, key: &str, value: &Value) -> Result<()> {
    db.execute(
        "INSERT INTO docs (ns, key, value, updated) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(ns, key) DO UPDATE SET value = excluded.value, updated = excluded.updated",
        params![ns, key, value.to_string(), now_ms()],
    )
    .map(|_| ())
}

impl Store {
    pub fn open(path: &Path) -> Result<Store> {
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let db = Connection::open(path)?;
        // Small: the daemon's whole state is kilobytes, and RSS matters more than speed.
        db.execute_batch("PRAGMA cache_size = -256; PRAGMA secure_delete = ON;")?;
        db.execute_batch(SCHEMA)?;
        add_columns(&db)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
        }
        Ok(Store {
            db: Arc::new(Mutex::new(db)),
            waits: Arc::default(),
            cleaning: Arc::default(),
            path: path.to_owned(),
            reads: Arc::default(),
            forgotten: Arc::default(),
            leavers: Arc::default(),
            thrown_away: Arc::default(),
            writer: Writer::Anyone,
        })
    }

    pub fn memory() -> Result<Store> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(SCHEMA)?;
        add_columns(&db)?;
        Ok(Store {
            db: Arc::new(Mutex::new(db)),
            waits: Arc::default(),
            cleaning: Arc::default(),
            path: PathBuf::from(":memory:"),
            reads: Arc::default(),
            forgotten: Arc::default(),
            leavers: Arc::default(),
            thrown_away: Arc::default(),
            writer: Writer::Anyone,
        })
    }

    pub(crate) fn with<T>(&self, f: impl FnOnce(&mut Connection) -> Result<T>) -> Result<T> {
        let mut db = self.db.lock().unwrap_or_else(|p| p.into_inner());
        f(&mut db)
    }

    pub(crate) fn forgets(&self, home: &Path, room: &str) {
        let mut forgotten = self.forgotten.lock().unwrap_or_else(|p| p.into_inner());
        forgotten.insert(room.to_owned(), home.to_owned());
    }

    /// The member with the key `pk` is about to leave `room` on this computer.
    pub(crate) fn leaves(&self, room: &str, pk: &str) {
        let mut leavers = self.leavers.lock().unwrap_or_else(|p| p.into_inner());
        leavers.insert((room.to_owned(), pk.to_owned()));
    }

    pub(crate) fn history(&self, room: &str) -> u64 {
        let gone = self.thrown_away.lock().unwrap_or_else(|p| p.into_inner());
        gone.get(room).copied().unwrap_or(0)
    }

    pub(crate) fn throws_away(&self, room: &str) {
        let mut gone = self.thrown_away.lock().unwrap_or_else(|p| p.into_inner());
        *gone.entry(room.to_owned()).or_default() += 1;
    }

    pub(crate) fn written_by(
        &self,
        room: &str,
        id: &Identity,
        history: u64,
        keys: Option<&Path>,
    ) -> Store {
        Store {
            writer: Writer::Agent {
                room: room.to_owned(),
                name: id.name.clone(),
                pk: id.pk.clone(),
                history,
                keys: keys.map(Path::to_owned),
            },
            ..self.clone()
        }
    }

    pub(crate) fn has_left(&self, room: &str) -> bool {
        let old =
            matches!(&self.writer, Writer::Agent { history, .. } if *history != self.history(room));
        old || self.writer_left(room)
    }

    /// Whether the agent that writes left its channel and isn't back: where it reads is then
    /// not kept. A key that is only away for a moment is no leave: unsaved, the agent would
    /// get the same messages twice.
    pub(crate) fn reader_left(&self) -> bool {
        let Writer::Agent { room, pk, .. } = &self.writer else {
            return false;
        };
        let leavers = self.leavers.lock().unwrap_or_else(|p| p.into_inner());
        let left = leavers.contains(&(room.clone(), pk.clone()));
        drop(leavers);
        left && self.writer_left(room)
    }

    fn writer_left(&self, room: &str) -> bool {
        if let Writer::Agent { name, pk, keys, .. } = &self.writer {
            let key_gone = keys.as_ref().is_some_and(|home| {
                crate::keys::saved_pk(home, room, name).as_ref() != Some(pk)
                    || crate::settings::read(home)
                        .is_some_and(|now| crate::session::people::has_left(&now.cfg, room, pk))
            });
            if key_gone {
                return true;
            }
        }
        let forgotten = self.forgotten.lock().unwrap_or_else(|p| p.into_inner());
        forgotten.get(room).is_some_and(|home| match &self.writer {
            Writer::Anyone => !crate::session::people::still_here(home, room),
            Writer::Agent { name, pk, .. } => {
                let key = crate::session::key_files::identity_path(home, room, name);
                crate::keys::pk_in(&key).as_ref() != Some(pk)
            }
        })
    }

    pub fn meta(&self, k: &str) -> Result<Option<String>> {
        self.with(|db| {
            db.query_row("SELECT v FROM meta WHERE k = ?1", [k], |r| r.get(0))
                .optional()
        })
    }

    pub fn set_meta(&self, k: &str, v: &str) -> Result<()> {
        self.with(|db| db.execute("INSERT INTO meta (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = excluded.v", [k, v]).map(|_| ()))
    }

    pub fn doc(&self, ns: &str, key: &str) -> Result<Option<Value>> {
        let text: Option<String> = self.with(|db| {
            db.query_row(
                "SELECT value FROM docs WHERE ns = ?1 AND key = ?2",
                [ns, key],
                |r| r.get(0),
            )
            .optional()
        })?;
        Ok(text.and_then(|t| serde_json::from_str(&t).ok()))
    }

    pub fn put_doc(&self, ns: &str, key: &str, value: &Value) -> Result<()> {
        self.with(|db| write_doc(db, ns, key, value))
    }

    pub(crate) fn put_receipt(&self, ns: &str, key: &str, value: &Value) -> Result<()> {
        self.with(|db| {
            db.execute_batch("PRAGMA synchronous = FULL")?;
            let written = write_doc(db, ns, key, value);
            db.execute_batch("PRAGMA synchronous = NORMAL")?;
            written
        })
    }

    pub(crate) fn put_doc_of(&self, room: &str, ns: &str, key: &str, value: &Value) -> Result<()> {
        self.with(|db| match self.has_left(room) {
            true => Ok(()),
            false => write_doc(db, ns, key, value),
        })
    }

    pub fn drop_doc(&self, ns: &str, key: &str) -> Result<()> {
        self.with(|db| {
            db.execute("DELETE FROM docs WHERE ns = ?1 AND key = ?2", [ns, key])
                .map(|_| ())
        })
    }

    pub fn doc_keys(&self, ns: &str) -> Result<Vec<String>> {
        self.with(|db| {
            let mut st = db.prepare("SELECT key FROM docs WHERE ns = ?1 ORDER BY key")?;

            st.query_map([ns], |r| r.get(0))?.collect()
        })
    }

    // Agents ---------------------------------------------------------------

    pub fn put_agent(&self, a: &AgentRow) -> Result<()> {
        self.with(|db| {
            db.execute(
                "INSERT INTO agents (channel, agent, dir, harness, model, effort, session, worktree, relay, room, brief, at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
                 ON CONFLICT(channel, agent) DO UPDATE SET dir = excluded.dir, harness = excluded.harness,
                   model = excluded.model, effort = excluded.effort, session = excluded.session,
                   worktree = excluded.worktree, relay = excluded.relay, room = excluded.room,
                   brief = excluded.brief, at = excluded.at",
                params![a.channel, a.agent, a.dir, a.harness, a.model, a.effort, a.session, a.worktree, a.relay, a.room, a.brief, a.at],
            )
            .map(|_| ())
        })
    }

    pub fn agents(&self) -> Result<Vec<AgentRow>> {
        self.with(|db| {
            let mut st = db.prepare("SELECT channel, agent, dir, harness, model, effort, session, worktree, relay, room, brief, at FROM agents ORDER BY channel, agent")?;

            st
                .query_map([], |r| {
                    Ok(AgentRow {
                        channel: r.get(0)?,
                        agent: r.get(1)?,
                        dir: r.get(2)?,
                        harness: r.get(3)?,
                        model: r.get(4)?,
                        effort: r.get(5)?,
                        session: r.get(6)?,
                        worktree: r.get(7)?,
                        relay: r.get(8)?,
                        room: r.get(9)?,
                        brief: r.get(10)?,
                        at: r.get(11)?,
                    })
                })?
                .collect()
        })
    }

    /// The session of an agent that has its instructions: empty when the one it is in lacks
    /// them, `None` when nobody kept track.
    pub fn told(&self, channel: &str, agent: &str) -> Result<Option<String>> {
        self.with(|db| {
            let told = "SELECT told FROM agents WHERE channel = ?1 AND agent = ?2";
            let told = db.query_row(told, [channel, agent], |r| r.get(0));
            Ok(told.optional()?.flatten())
        })
    }

    /// What the instructions of that session say the agent is here for.
    pub fn told_part(&self, channel: &str, agent: &str) -> Result<Option<String>> {
        self.with(|db| {
            let part = "SELECT told_part FROM agents WHERE channel = ?1 AND agent = ?2";
            let part = db.query_row(part, [channel, agent], |r| r.get(0));
            Ok(part.optional()?.flatten())
        })
    }

    pub fn set_told(
        &self,
        channel: &str,
        agent: &str,
        session: &str,
        part: Option<&str>,
    ) -> Result<()> {
        self.with(|db| {
            let set =
                "UPDATE agents SET told = ?3, told_part = ?4 WHERE channel = ?1 AND agent = ?2";
            db.execute(set, params![channel, agent, session, part])
                .map(|_| ())
        })
    }

    pub fn drop_agent(&self, channel: &str, agent: &str) -> Result<bool> {
        self.with(|db| {
            db.execute(
                "DELETE FROM agents WHERE channel = ?1 AND agent = ?2",
                [channel, agent],
            )
            .map(|n| n > 0)
        })
    }

    // Locks ----------------------------------------------------------------

    /// Take or renew a lease. Returns the holder that has it now.
    pub fn take_lock(&self, name: &str, holder: &str, ttl_ms: i64, now: i64) -> Result<LockRow> {
        self.with(|db| {
            let tx = db.transaction()?;
            let cur: Option<(String, i64)> =
                tx.query_row("SELECT holder, until FROM locks WHERE name = ?1", [name], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
            let row = match cur {
                Some((h, until)) if h != holder && until > now => LockRow { name: name.into(), holder: h, until },
                _ => {
                    tx.execute(
                        "INSERT INTO locks (name, holder, until, at) VALUES (?1, ?2, ?3, ?4)
                         ON CONFLICT(name) DO UPDATE SET holder = excluded.holder, until = excluded.until, at = excluded.at",
                        params![name, holder, now + ttl_ms, now],
                    )?;
                    LockRow { name: name.into(), holder: holder.into(), until: now + ttl_ms }
                }
            };
            tx.commit()?;
            Ok(row)
        })
    }

    pub fn release_lock(&self, name: &str, holder: &str) -> Result<bool> {
        self.with(|db| {
            db.execute(
                "DELETE FROM locks WHERE name = ?1 AND holder = ?2",
                [name, holder],
            )
            .map(|n| n > 0)
        })
    }

    pub fn locks(&self, now: i64) -> Result<Vec<LockRow>> {
        self.with(|db| {
            db.execute("DELETE FROM locks WHERE until <= ?1", [now])?;
            let mut st = db.prepare("SELECT name, holder, until FROM locks ORDER BY name")?;

            st.query_map([], |r| {
                Ok(LockRow {
                    name: r.get(0)?,
                    holder: r.get(1)?,
                    until: r.get(2)?,
                })
            })?
            .collect()
        })
    }

    /// Earliest lease expiry, for the clock.
    pub fn next_lock_expiry(&self) -> Result<Option<i64>> {
        self.with(|db| db.query_row("SELECT MIN(until) FROM locks", [], |r| r.get(0)))
    }

    // Import ---------------------------------------------------------------

    /// Copy a TypeScript kiwi's JSON files into the store, once. The originals stay.
    /// Returns None when an earlier start already imported.
    pub fn import_once(&self, home: &Path) -> Result<Option<ImportReport>> {
        if self.meta("imported_at")?.is_some() {
            return Ok(None);
        }
        let mut report = ImportReport::default();
        let mut found: Vec<(String, Value)> = Vec::new();
        for rel in IMPORTED_FILES {
            read_json(home, rel, &mut found, &mut report);
        }
        for dir in IMPORTED_DIRS {
            let Ok(rd) = std::fs::read_dir(home.join(dir)) else {
                continue;
            };
            let mut names: Vec<String> = rd
                .flatten()
                .filter(|e| e.file_type().map(|t| t.is_file()).unwrap_or(false))
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|n| n.ends_with(".json"))
                .collect();
            names.sort();
            for n in names {
                read_json(home, &format!("{dir}/{n}"), &mut found, &mut report);
            }
        }
        let runners: Vec<AgentRow> = found
            .iter()
            .find(|(rel, _)| rel == "agents/runners.json")
            .and_then(|(_, v)| v.as_array())
            .map(|a| a.iter().filter_map(runner_row).collect())
            .unwrap_or_default();
        report.runners = runners.len();
        let now = now_ms();
        self.with(|db| {
            let tx = db.transaction()?;
            for (rel, v) in &found {
                tx.execute(
                    "INSERT INTO docs (ns, key, value, updated) VALUES ('file', ?1, ?2, ?3)
                     ON CONFLICT(ns, key) DO UPDATE SET value = excluded.value, updated = excluded.updated",
                    params![rel, v.to_string(), now],
                )?;
            }
            for a in &runners {
                tx.execute(
                    "INSERT OR IGNORE INTO agents (channel, agent, dir, harness, model, effort, session, worktree, at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, ?8)",
                    params![a.channel, a.agent, a.dir, a.harness, a.model, a.effort, a.session, a.at],
                )?;
            }
            tx.execute("INSERT INTO meta (k, v) VALUES ('imported_at', ?1)", [now.to_string()])?;
            tx.commit()
        })?;
        report.files = found.into_iter().map(|(rel, _)| rel).collect();
        Ok(Some(report))
    }
}

fn read_json(home: &Path, rel: &str, found: &mut Vec<(String, Value)>, report: &mut ImportReport) {
    let p = home.join(rel);
    let Ok(text) = std::fs::read_to_string(&p) else {
        return;
    };
    match serde_json::from_str::<Value>(&text) {
        Ok(v) => found.push((rel.to_string(), v)),
        Err(_) => report.skipped.push(rel.to_string()),
    }
}

/// One `runners.json` entry (src/headless/registry.ts RunnerEntry) as an agent row.
fn runner_row(v: &Value) -> Option<AgentRow> {
    let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_owned);
    Some(AgentRow {
        channel: s("alias")?,
        agent: s("as")?,
        dir: s("dir")?,
        harness: s("harness")?,
        model: s("model"),
        effort: s("effort"),
        session: s("session"),
        worktree: None,
        relay: None,
        room: None,
        brief: None,
        at: v.get("at").and_then(Value::as_i64).unwrap_or(0),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn imports_once_and_keeps_originals() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        std::fs::write(
            h.join("config.json"),
            r#"{"channels":{"main":{"roomId":"ab"}}}"#,
        )
        .unwrap();
        std::fs::create_dir_all(h.join("agents")).unwrap();
        std::fs::write(
            h.join("agents/runners.json"),
            r#"[{"alias":"main","as":"quick-wren","dir":"/tmp/w","harness":"claude","session":"s1","at":5},{"broken":true}]"#,
        )
        .unwrap();
        std::fs::create_dir_all(h.join("cursors")).unwrap();
        std::fs::write(h.join("cursors/main.json"), r#"{"seq":4}"#).unwrap();
        std::fs::write(h.join("hooks.json"), "{not json").unwrap();

        let s = Store::open(&h.join("kiwi.db")).unwrap();
        let r = s.import_once(h).unwrap().expect("first import");
        assert_eq!(
            r.files,
            vec!["config.json", "agents/runners.json", "cursors/main.json"]
        );
        assert_eq!(r.skipped, vec!["hooks.json"]);
        assert_eq!(r.runners, 1);
        assert_eq!(
            s.doc("file", "config.json").unwrap().unwrap()["channels"]["main"]["roomId"],
            json!("ab")
        );
        let a = s.agents().unwrap();
        assert_eq!(a.len(), 1);
        assert_eq!(a[0].agent, "quick-wren");
        assert_eq!(a[0].session.as_deref(), Some("s1"));
        assert!(h.join("config.json").exists(), "originals stay");
        assert!(s.import_once(h).unwrap().is_none(), "only once");
    }

    #[test]
    fn leases() {
        let s = Store::memory().unwrap();
        assert_eq!(
            s.take_lock("src/a.rs", "wren", 1000, 0).unwrap().holder,
            "wren"
        );
        assert_eq!(
            s.take_lock("src/a.rs", "otter", 1000, 500).unwrap().holder,
            "wren"
        );
        assert_eq!(
            s.take_lock("src/a.rs", "otter", 1000, 1500).unwrap().holder,
            "otter"
        );
        assert!(!s.release_lock("src/a.rs", "wren").unwrap());
        assert_eq!(s.locks(1600).unwrap().len(), 1);
        assert_eq!(s.locks(2600).unwrap().len(), 0);
    }
}
