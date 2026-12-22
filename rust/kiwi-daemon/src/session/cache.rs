//! The log cache, fold base, read cursor and seen set, in kiwi.db: port of
//! src/config/cache.ts and cursors.ts. The first read of a room or seat with nothing in the
//! database takes what the TypeScript kiwi left in `cache/` and `cursors/`, once.

use crate::keys::safe;
use crate::store::{Result, Store};
use rusqlite::{OptionalExtension, params};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

fn seq_of(m: &Value) -> Option<i64> {
    m.get("seq").and_then(Value::as_i64)
}

const FORM: &str = "sealed";
const ASIDE: &str = "log-aside";

fn holds_private(log: &[Value], base: Option<&Value>) -> bool {
    log.iter().any(|m| {
        m.get("sealed").is_some()
            || matches!(
                m.pointer("/ev/op").and_then(Value::as_str),
                Some("room.seal" | "room.msg")
            )
    }) || base
        .and_then(|b| b.get("secret"))
        .and_then(Value::as_array)
        .is_some_and(|s| !s.is_empty())
}

fn base_n(b: &Value) -> i64 {
    b.get("n").and_then(Value::as_i64).unwrap_or(0)
}

fn parse_log(text: &str) -> Vec<Value> {
    let by_seq: BTreeMap<i64, Value> = text
        .lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter_map(|m| seq_of(&m).map(|s| (s, m)))
        .collect();
    by_seq.into_values().collect()
}

fn left_in_files(home: &Path, room: &str) -> BTreeMap<String, String> {
    let dir = home.join("cache");
    let name = format!("{room}.jsonl");
    std::fs::read_dir(&dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|f| {
            let end = f.file_name().to_str()?.strip_prefix(&name)?.to_string();
            let kept = matches!(end.as_str(), "" | ".base")
                || end.starts_with(".aside")
                || end.starts_with(".base.aside");
            let text = kept.then(|| std::fs::read_to_string(f.path()).ok())??;
            Some((end, text))
        })
        .collect()
}

fn relay_time(m: &Value) -> Option<f64> {
    m.get("rts").or_else(|| m.get("ts")).and_then(Value::as_f64)
}

fn same_message(saved: &Value, row: &Value) -> bool {
    let sealed = row.pointer("/ev/op").and_then(Value::as_str) == Some("room.msg");
    saved.get("pk") == row.get("pk")
        && if sealed {
            relay_time(saved) == relay_time(row)
        } else {
            saved.get("id") == row.get("id")
        }
}

struct Replay<'a> {
    head: i64,
    rows: BTreeMap<i64, &'a Value>,
}

impl Replay<'_> {
    fn has_all(&self, saved: &[Value]) -> bool {
        saved.iter().all(|m| {
            seq_of(m)
                .and_then(|s| self.rows.get(&s))
                .is_some_and(|row| same_message(m, row))
        })
    }

    fn has_base(&self, base: &Value) -> bool {
        base_n(base) <= self.head
            && base
                .get("asks")
                .and_then(Value::as_array)
                .is_none_or(|asks| self.has_all(asks))
    }

    fn has_base_text(&self, text: &str) -> bool {
        serde_json::from_str::<Value>(text).is_ok_and(|b| self.has_base(&b))
    }

    fn has_aside(&self, text: &str) -> bool {
        let Ok(kept) = serde_json::from_str::<Value>(text) else {
            return false;
        };
        let log = kept.get("log").and_then(Value::as_array);
        let base = kept.get("base").filter(|b| !b.is_null());
        let files = kept.get("files").and_then(Value::as_object);
        log.is_none_or(|l| self.has_all(l))
            && base.is_none_or(|b| self.has_base(b))
            && files.into_iter().flatten().all(|(end, text)| {
                let text = text.as_str().unwrap_or_default();
                if end.starts_with(".base") {
                    self.has_base_text(text)
                } else {
                    self.has_all(&parse_log(text))
                }
            })
    }
}

impl Store {
    fn imported(&self, what: &str) -> Result<bool> {
        let k = format!("imported:{what}");
        if self.meta(&k)?.is_some() {
            return Ok(true);
        }
        self.set_meta(&k, "1")?;
        Ok(false)
    }

    pub fn log_prepare(&self, home: &Path, room: &str) -> Result<()> {
        let form = format!("log-form:{room}");
        if self.meta(&form)?.as_deref() == Some(FORM) {
            return Ok(());
        }
        let log = self.log_read(home, room)?;
        let base = self.base_read(home, room)?;
        let files = left_in_files(home, room);
        let file_log = files.get("").map(|t| parse_log(t)).unwrap_or_default();
        let file_base = files
            .get(".base")
            .and_then(|t| serde_json::from_str::<Value>(t).ok());
        let stored_private = holds_private(&log, base.as_ref());
        let files_private = files.keys().any(|end| end.contains(".aside"))
            || holds_private(&file_log, file_base.as_ref());
        let aside = (stored_private || files_private).then(|| {
            let (log, base) = match stored_private {
                true => (log, base),
                false => (Vec::new(), None),
            };
            serde_json::json!({"log": log, "base": base, "files": files}).to_string()
        });
        self.with(|db| {
            let tx = db.transaction()?;
            if let Some(kept) = &aside {
                tx.execute(
                    "INSERT OR IGNORE INTO docs (ns, key, value, updated) VALUES (?1, ?2, ?3, ?4)",
                    params![ASIDE, room, kept, crate::store::now_ms()],
                )?;
            }
            if stored_private {
                tx.execute("DELETE FROM log WHERE room = ?1", params![room])?;
                tx.execute("DELETE FROM log_base WHERE room = ?1", params![room])?;
            }
            tx.execute(
                "INSERT INTO meta (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
                params![form, FORM],
            )?;
            tx.commit()
        })?;
        if aside.is_some() {
            let path = |end: &str| home.join("cache").join(format!("{room}.jsonl{end}"));
            for (end, text) in &files {
                if std::fs::read_to_string(path(end)).is_ok_and(|now| now == *text) {
                    let _ = std::fs::remove_file(path(end));
                }
            }
            if !path("").exists() {
                let _ = std::fs::remove_file(path(".seq"));
            }
        }
        Ok(())
    }

    pub fn log_forget(&self, home: &Path, room: &str) -> Result<bool> {
        self.log_prepare(home, room)?;
        self.with(|db| {
            let tx = db.transaction()?;
            tx.execute("DELETE FROM log WHERE room = ?1", params![room])?;
            tx.execute("DELETE FROM log_base WHERE room = ?1", params![room])?;
            tx.commit()
        })?;
        let files = left_in_files(home, room);
        let log = files.get("").map(|t| parse_log(t)).unwrap_or_default();
        let base = files
            .get(".base")
            .and_then(|t| serde_json::from_str::<Value>(t).ok());
        let files_kept = holds_private(&log, base.as_ref());
        if !files_kept {
            for end in ["", ".seq", ".base"] {
                let _ = std::fs::remove_file(home.join("cache").join(format!("{room}.jsonl{end}")));
            }
        }
        Ok(files_kept || self.log_aside(room)?)
    }

    pub fn log_aside(&self, room: &str) -> Result<bool> {
        Ok(self.doc(ASIDE, room)?.is_some())
    }

    pub fn log_restore(&self, room: &str, head: i64, messages: &[Value]) -> Result<bool> {
        let had_aside = self.log_aside(room)?;
        let replay = Replay {
            head,
            rows: messages
                .iter()
                .filter_map(|m| seq_of(m).map(|s| (s, m)))
                .collect(),
        };
        let restored = self.with(|db| {
            let tx = db.transaction()?;
            let kept: Option<String> = tx
                .query_row(
                    "SELECT value FROM docs WHERE ns = ?1 AND key = ?2",
                    params![ASIDE, room],
                    |r| r.get(0),
                )
                .optional()?;
            let base: Option<String> = tx
                .query_row(
                    "SELECT base FROM log_base WHERE room = ?1",
                    params![room],
                    |r| r.get(0),
                )
                .optional()?;
            let log = {
                let mut st = tx.prepare_cached("SELECT msg FROM log WHERE room = ?1")?;
                let rows = st.query_map(params![room], |r| r.get::<_, String>(0))?;
                rows.collect::<Result<Vec<_>>>()?
            };
            if !replay.has_all(&parse_log(&log.join("\n")))
                || base.is_some_and(|t| !replay.has_base_text(&t))
                || kept.is_some_and(|t| !replay.has_aside(&t))
            {
                return Ok(false);
            }
            tx.execute("DELETE FROM log WHERE room = ?1", params![room])?;
            tx.execute("DELETE FROM log_base WHERE room = ?1", params![room])?;
            {
                let mut st = tx.prepare_cached(
                    "INSERT OR REPLACE INTO log (room, seq, msg) VALUES (?1, ?2, ?3)",
                )?;
                for m in messages {
                    if let Some(seq) = seq_of(m) {
                        st.execute(params![room, seq, m.to_string()])?;
                    }
                }
            }
            tx.execute(
                "DELETE FROM docs WHERE ns = ?1 AND key = ?2",
                params![ASIDE, room],
            )?;
            tx.commit()?;
            Ok(true)
        })?;
        if had_aside && restored {
            let _ = self.with(|db| db.execute_batch("VACUUM; PRAGMA wal_checkpoint(TRUNCATE);"));
        }
        Ok(restored)
    }

    /// cache.ts readCache: the room's cached messages, oldest first.
    pub fn log_read(&self, home: &Path, room: &str) -> Result<Vec<Value>> {
        self.import_cache(home, room)?;
        self.with(|db| {
            let mut st = db.prepare_cached("SELECT msg FROM log WHERE room = ?1 ORDER BY seq")?;
            let rows = st.query_map(params![room], |r| r.get::<_, String>(0))?;
            Ok(rows
                .filter_map(|t| t.ok())
                .filter_map(|t| serde_json::from_str(&t).ok())
                .collect())
        })
    }

    pub fn log_last(&self, room: &str) -> Result<i64> {
        self.with(|db| {
            db.query_row(
                "SELECT COALESCE(MAX(seq), 0) FROM log WHERE room = ?1",
                params![room],
                |r| r.get(0),
            )
        })
    }

    /// cache.ts appendCache: only what's past the last cached seq.
    pub fn log_append(&self, room: &str, messages: &[Value]) -> Result<()> {
        if messages.is_empty() {
            return Ok(());
        }
        self.with(|db| {
            let tx = db.transaction()?;
            let last: i64 = tx.query_row(
                "SELECT COALESCE(MAX(seq), 0) FROM log WHERE room = ?1",
                params![room],
                |r| r.get(0),
            )?;
            {
                let mut st = tx.prepare_cached(
                    "INSERT OR REPLACE INTO log (room, seq, msg) VALUES (?1, ?2, ?3)",
                )?;
                for m in messages {
                    if let Some(seq) = seq_of(m).filter(|s| *s > last) {
                        st.execute(params![room, seq, m.to_string()])?;
                    }
                }
            }
            tx.commit()
        })
    }

    /// cache.ts replaceCache.
    pub fn log_replace(&self, room: &str, messages: &[Value]) -> Result<()> {
        self.with(|db| {
            let tx = db.transaction()?;
            tx.execute("DELETE FROM log WHERE room = ?1", params![room])?;
            {
                let mut st = tx.prepare_cached(
                    "INSERT OR REPLACE INTO log (room, seq, msg) VALUES (?1, ?2, ?3)",
                )?;
                for m in messages {
                    if let Some(seq) = seq_of(m) {
                        st.execute(params![room, seq, m.to_string()])?;
                    }
                }
            }
            tx.commit()
        })
    }

    /// cache.ts trimCache: keep the base if it's newer, drop what it covers. Returns how many.
    pub fn log_trim(&self, room: &str, base: &Value) -> Result<usize> {
        let n = base_n(base);
        self.with(|db| {
            let tx = db.transaction()?;
            let had: Option<i64> = tx
                .query_row(
                    "SELECT n FROM log_base WHERE room = ?1",
                    params![room],
                    |r| r.get(0),
                )
                .optional()?;
            if had.unwrap_or(0) < n {
                tx.execute(
                    "INSERT OR REPLACE INTO log_base (room, n, base) VALUES (?1, ?2, ?3)",
                    params![room, n, base.to_string()],
                )?;
            }
            let dropped = tx.execute(
                "DELETE FROM log WHERE room = ?1 AND seq <= ?2",
                params![room, n],
            )?;
            tx.commit()?;
            Ok(dropped)
        })
    }

    pub fn base_read(&self, home: &Path, room: &str) -> Result<Option<Value>> {
        self.import_cache(home, room)?;
        self.with(|db| {
            let t: Option<String> = db
                .query_row(
                    "SELECT base FROM log_base WHERE room = ?1",
                    params![room],
                    |r| r.get(0),
                )
                .optional()?;
            Ok(t.and_then(|t| serde_json::from_str(&t).ok()))
        })
    }

    /// cache.ts keepBase: only a newer base replaces the kept one.
    pub fn base_keep(&self, room: &str, base: &Value) -> Result<()> {
        let n = base_n(base);
        self.with(|db| {
            db.execute(
                "INSERT INTO log_base (room, n, base) VALUES (?1, ?2, ?3)
                 ON CONFLICT(room) DO UPDATE SET n = excluded.n, base = excluded.base WHERE excluded.n > log_base.n",
                params![room, n, base.to_string()],
            )?;
            Ok(())
        })
    }

    pub fn base_drop(&self, room: &str) -> Result<()> {
        self.with(|db| {
            db.execute("DELETE FROM log_base WHERE room = ?1", params![room])
                .map(|_| ())
        })
    }

    /// What the TypeScript kiwi cached for this room, once.
    fn import_cache(&self, home: &Path, room: &str) -> Result<()> {
        if self.imported(&format!("cache:{room}"))? {
            return Ok(());
        }
        let path = home.join("cache").join(format!("{room}.jsonl"));
        if let Ok(text) = std::fs::read_to_string(&path) {
            self.log_replace(room, &parse_log(&text))?;
        }
        if let Some(base) =
            std::fs::read_to_string(home.join("cache").join(format!("{room}.jsonl.base")))
                .ok()
                .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        {
            self.base_keep(room, &base)?;
        }
        Ok(())
    }

    fn import_cursor(&self, home: &Path, channel: &str, agent: &str) -> Result<()> {
        if self.imported(&format!("cursor:{channel}\u{0}{agent}"))? {
            return Ok(());
        }
        let path = home.join("cursors").join(safe(channel)).join(safe(agent));
        if let Ok(t) = std::fs::read_to_string(&path) {
            let seq = t
                .trim()
                .parse::<f64>()
                .ok()
                .filter(|f| f.is_finite())
                .map(|f| f as i64)
                .unwrap_or(0);
            self.with(|db| {
                db.execute(
                    "INSERT OR IGNORE INTO cursors (channel, agent, seq) VALUES (?1, ?2, ?3)",
                    params![channel, agent, seq],
                )
                .map(|_| ())
            })?;
        }
        let mut seen = path.into_os_string();
        seen.push(".seen");
        if let Ok(t) = std::fs::read_to_string(&seen) {
            let seqs: Vec<i64> = t
                .split_whitespace()
                .filter_map(|s| s.parse().ok())
                .collect();
            self.with(|db| {
                for s in seqs {
                    db.execute(
                        "INSERT OR IGNORE INTO seen (channel, agent, seq) VALUES (?1, ?2, ?3)",
                        params![channel, agent, s],
                    )?;
                }
                Ok(())
            })?;
        }
        Ok(())
    }

    /// cursors.ts readCursor: None when this seat never read.
    pub fn cursor_read(&self, home: &Path, channel: &str, agent: &str) -> Result<Option<i64>> {
        self.import_cursor(home, channel, agent)?;
        self.with(|db| {
            db.query_row(
                "SELECT seq FROM cursors WHERE channel = ?1 AND agent = ?2",
                params![channel, agent],
                |r| r.get(0),
            )
            .optional()
        })
    }

    pub fn cursor_write(&self, home: &Path, channel: &str, agent: &str, seq: i64) -> Result<()> {
        self.import_cursor(home, channel, agent)?;
        self.with(|db| {
            db.execute(
                "INSERT OR REPLACE INTO cursors (channel, agent, seq) VALUES (?1, ?2, ?3)",
                params![channel, agent, seq],
            )
            .map(|_| ())
        })
    }

    pub fn seen_read(&self, home: &Path, channel: &str, agent: &str) -> Result<BTreeSet<i64>> {
        self.import_cursor(home, channel, agent)?;
        self.with(|db| {
            let mut st =
                db.prepare_cached("SELECT seq FROM seen WHERE channel = ?1 AND agent = ?2")?;
            let rows = st.query_map(params![channel, agent], |r| r.get::<_, i64>(0))?;
            Ok(rows.filter_map(|r| r.ok()).collect())
        })
    }

    /// cursors.ts markSeen: remember seqs read past the cursor; those at or under it go.
    pub fn seen_mark(&self, home: &Path, channel: &str, agent: &str, seqs: &[i64]) -> Result<()> {
        if seqs.is_empty() {
            return Ok(());
        }
        let cursor = self.cursor_read(home, channel, agent)?.unwrap_or(0);
        self.with(|db| {
            let tx = db.transaction()?;
            tx.execute(
                "DELETE FROM seen WHERE channel = ?1 AND agent = ?2 AND seq <= ?3",
                params![channel, agent, cursor],
            )?;
            for s in seqs.iter().filter(|s| **s > cursor) {
                tx.execute(
                    "INSERT OR IGNORE INTO seen (channel, agent, seq) VALUES (?1, ?2, ?3)",
                    params![channel, agent, s],
                )?;
            }
            tx.commit()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn imports_once_appends_past_the_end_and_trims() {
        let home = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(home.path().join("cache")).unwrap();
        std::fs::write(
            home.path().join("cache/R.jsonl"),
            "{\"seq\":2,\"body\":\"b\"}\n{\"seq\":1,\"body\":\"a\"}\n{\"seq\":2,\"body\":\"b2\"}\n{torn",
        )
        .unwrap();
        let s = Store::memory().unwrap();
        let log = s.log_read(home.path(), "R").unwrap();
        assert_eq!(
            log,
            vec![json!({"seq":1,"body":"a"}), json!({"seq":2,"body":"b2"})]
        );
        s.log_append("R", &[json!({"seq":2,"body":"x"}), json!({"seq":3})])
            .unwrap();
        assert_eq!(s.log_read(home.path(), "R").unwrap().len(), 3);
        assert_eq!(s.log_read(home.path(), "R").unwrap()[1]["body"], "b2");
        // Deleting the file doesn't matter now: imported once.
        std::fs::remove_file(home.path().join("cache/R.jsonl")).unwrap();
        assert_eq!(s.log_last("R").unwrap(), 3);
        assert_eq!(s.log_trim("R", &json!({"n": 2})).unwrap(), 2);
        assert_eq!(s.base_read(home.path(), "R").unwrap().unwrap()["n"], 2);
        s.base_keep("R", &json!({"n": 1})).unwrap();
        assert_eq!(s.base_read(home.path(), "R").unwrap().unwrap()["n"], 2);
        s.base_keep("R", &json!({"n": 5})).unwrap();
        assert_eq!(s.base_read(home.path(), "R").unwrap().unwrap()["n"], 5);
    }

    #[test]
    fn cursors_and_seen() {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join("cursors").join(safe("Main"));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("wren"), "7\n").unwrap();
        std::fs::write(dir.join("wren.seen"), "5\n9\n12\n").unwrap();
        let s = Store::memory().unwrap();
        assert_eq!(s.cursor_read(home.path(), "Main", "wren").unwrap(), Some(7));
        assert_eq!(s.cursor_read(home.path(), "Main", "kit").unwrap(), None);
        s.cursor_write(home.path(), "Main", "wren", 10).unwrap();
        s.seen_mark(home.path(), "Main", "wren", &[8, 13]).unwrap();
        assert_eq!(
            s.seen_read(home.path(), "Main", "wren")
                .unwrap()
                .into_iter()
                .collect::<Vec<_>>(),
            vec![12, 13]
        );
    }
}
