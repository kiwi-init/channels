//! The log cache, fold base, read cursor and seen set, in kiwi.db: port of
//! src/config/cache.ts and cursors.ts. The first read of a room or seat with nothing in the
//! database takes what the TypeScript kiwi left in `cache/` and `cursors/`, once.

use super::unopened::WAITS_BEHIND;
use crate::keys::safe;
use crate::store::{Result, Store};
use kiwi_core::wire::Message;
use kiwi_proto::halves;
use rusqlite::{Connection, Error, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

fn seq_of(m: &Value) -> Option<i64> {
    m.get("seq").and_then(Value::as_i64)
}

const ASIDE: &str = "log-aside";
const UNOPENED: &str = "log-unopened";
const SKIPPED: &str = "log-skipped";
const GOING: &str = "log-aside-going";
const GOING_FILES: &str = "files";

fn is_private(m: &Value) -> bool {
    m.get("sealed").is_some()
        || matches!(
            m.pointer("/ev/op").and_then(Value::as_str),
            Some("room.seal" | "room.msg")
        )
}

fn holds_private(log: &[Value], base: Option<&Value>) -> bool {
    log.iter().any(is_private)
        || base
            .and_then(|b| b.get("secret"))
            .and_then(Value::as_array)
            .is_some_and(|s| !s.is_empty())
}

fn files_hold_private<'a>(text: impl Fn(&str) -> Option<&'a str>) -> bool {
    let log = text("").map(parse_log).unwrap_or_default();
    let base = text(".base").and_then(halves::parse);
    holds_private(&log, base.as_ref())
}

fn base_n(b: &Value) -> i64 {
    b.get("n").and_then(Value::as_i64).unwrap_or(0)
}

fn parse_log(text: &str) -> Vec<Value> {
    let by_seq: BTreeMap<i64, Value> = text
        .lines()
        .filter_map(halves::parse)
        .filter_map(|m| seq_of(&m).map(|s| (s, m)))
        .collect();
    by_seq.into_values().collect()
}

fn is_aside(end: &str) -> bool {
    let Some(n) = end
        .strip_prefix(".base")
        .unwrap_or(end)
        .strip_prefix(".aside")
    else {
        return false;
    };
    n.is_empty()
        || n.strip_prefix('.')
            .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

fn is_history(end: &str) -> bool {
    matches!(end, "" | ".base")
}

fn sha(bytes: &[u8]) -> String {
    use sha2::Digest;
    kiwi_proto::b64url(&sha2::Sha256::digest(bytes))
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
            let kept = is_history(&end) || is_aside(&end);
            let text = kept.then(|| std::fs::read_to_string(f.path()).ok())??;
            Some((end, text))
        })
        .collect()
}

fn remove_unchanged(home: &Path, room: &str, files: &BTreeMap<String, String>) {
    let path = |end: &str| home.join("cache").join(format!("{room}.jsonl{end}"));
    for (end, text) in files {
        if std::fs::read_to_string(path(end)).is_ok_and(|now| now == *text) {
            let _ = std::fs::remove_file(path(end));
        }
    }
    if !path("").exists() {
        let _ = std::fs::remove_file(path(".seq"));
        let _ = std::fs::remove_file(path(".skipped"));
    }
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

fn same_words(held: &Message, row: &Message) -> bool {
    const ADDED_HERE: [&str; 7] = ["rts", "rocc", "opened", "proven", "newer", "sigOk", "lean"];
    if held == row {
        return true;
    }
    let (Ok(held), Ok(row)) = (serde_json::to_value(held), serde_json::to_value(row)) else {
        return false;
    };
    held.as_object()
        .into_iter()
        .flatten()
        .filter(|(name, _)| !ADDED_HERE.contains(&name.as_str()))
        .all(|(name, is)| row.get(name).is_none_or(|other| other == is))
}

pub(super) fn contradicts(held: &[Message], rows: &BTreeMap<i64, Message>, whole_to: i64) -> bool {
    held.iter().any(|m| match rows.get(&m.seq) {
        Some(row) => !same_words(m, row),
        None => m.seq <= whole_to,
    })
}

struct Replay<'a> {
    head: i64,
    rows: BTreeMap<i64, &'a Value>,
}

impl<'a> Replay<'a> {
    fn new(head: i64, rows: &'a [Value]) -> Replay<'a> {
        let rows = rows
            .iter()
            .filter_map(|m| seq_of(m).map(|s| (s, m)))
            .collect();
        Replay { head, rows }
    }

    fn has_all(&self, saved: &[Value]) -> bool {
        saved.iter().all(|m| {
            seq_of(m)
                .and_then(|s| self.rows.get(&s))
                .is_some_and(|row| same_message(m, row))
        })
    }

    fn agrees_with(&self, saved: &[Value]) -> bool {
        saved.iter().all(|m| {
            seq_of(m)
                .and_then(|s| self.rows.get(&s))
                .is_none_or(|row| same_message(m, row))
        })
    }

    fn has_base(&self, base: &Value) -> bool {
        base_n(base) <= self.head
            && base
                .get("asks")
                .and_then(Value::as_array)
                .is_none_or(|asks| self.has_all(asks))
    }

    fn has_copy(&self, kept: &Value) -> bool {
        let log = kept.get("log").and_then(Value::as_array);
        let base = kept.get("base").filter(|b| !b.is_null());
        let files = kept.get("files").and_then(Value::as_object);
        log.is_some_and(|l| self.has_all(l))
            && base.is_none_or(|b| self.has_base(b))
            && files.into_iter().flatten().all(|(end, text)| {
                let text = text.as_str().unwrap_or_default();
                if end.starts_with(".base") {
                    serde_json::from_str::<Value>(text).is_ok_and(|b| self.has_base(&b))
                } else {
                    self.has_all(&parse_log(text))
                }
            })
    }

    fn has_all_of(&self, saved: &Saved) -> bool {
        self.has_all(&saved.log)
            && saved.base.as_ref().is_none_or(|b| self.has_base(b))
            && saved.copies.iter().all(|c| self.has_copy(c))
    }
}

pub struct Loaded {
    pub log: Vec<Value>,
    pub base: Option<Value>,
    pub aside: bool,
    pub unopened: BTreeMap<i64, i64>,
    pub skipped: BTreeSet<i64>,
    pub history: u64,
}

#[derive(Clone, Copy)]
pub enum Change<'a> {
    Replay { head: i64, rows: &'a [Value] },
    Merge { rows: &'a [Value] },
    Trim { base: &'a Value },
    KeepBase { base: &'a Value },
    DropGapped { first: i64 },
    DropWrong { wrong: &'a dyn Fn(&Value) -> bool },
}

pub(super) struct Piece<'a> {
    pub rows: &'a [Value],
    pub over: bool,
    pub waiting: &'a BTreeMap<i64, i64>,
    pub settled: &'a BTreeSet<i64>,
    pub skipped: &'a BTreeSet<i64>,
}

pub(super) struct OnDisk {
    pub covered: i64,
    pub rows: BTreeMap<i64, Message>,
    pub noted: BTreeMap<i64, i64>,
}

const OTHERS: i64 = 0;
const OURS: i64 = 1;

fn last_saved(db: &Connection, room: &str) -> Result<i64> {
    db.query_row(
        "SELECT COALESCE(MAX(seq), 0) FROM log WHERE room = ?1",
        params![room],
        |r| r.get(0),
    )
}

fn saved_base(db: &Connection, room: &str) -> Result<i64> {
    db.query_row(
        "SELECT COALESCE(MAX(n), 0) FROM log_base WHERE room = ?1",
        params![room],
        |r| r.get(0),
    )
}

fn saved_seqs(db: &Connection, room: &str) -> Result<BTreeSet<i64>> {
    let mut st = db.prepare_cached("SELECT seq FROM log WHERE room = ?1")?;
    st.query_map(params![room], |r| r.get(0))?.collect()
}

fn saved_texts(db: &Connection, room: &str) -> Result<Vec<(i64, String)>> {
    let mut st = db.prepare_cached("SELECT seq, msg FROM log WHERE room = ?1")?;
    st.query_map(params![room], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect()
}

fn saved_row(text: &str) -> Option<Value> {
    halves::parse(text)
}

fn reads_back(seq: i64, text: &str) -> Option<Message> {
    saved_row(text)
        .and_then(|m| serde_json::from_value::<Message>(m).ok())
        .filter(|m| m.seq == seq)
}

fn write_rows<'a>(
    db: &Connection,
    room: &str,
    rows: impl IntoIterator<Item = &'a Value>,
    form: i64,
) -> Result<()> {
    let mut st = db.prepare_cached(
        "INSERT OR REPLACE INTO log (room, seq, msg, form) VALUES (?1, ?2, ?3, ?4)",
    )?;
    for m in rows {
        if let Some(seq) = seq_of(m) {
            st.execute(params![room, seq, m.to_string(), form])?;
        }
    }
    Ok(())
}

fn delete_saved(db: &Connection, room: &str) -> Result<()> {
    db.execute("DELETE FROM log WHERE room = ?1", params![room])?;
    db.execute("DELETE FROM log_base WHERE room = ?1", params![room])?;
    write_unopened(db, room, &BTreeMap::new())?;
    write_skipped(db, room, 0, &BTreeSet::new());
    Ok(())
}

fn read_skipped(db: &Connection, room: &str, n: i64) -> BTreeSet<i64> {
    let kept = db.query_row(
        "SELECT value FROM docs WHERE ns = ?1 AND key = ?2",
        params![SKIPPED, room],
        |r| r.get::<_, String>(0),
    );
    let kept = kept.ok();
    match kept.and_then(|t| serde_json::from_str::<(i64, BTreeSet<i64>)>(&t).ok()) {
        Some((of, mut seqs)) if (1..=n).contains(&of) => seqs.split_off(&(n + 1)),
        _ => BTreeSet::new(),
    }
}

fn write_skipped(db: &Connection, room: &str, n: i64, seqs: &BTreeSet<i64>) {
    let _ = match n == 0 || seqs.is_empty() {
        true => db.execute(
            "DELETE FROM docs WHERE ns = ?1 AND key = ?2",
            params![SKIPPED, room],
        ),
        false => db.execute(
            "INSERT OR REPLACE INTO docs (ns, key, value, updated) VALUES (?1, ?2, ?3, ?4)",
            params![
                SKIPPED,
                room,
                json!([n, seqs]).to_string(),
                crate::store::now_ms()
            ],
        ),
    };
}

fn note_waiting(
    db: &Connection,
    room: &str,
    new: &BTreeMap<i64, i64>,
    settled: &BTreeSet<i64>,
) -> Result<BTreeSet<i64>> {
    let mut waiting = read_unopened(db, room)?;
    let n = saved_base(db, room)?;
    let covered: BTreeSet<i64> = new.range(..=n).map(|(seq, _)| *seq).collect();
    waiting.extend(new);
    waiting.retain(|seq, _| !settled.contains(seq) && !covered.contains(seq));
    write_unopened(db, room, &waiting)?;
    Ok(covered)
}

fn append_rows(db: &Connection, room: &str, messages: &[Value]) -> Result<()> {
    let last = last_saved(db, room)?;
    let n = saved_base(db, room)?;
    let overlaps = messages
        .iter()
        .any(|m| seq_of(m).is_some_and(|seq| seq > n && seq <= last));
    let here = match overlaps {
        true => saved_seqs(db, room)?,
        false => BTreeSet::new(),
    };
    let fresh = messages
        .iter()
        .filter(|m| seq_of(m).is_some_and(|seq| seq > n && !here.contains(&seq)));
    write_rows(db, room, fresh, OURS)
}

fn read_unopened(db: &Connection, room: &str) -> Result<BTreeMap<i64, i64>> {
    let kept: Option<String> = db
        .query_row(
            "SELECT value FROM docs WHERE ns = ?1 AND key = ?2",
            params![UNOPENED, room],
            |r| r.get(0),
        )
        .optional()?;
    let kept: Vec<(i64, i64)> = match kept {
        Some(t) => serde_json::from_str(&t).map_err(|e| {
            Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))
        })?,
        None => vec![],
    };
    Ok(kept.into_iter().collect())
}

fn write_unopened(db: &Connection, room: &str, waiting: &BTreeMap<i64, i64>) -> Result<()> {
    if waiting.is_empty() {
        db.execute(
            "DELETE FROM docs WHERE ns = ?1 AND key = ?2",
            params![UNOPENED, room],
        )?;
        return Ok(());
    }
    let pairs: Vec<(&i64, &i64)> = waiting.iter().collect();
    db.execute(
        "INSERT OR REPLACE INTO docs (ns, key, value, updated) VALUES (?1, ?2, ?3, ?4)",
        params![
            UNOPENED,
            room,
            json!(pairs).to_string(),
            crate::store::now_ms()
        ],
    )?;
    Ok(())
}

struct Saved {
    log: Vec<Value>,
    base: Option<Value>,
    base_ours: bool,
    ours: bool,
    copies: Vec<Value>,
}

impl Saved {
    fn reaches_past(&self, head: i64) -> bool {
        self.log.iter().filter_map(seq_of).any(|seq| seq > head)
            || self.base.as_ref().is_some_and(|b| base_n(b) > head)
    }

    fn has_all_before(
        &self,
        first: i64,
        waiting: &BTreeMap<i64, i64>,
        skipped: &BTreeSet<i64>,
    ) -> bool {
        let n = self.base.as_ref().map_or(0, base_n);
        let known: BTreeSet<i64> = self
            .log
            .iter()
            .filter_map(seq_of)
            .chain(waiting.keys().copied())
            .chain(skipped.iter().copied())
            .collect();
        (n + 1..first).all(|seq| known.contains(&seq))
    }

    fn merge_rows(&mut self, db: &Connection, room: &str, rows: &[Value]) -> Result<()> {
        let private = !self.copies.is_empty() || holds_private(&self.log, self.base.as_ref());
        let n = self.base.as_ref().map_or(0, base_n);
        let mut new = Replay::new(i64::MAX, rows);
        new.rows.retain(|seq, _| *seq > n);
        if private && !new.agrees_with(&self.log) {
            let log = std::mem::take(&mut self.log);
            self.set_aside(db, room, json!({"log": log, "base": null}))?;
        }
        write_rows(db, room, new.rows.into_values(), OURS)
    }

    fn drop_base(&mut self, db: &Connection, room: &str, private: bool) -> Result<()> {
        if private && let Some(base) = self.base.take() {
            self.set_aside(db, room, json!({"log": [], "base": base}))?;
        }
        db.execute("DELETE FROM log_base WHERE room = ?1", params![room])?;
        write_skipped(db, room, 0, &BTreeSet::new());
        Ok(())
    }

    fn is_outgrown(&self) -> bool {
        let log: Vec<_> = self
            .log
            .iter()
            .filter_map(|m| serde_json::from_value(m.clone()).ok())
            .collect();
        let base = self
            .base
            .as_ref()
            .and_then(kiwi_core::base_wire::base_from_wire);
        super::state::outgrown_cache(&log, base.as_ref())
    }

    fn read(db: &Connection, room: &str) -> Result<Saved> {
        let mut ours = true;
        let mut log = Vec::new();
        {
            let mut st =
                db.prepare_cached("SELECT msg, form FROM log WHERE room = ?1 ORDER BY seq")?;
            let mut rows = st.query(params![room])?;
            while let Some(r) = rows.next()? {
                ours &= r.get::<_, i64>(1)? == OURS;
                if let Some(m) = saved_row(&r.get::<_, String>(0)?) {
                    ours &= m.get("sealed").is_none();
                    log.push(m);
                }
            }
        }
        let base: Option<(String, i64, i64)> = db
            .query_row(
                "SELECT base, n, form FROM log_base WHERE room = ?1",
                params![room],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let base_ours = base.as_ref().is_none_or(|(_, n, form)| n == form);
        ours &= base_ours;
        let copies: Option<String> = db
            .query_row(
                "SELECT value FROM docs WHERE ns = ?1 AND key = ?2",
                params![ASIDE, room],
                |r| r.get(0),
            )
            .optional()?;
        let copies = copies.map(|t| match serde_json::from_str::<Vec<Value>>(&t) {
            Ok(kept) => kept,
            Err(_) => vec![Value::String(t)],
        });
        Ok(Saved {
            log,
            base: base.and_then(|(t, _, _)| serde_json::from_str(&t).ok()),
            base_ours,
            ours,
            copies: copies.unwrap_or_default(),
        })
    }

    fn set_aside(&mut self, db: &Connection, room: &str, copy: Value) -> Result<()> {
        self.copies.push(copy);
        db.execute(
            "INSERT INTO docs (ns, key, value, updated) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(ns, key) DO UPDATE SET value = excluded.value, updated = excluded.updated",
            params![
                ASIDE,
                room,
                Value::Array(self.copies.clone()).to_string(),
                crate::store::now_ms()
            ],
        )?;
        Ok(())
    }

    fn keep_base(&mut self, db: &Connection, room: &str, base: &Value) -> Result<()> {
        let n = base_n(base);
        let was = self.base.as_ref().map_or(0, base_n);
        if was < n {
            if !self.base_ours
                && holds_private(&[], self.base.as_ref())
                && let Some(was) = self.base.take()
            {
                self.set_aside(db, room, json!({"log": [], "base": was}))?;
            }
            db.execute(
                "INSERT OR REPLACE INTO log_base (room, n, base, form) VALUES (?1, ?2, ?3, ?2)",
                params![room, n, base.to_string()],
            )?;
            let skipped = read_skipped(db, room, was).split_off(&(n + 1));
            write_skipped(db, room, n, &skipped);
        }
        Ok(())
    }
}

pub struct SetAside {
    pub room: String,
    pub messages: usize,
    pub whole: Option<usize>,
    pub first: Option<i64>,
    pub last: Option<i64>,
}

pub struct Copies {
    pub rooms: Vec<SetAside>,
    pub mark: String,
    pub cleanup: Cleanup,
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Cleanup {
    Finished,
    Later,
    CutOff,
}

#[derive(PartialEq, Debug)]
pub enum Gone {
    Changed,
    Busy,
    Unfinished,
    Deleted { left: bool },
}

#[derive(Serialize)]
struct AsideFile {
    sha: String,
    #[serde(skip)]
    text: String,
}

type RoomFiles = BTreeMap<String, AsideFile>;
type RoomCopies = BTreeMap<String, (Option<String>, RoomFiles)>;

fn names_in_cache(home: &Path) -> std::io::Result<Vec<String>> {
    let dir = match std::fs::read_dir(home.join("cache")) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        other => other?,
    };
    let names: std::io::Result<Vec<_>> = dir.map(|f| Ok(f?.file_name())).collect();
    Ok(names?
        .into_iter()
        .filter_map(|n| n.into_string().ok())
        .collect())
}

fn as_copy(name: &str) -> Option<(&str, &str)> {
    name.split_once(".jsonl")
        .filter(|(_, end)| is_history(end) || is_aside(end))
}

fn history_room(name: &str) -> Option<&str> {
    let (room, end) = as_copy(name)?;
    is_history(end).then_some(room)
}

pub(super) fn rooms_here(home: &Path) -> Option<BTreeSet<String>> {
    let text = std::fs::read(crate::hooks::config::config_path(home)).ok()?;
    let cfg: Value = serde_json::from_slice(&text).ok()?;
    let channels = cfg.get("channels")?.as_object()?;
    channels
        .values()
        .map(|ch| {
            let room = ch.get("roomId")?.as_str()?;
            (!room.is_empty()).then(|| room.to_string())
        })
        .collect()
}

/// The rooms of the channels here and of those set aside, or None when one can't be read.
pub(super) fn rooms_kept(home: &Path) -> Option<BTreeSet<String>> {
    let mut rooms = rooms_here(home)?;
    let cfg = crate::hooks::config::load(home).ok()?;
    match cfg.get("aside") {
        None | Some(Value::Null) => {}
        Some(aside) => {
            for ch in aside.as_object()?.values() {
                let room = ch.get("roomId")?.as_str()?;
                rooms.insert((!room.is_empty()).then(|| room.to_string())?);
            }
        }
    }
    Some(rooms)
}

pub(super) fn seat_here(home: &Path, room: &str) -> bool {
    match std::fs::read_dir(crate::session::people::identity_dir(home, room)) {
        Err(e) => e.kind() != std::io::ErrorKind::NotFound,
        Ok(mut keys) => {
            keys.any(|k| k.map_or(true, |k| k.path().extension().is_some_and(|e| e == "json")))
        }
    }
}

fn has_left(home: &Path) -> impl Fn(&str) -> bool {
    let (home, here) = (home.to_owned(), rooms_here(home));
    move |room| here.as_ref().is_some_and(|here| !here.contains(room)) && !seat_here(&home, room)
}

fn copy_names(home: &Path) -> std::io::Result<Vec<(String, String)>> {
    let names = names_in_cache(home)?;
    Ok(names
        .iter()
        .filter(|name| !name.starts_with(TAKEN))
        .filter_map(|name| as_copy(name))
        .map(|(room, end)| (room.to_string(), end.to_string()))
        .collect())
}

fn taken_names(home: &Path) -> std::io::Result<Vec<(String, String)>> {
    let names = names_in_cache(home)?;
    Ok(names
        .iter()
        .filter_map(|name| name.strip_prefix(TAKEN)?.split_once('-'))
        .filter(|(_, name)| as_copy(name).is_some())
        .map(|(id, name)| (id.to_string(), name.to_string()))
        .collect())
}

fn io_failed(e: std::io::Error) -> Error {
    Error::ToSqlConversionFailure(Box::new(e))
}

const TAKEN: &str = "deleting-";

fn taken_path(cache: &Path, id: &str, name: &str) -> PathBuf {
    cache.join(format!("{TAKEN}{id}-{name}"))
}

fn put_back(cache: &Path, id: &str, name: &str) -> std::io::Result<()> {
    give_name(&taken_path(cache, id, name), cache, copy_names_for(name))
}

fn copy_names_for(name: &str) -> impl Iterator<Item = String> {
    let first = match history_room(name) {
        Some(_) => format!("{name}.aside"),
        None => name.to_string(),
    };
    let stem = match first.rsplit_once('.') {
        Some((stem, n)) if n.bytes().all(|b| b.is_ascii_digit()) => stem.to_string(),
        _ => first.clone(),
    };
    std::iter::once(first).chain((1..).map(move |n| format!("{stem}.{n}")))
}

fn give_name(
    taken: &Path,
    cache: &Path,
    names: impl Iterator<Item = String>,
) -> std::io::Result<()> {
    for name in names {
        let to = cache.join(name);
        match std::fs::hard_link(taken, &to) {
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                if !same_file(taken, &to)? {
                    continue;
                }
            }
            linked => linked?,
        }
        step("linked");
        return std::fs::remove_file(taken);
    }
    Ok(())
}

#[cfg(unix)]
fn same_file(a: &Path, b: &Path) -> std::io::Result<bool> {
    use std::os::unix::fs::MetadataExt;
    let is = |p: &Path| std::fs::symlink_metadata(p).map(|m| (m.dev(), m.ino()));
    Ok(is(a)? == is(b)?)
}

#[cfg(not(unix))]
fn same_file(a: &Path, b: &Path) -> std::io::Result<bool> {
    Ok(std::fs::read(a)? == std::fs::read(b)?)
}

#[derive(Serialize, Deserialize)]
struct Job {
    id: String,
    claimed: bool,
    files: BTreeMap<String, String>,
}

impl Job {
    fn new(files: BTreeMap<String, String>) -> Job {
        let nonce = kiwi_proto::enroll::new_nonce();
        Job {
            id: nonce
                .chars()
                .filter(char::is_ascii_alphanumeric)
                .take(16)
                .collect(),
            claimed: false,
            files,
        }
    }

    fn claim(&self, home: &Path) -> std::io::Result<()> {
        crate::hooks::config::with_lock(&home.join("config.lock"), || self.take(home))
            .map_err(std::io::Error::other)?
    }

    fn take(&self, home: &Path) -> std::io::Result<()> {
        let (cache, left) = (&home.join("cache"), has_left(home));
        for (name, is) in &self.files {
            let taken = taken_path(cache, &self.id, name);
            if taken.try_exists()? {
                continue;
            }
            let here = cache.join(name);
            match std::fs::read(&here) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e),
                Ok(bytes) if sha(&bytes) != *is => continue,
                Ok(_) => step("compared"),
            }
            if history_room(name).is_some_and(|room| !left(room)) {
                continue;
            }
            std::fs::rename(&here, &taken)?;
            step("taken");
        }
        let histories = || {
            self.files
                .keys()
                .filter_map(|n| Some((n, history_room(n)?)))
        };
        let in_use: BTreeSet<&str> = histories().map(|(_, r)| r).filter(|r| !left(r)).collect();
        for (name, _) in histories().filter(|(_, room)| in_use.contains(room)) {
            let taken = taken_path(cache, &self.id, name);
            if !taken.try_exists()? {
                continue;
            }
            let names = std::iter::once(name.clone()).chain(copy_names_for(name));
            give_name(&taken, cache, names)?;
        }
        Ok(())
    }

    fn remove(&self, cache: &Path) -> std::io::Result<()> {
        for (name, is) in &self.files {
            let taken = taken_path(cache, &self.id, name);
            match std::fs::read(&taken) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e),
                Ok(bytes) if sha(&bytes) == *is => std::fs::remove_file(&taken)?,
                Ok(_) => put_back(cache, &self.id, name)?,
            }
        }
        Ok(())
    }

    fn waits_for(&self, cache: &Path, name: &str, is: &str) -> bool {
        !self.claimed
            && self.files.get(name).is_some_and(|listed| listed == is)
            && !taken_path(cache, &self.id, name).exists()
    }
}

enum Going {
    Nothing,
    Unfinished(Job),
    Unreadable(String),
}

fn read_going(db: &Connection) -> Result<Going> {
    let kept: Option<String> = db
        .query_row(
            "SELECT value FROM docs WHERE ns = ?1 AND key = ?2",
            params![GOING, GOING_FILES],
            |r| r.get(0),
        )
        .optional()?;
    Ok(match kept {
        None => Going::Nothing,
        Some(note) => match serde_json::from_str(&note) {
            Ok(job) => Going::Unfinished(job),
            Err(_) => Going::Unreadable(note),
        },
    })
}

fn note_going(db: &Connection, job: &Job) -> Result<String> {
    let note = json!(job).to_string();
    db.execute(
        "INSERT OR REPLACE INTO docs (ns, key, value, updated) VALUES (?1, ?2, ?3, ?4)",
        params![GOING, GOING_FILES, note, crate::store::now_ms()],
    )?;
    Ok(note)
}

fn clear_going(db: &Connection, note: &str) -> Result<bool> {
    let cleared = db.execute(
        "DELETE FROM docs WHERE ns = ?1 AND key = ?2 AND value = ?3",
        params![GOING, GOING_FILES, note],
    )?;
    Ok(cleared == 1)
}

fn cleaned(db: &mut Connection, home: &Path) -> Result<Cleanup> {
    let cache = home.join("cache");
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let going = read_going(&tx)?;
    let mut finished = true;
    for (id, name) in taken_names(home).map_err(io_failed)? {
        let noted = matches!(&going, Going::Unfinished(job)
            if job.id == id && job.files.contains_key(&name));
        if !noted {
            finished &= put_back(&cache, &id, &name).is_ok();
        }
    }
    let (note, job) = match going {
        Going::Nothing if finished => return Ok(Cleanup::Finished),
        Going::Nothing => return Ok(Cleanup::Later),
        Going::Unreadable(_) if !finished => return Ok(Cleanup::Later),
        Going::Unreadable(_) if !copies_in(&tx, home)?.is_empty() => return Ok(Cleanup::CutOff),
        Going::Unreadable(note) => (note, None),
        Going::Unfinished(mut job) => {
            job.claimed = job.claimed || job.claim(home).is_ok();
            (note_going(&tx, &job)?, Some(job))
        }
    };
    tx.commit()?;
    step("claimed");
    if let Some(job) = &job {
        finished &= job.claimed && job.remove(&cache).is_ok();
    }
    step("removed");
    #[cfg(unix)]
    if cache.exists() {
        finished &= std::fs::File::open(&cache)
            .and_then(|dir| dir.sync_all())
            .is_ok();
    }
    db.execute_batch("VACUUM")?;
    step("compacted");
    let busy: i64 = db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r.get(0))?;
    step("emptied");
    if !finished || busy != 0 || !clear_going(db, &note)? {
        return Ok(Cleanup::Later);
    }
    step("cleared");
    Ok(Cleanup::Finished)
}

const RETRY: std::time::Duration = match cfg!(test) {
    true => std::time::Duration::from_millis(50),
    false => std::time::Duration::from_secs(60),
};
const RETRY_MAX: std::time::Duration = std::time::Duration::from_secs(3600);

struct Alone(#[cfg_attr(windows, allow(dead_code))] std::fs::File);

#[cfg(unix)]
impl Drop for Alone {
    fn drop(&mut self) {
        let _ = rustix::fs::flock(&self.0, rustix::fs::FlockOperation::Unlock);
    }
}

fn cleaning_alone(home: &Path) -> std::io::Result<Option<Alone>> {
    Ok(kiwi_ipc::try_exclusive(&home.join("cleanup.lock"))?.map(Alone))
}

#[cfg(not(test))]
fn step(_: &str) {}

#[cfg(test)]
fn step(name: &str) {
    let asked = |what: &str| std::env::var(what).is_ok_and(|at| at == name);
    if asked("CLEANUP_STOP_AFTER") {
        std::process::exit(7);
    }
    if asked("CLEANUP_PAUSE_AFTER")
        && let Some(home) = std::env::var_os("CLEANUP_CHILD").map(PathBuf::from)
    {
        std::fs::write(home.join("paused"), "").unwrap();
        let until = std::time::Instant::now() + std::time::Duration::from_secs(30);
        while !home.join("go").exists() && std::time::Instant::now() < until {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }
}

fn copies_in(db: &Connection, home: &Path) -> Result<RoomCopies> {
    let mut rooms = RoomCopies::new();
    let mut st = db.prepare_cached("SELECT key, value FROM docs WHERE ns = ?1 ORDER BY key")?;
    let mut rows = st.query(params![ASIDE])?;
    while let Some(r) = rows.next()? {
        rooms.entry(r.get(0)?).or_default().0 = Some(r.get(1)?);
    }
    let cache = home.join("cache");
    let job = match read_going(db)? {
        Going::Unfinished(job) => Some(job),
        Going::Nothing | Going::Unreadable(_) => None,
    };
    let names = copy_names(home).map_err(io_failed)?;
    let left = has_left(home);
    for (room, end) in names {
        if is_history(&end) && !left(&room) {
            continue;
        }
        let name = format!("{room}.jsonl{end}");
        let bytes = std::fs::read(cache.join(&name)).map_err(io_failed)?;
        let file = AsideFile {
            sha: sha(&bytes),
            text: String::from_utf8_lossy(&bytes).into_owned(),
        };
        if job
            .as_ref()
            .is_some_and(|j| j.waits_for(&cache, &name, &file.sha))
        {
            continue;
        }
        rooms.entry(room).or_default().1.insert(end, file);
    }
    rooms.retain(|_, (kept, files)| {
        if !files_hold_private(|end| files.get(end).map(|f| f.text.as_str())) {
            files.retain(|end, _| !is_history(end));
        }
        kept.is_some() || !files.is_empty()
    });
    Ok(rooms)
}

fn mark_of(rooms: &RoomCopies) -> String {
    sha(&serde_json::to_vec(rooms).unwrap_or_default())
}

fn files_messages<'a>(files: impl Iterator<Item = (&'a String, &'a str)>) -> Vec<Value> {
    files
        .filter(|(end, _)| !end.starts_with(".base"))
        .flat_map(|(_, text)| parse_log(text))
        .collect()
}

fn described(room: String, (kept, files): (Option<String>, RoomFiles)) -> SetAside {
    let mut all = files_messages(files.iter().map(|(end, f)| (end, f.text.as_str())));
    let copies: Vec<Value> = kept
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    for copy in &copies {
        let log = copy.get("log").and_then(Value::as_array);
        all.extend(log.into_iter().flatten().cloned());
        let files = copy.get("files").and_then(Value::as_object);
        all.extend(files_messages(
            files
                .into_iter()
                .flatten()
                .filter_map(|(end, text)| Some((end, text.as_str()?))),
        ));
    }
    let times = |m: &Value| Some((seq_of(m)?, relay_time(m).map(|t| t as i64)));
    let private: BTreeMap<i64, Option<i64>> = all
        .iter()
        .filter(|m| m.get("sealed").is_some() || is_letter(m))
        .filter_map(times)
        .collect();
    let whole: Option<BTreeMap<i64, Option<i64>>> = files
        .keys()
        .any(|end| is_history(end))
        .then(|| all.iter().filter_map(times).collect());
    let goes = whole.as_ref().unwrap_or(&private);
    SetAside {
        room,
        messages: private.len(),
        whole: whole.as_ref().map(BTreeMap::len),
        first: goes.values().flatten().min().copied(),
        last: goes.values().flatten().max().copied(),
    }
}

fn is_letter(m: &Value) -> bool {
    m.pointer("/ev/op").and_then(Value::as_str) == Some("room.msg")
}

impl Store {
    pub fn copies(&self, home: &Path) -> std::result::Result<Copies, String> {
        let cleanup = self.finish_deleting(home).unwrap_or(Cleanup::Later);
        let rooms = self
            .with(|db| copies_in(db, home))
            .map_err(|e| e.to_string())?;
        Ok(Copies {
            cleanup,
            mark: mark_of(&rooms),
            rooms: rooms
                .into_iter()
                .map(|(r, kept)| described(r, kept))
                .collect(),
        })
    }

    pub fn delete_copies(&self, home: &Path, shown: &str) -> std::result::Result<Gone, String> {
        let Some(_alone) = cleaning_alone(home).map_err(|e| e.to_string())? else {
            return Ok(Gone::Busy);
        };
        let refused = self
            .with(|db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                match read_going(&tx)? {
                    Going::Unfinished(_) => return Ok(Some(Gone::Busy)),
                    Going::Unreadable(_) if !taken_names(home).map_err(io_failed)?.is_empty() => {
                        return Ok(Some(Gone::Changed));
                    }
                    Going::Nothing | Going::Unreadable(_) => {}
                }
                let rooms = copies_in(&tx, home)?;
                if mark_of(&rooms) != shown {
                    return Ok(Some(Gone::Changed));
                }
                let files = rooms
                    .into_iter()
                    .flat_map(|(room, (_, files))| {
                        files
                            .into_iter()
                            .map(move |(end, file)| (format!("{room}.jsonl{end}"), file.sha))
                    })
                    .collect();
                note_going(&tx, &Job::new(files))?;
                tx.execute("DELETE FROM docs WHERE ns = ?1", params![ASIDE])?;
                tx.commit()?;
                Ok(None)
            })
            .map_err(|e| e.to_string())?;
        if let Some(refused) = refused {
            return Ok(refused);
        }
        step("noted");
        if !self.work_off(home).is_ok_and(|c| c == Cleanup::Finished) {
            return Ok(Gone::Unfinished);
        }
        let left = self
            .with(|db| copies_in(db, home))
            .map_or(true, |rooms| !rooms.is_empty());
        Ok(Gone::Deleted { left })
    }

    pub fn finish_deleting(&self, home: &Path) -> Result<Cleanup> {
        let noted = self.with(|db| Ok(!matches!(read_going(db)?, Going::Nothing)))?;
        if !noted && taken_names(home).map_err(io_failed)?.is_empty() {
            return Ok(Cleanup::Finished);
        }
        match cleaning_alone(home).map_err(io_failed)? {
            Some(_alone) => self.work_off(home),
            None => Ok(Cleanup::Later),
        }
    }

    pub fn keep_cleaning(&self, home: &Path, first: std::time::Duration) {
        use std::sync::atomic::Ordering::SeqCst;
        if self.cleaning.swap(true, SeqCst) {
            return;
        }
        let (store, home) = (self.clone(), home.to_owned());
        std::thread::spawn(move || {
            let waits = || store.finish_deleting(&home).unwrap_or(Cleanup::Later) == Cleanup::Later;
            let mut wait = first;
            loop {
                std::thread::sleep(wait);
                if waits() {
                    crate::log("cleaning up after deleted private messages isn't finished yet");
                    wait = (wait * 2).clamp(RETRY, RETRY_MAX);
                    continue;
                }
                store.cleaning.store(false, SeqCst);
                if !waits() || store.cleaning.swap(true, SeqCst) {
                    return;
                }
                wait = RETRY;
            }
        });
    }

    pub fn clean_again(&self, home: &Path) {
        self.keep_cleaning(home, RETRY);
    }

    fn work_off(&self, home: &Path) -> Result<Cleanup> {
        self.with(|db| {
            db.execute_batch("PRAGMA synchronous = FULL")?;
            let done = cleaned(db, home);
            db.execute_batch("PRAGMA synchronous = NORMAL")?;
            done
        })
    }

    fn imported(&self, what: &str) -> Result<bool> {
        let k = format!("imported:{what}");
        if self.meta(&k)?.is_some() {
            return Ok(true);
        }
        self.set_meta(&k, "1")?;
        Ok(false)
    }

    pub fn log_load(&self, home: &Path, room: &str) -> Result<Loaded> {
        self.import_cache(home, room)?;
        let first = !self.imported(&format!("log-form:{room}"))?;
        self.with(|db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let mut files = match first {
                true => left_in_files(home, room),
                false => BTreeMap::new(),
            };
            if !files.is_empty() {
                match read_going(&tx)? {
                    Going::Nothing => {}
                    Going::Unreadable(_) => files.retain(|end, _| !is_aside(end)),
                    Going::Unfinished(job) => {
                        let cache = home.join("cache");
                        files.retain(|end, text| {
                            let (name, is) = (format!("{room}.jsonl{end}"), sha(text.as_bytes()));
                            is_history(end) || !job.waits_for(&cache, &name, &is)
                        });
                    }
                }
            }
            let moves = files.keys().any(|end| is_aside(end))
                || files_hold_private(|end| files.get(end).map(String::as_str));
            let mut saved = Saved::read(&tx, room)?;
            let unopened = match read_unopened(&tx, room) {
                Err(Error::FromSqlConversionFailure(..)) => None,
                read => Some(read?),
            };
            let distrusted = (!saved.ours || unopened.is_none())
                && holds_private(&saved.log, saved.base.as_ref());
            if distrusted || moves {
                let (log, base) = match distrusted {
                    true => (std::mem::take(&mut saved.log), saved.base.take()),
                    false => (Vec::new(), None),
                };
                saved.set_aside(&tx, room, json!({"log": log, "base": base, "files": files}))?;
            }
            let mut trusted = unopened.filter(|_| !distrusted);
            if let Some(waiting) = &mut trusted {
                let n = saved.base.as_ref().map_or(0, base_n);
                if waiting.range(..=n).next().is_some() {
                    *waiting = waiting.split_off(&(n + 1));
                    write_unopened(&tx, room, waiting)?;
                }
            }
            if trusted.is_none() {
                delete_saved(&tx, room)?;
                (saved.log, saved.base) = (vec![], None);
            }
            let skipped = read_skipped(&tx, room, saved.base.as_ref().map_or(0, base_n));
            tx.commit()?;
            if trusted.is_none() {
                self.throws_away(room);
            }
            if moves {
                remove_unchanged(home, room, &files);
            }
            Ok(Loaded {
                aside: !saved.copies.is_empty(),
                log: saved.log,
                base: saved.base,
                unopened: trusted.unwrap_or_default(),
                skipped,
                history: self.history(room),
            })
        })
    }

    pub fn log_change(&self, room: &str, change: Change) -> Result<bool> {
        let (done, vacuum) = self.with(|db| {
            if self.has_left(room) {
                return Ok((false, false));
            }
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let mut saved = Saved::read(&tx, room)?;
            let private =
                !saved.copies.is_empty() || holds_private(&saved.log, saved.base.as_ref());
            let had_aside = !saved.copies.is_empty();
            let done = match change {
                Change::Replay { head, rows } => {
                    let mut waiting = read_unopened(&tx, room)?;
                    let replay = Replay::new(head, rows);
                    let fits = !saved.reaches_past(head)
                        && waiting.range(head + 1..).next().is_none()
                        && (!private || replay.has_all_of(&saved));
                    if fits {
                        waiting.retain(|seq, _| !replay.rows.contains_key(seq));
                        delete_saved(&tx, room)?;
                        write_rows(&tx, room, rows, OURS)?;
                        write_unopened(&tx, room, &waiting)?;
                        tx.execute(
                            "DELETE FROM docs WHERE ns = ?1 AND key = ?2",
                            params![ASIDE, room],
                        )?;
                    }
                    fits
                }
                Change::Merge { rows } => {
                    saved.merge_rows(&tx, room, rows)?;
                    true
                }
                Change::Trim { base } => {
                    let n = base_n(base);
                    let mut waiting = read_unopened(&tx, room)?;
                    let head = saved.log.last().and_then(seq_of).unwrap_or(0);
                    let fits = !saved
                        .log
                        .iter()
                        .any(|m| seq_of(m).is_none_or(|s| s <= n) && is_private(m))
                        && waiting
                            .range(head - WAITS_BEHIND..=n.max(head - WAITS_BEHIND))
                            .next()
                            .is_none_or(|(seq, _)| *seq > n);
                    if fits {
                        if waiting.range(..=n).next().is_some() {
                            write_unopened(&tx, room, &waiting.split_off(&(n + 1)))?;
                        }
                        saved.keep_base(&tx, room, base)?;
                        tx.execute(
                            "DELETE FROM log WHERE room = ?1 AND seq <= ?2",
                            params![room, n],
                        )?;
                    }
                    fits
                }
                Change::KeepBase { base } => {
                    saved.keep_base(&tx, room, base)?;
                    true
                }
                Change::DropGapped { first } => {
                    let waiting = read_unopened(&tx, room)?;
                    let n = saved.base.as_ref().map_or(0, base_n);
                    let skipped = read_skipped(&tx, room, n);
                    let gapped = !saved.has_all_before(first, &waiting, &skipped);
                    if gapped {
                        saved.drop_base(&tx, room, private)?;
                    }
                    gapped
                }
                Change::DropWrong { wrong } => {
                    let is = saved.base.as_ref().is_some_and(wrong);
                    if is {
                        saved.drop_base(&tx, room, private)?;
                    }
                    is
                }
            };
            tx.commit()?;
            Ok((done, done && had_aside))
        })?;
        if vacuum && !self.log_aside(room)? {
            let _ = self.with(|db| db.execute_batch("VACUUM; PRAGMA wal_checkpoint(TRUNCATE);"));
        }
        Ok(done)
    }

    pub(super) fn log_clear(&self, room: &str) -> Result<Option<u64>> {
        self.with(|db| {
            if self.has_left(room) {
                return Ok(None);
            }
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let saved = Saved::read(&tx, room)?;
            let private =
                !saved.copies.is_empty() || holds_private(&saved.log, saved.base.as_ref());
            if private || !saved.is_outgrown() {
                return Ok(None);
            }
            delete_saved(&tx, room)?;
            tx.commit()?;
            self.throws_away(room);
            Ok(Some(self.history(room)))
        })
    }

    pub fn log_forget(&self, home: &Path, room: &str) -> Result<bool> {
        let aside = self.log_load(home, room)?.aside;
        let kept = self.with(|db| {
            self.forgets(home, room);
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let mut saved = Saved::read(&tx, room)?;
            if !saved.ours && holds_private(&saved.log, saved.base.as_ref()) {
                let (log, base) = (std::mem::take(&mut saved.log), saved.base.take());
                saved.set_aside(&tx, room, json!({"log": log, "base": base}))?;
            }
            crate::said::book::forget(&tx, room)?;
            delete_saved(&tx, room)?;
            tx.commit()?;
            self.throws_away(room);
            Ok(!saved.copies.is_empty())
        })?;
        let mut files = left_in_files(home, room);
        files.retain(|end, _| !is_aside(end));
        if !files_hold_private(|end| files.get(end).map(String::as_str)) {
            remove_unchanged(home, room, &files);
        }
        let listed = self.with(|db| copies_in(db, home))?;
        Ok(aside || kept || listed.contains_key(room))
    }

    pub fn log_aside(&self, room: &str) -> Result<bool> {
        self.with(|db| {
            db.query_row(
                "SELECT EXISTS (SELECT 1 FROM docs WHERE ns = ?1 AND key = ?2)",
                params![ASIDE, room],
                |r| r.get(0),
            )
        })
    }

    pub(super) fn unopened(&self, room: &str) -> Result<BTreeMap<i64, i64>> {
        self.with(|db| read_unopened(db, room))
    }

    #[cfg(test)]
    pub(super) fn note_unopened(
        &self,
        room: &str,
        new: &BTreeMap<i64, i64>,
        gone: &BTreeSet<i64>,
    ) -> Result<Option<BTreeSet<i64>>> {
        self.with(|db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if self.has_left(room) {
                return Ok(None);
            }
            let covered = note_waiting(&tx, room, new, gone)?;
            tx.commit()?;
            Ok(Some(covered))
        })
    }

    pub(super) fn save_piece(
        &self,
        room: &str,
        piece: &Piece<'_>,
    ) -> Result<Option<BTreeSet<i64>>> {
        self.with(|db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if self.has_left(room) {
                return Ok(None);
            }
            let covered = note_waiting(&tx, room, piece.waiting, piece.settled)?;
            if !piece.skipped.is_empty() {
                let n = saved_base(&tx, room)?;
                let mut skipped = read_skipped(&tx, room, n);
                skipped.extend(piece.skipped.range(n + 1..));
                write_skipped(&tx, room, n, &skipped);
            }
            match piece.over {
                true => Saved::read(&tx, room)?.merge_rows(&tx, room, piece.rows)?,
                false => append_rows(&tx, room, piece.rows)?,
            }
            tx.commit()?;
            Ok(Some(covered))
        })
    }

    pub(super) fn on_disk(&self, room: &str) -> Result<OnDisk> {
        let (covered, texts, noted) = self.with(|db| {
            let tx = db.transaction()?;
            Ok((
                saved_base(&tx, room)?,
                saved_texts(&tx, room)?,
                read_unopened(&tx, room)?,
            ))
        })?;
        let rows = texts
            .iter()
            .filter_map(|(seq, text)| Some((*seq, reads_back(*seq, text)?)))
            .collect();
        Ok(OnDisk {
            covered,
            rows,
            noted,
        })
    }

    pub fn log_last(&self, room: &str) -> Result<i64> {
        self.with(|db| last_saved(db, room))
    }

    /// cache.ts appendCache: only what's past the last cached seq.
    pub fn log_append(&self, room: &str, messages: &[Value]) -> Result<bool> {
        if messages.is_empty() {
            return Ok(true);
        }
        self.with(|db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if self.has_left(room) {
                return Ok(false);
            }
            append_rows(&tx, room, messages)?;
            tx.commit()?;
            Ok(true)
        })
    }

    #[cfg(test)]
    pub(crate) fn log_read(&self, home: &Path, room: &str) -> Result<Vec<Value>> {
        self.import_cache(home, room)?;
        self.with(|db| Ok(Saved::read(db, room)?.log))
    }

    #[cfg(test)]
    pub(crate) fn base_read(&self, home: &Path, room: &str) -> Result<Option<Value>> {
        self.import_cache(home, room)?;
        self.with(|db| Ok(Saved::read(db, room)?.base))
    }

    #[cfg(test)]
    pub(crate) fn older_version_wrote(
        &self,
        room: &str,
        messages: &[Value],
        base: Option<&Value>,
    ) -> Result<()> {
        self.with(|db| {
            for m in messages {
                db.execute(
                    "INSERT OR REPLACE INTO log (room, seq, msg) VALUES (?1, ?2, ?3)",
                    params![room, seq_of(m), m.to_string()],
                )?;
            }
            if let Some(b) = base {
                db.execute(
                    "INSERT INTO log_base (room, n, base) VALUES (?1, ?2, ?3)
                     ON CONFLICT(room) DO UPDATE SET n = excluded.n, base = excluded.base WHERE excluded.n > log_base.n",
                    params![room, base_n(b), b.to_string()],
                )?;
                db.execute(
                    "DELETE FROM log WHERE room = ?1 AND seq <= ?2",
                    params![room, base_n(b)],
                )?;
            }
            Ok(())
        })
    }

    pub fn forget_reads(&self, channel: &str, agent: &str) -> Result<()> {
        self.with(|db| {
            let tx = db.transaction()?;
            tx.execute(
                "DELETE FROM cursors WHERE channel = ?1 AND agent = ?2",
                params![channel, agent],
            )?;
            tx.execute(
                "DELETE FROM seen WHERE channel = ?1 AND agent = ?2",
                params![channel, agent],
            )?;
            tx.commit()
        })
    }

    pub fn forget_members(&self, room: &str) -> Result<()> {
        self.with(|db| {
            db.execute(
                "DELETE FROM docs WHERE ns IN (?1, ?2)",
                params![super::members::ns(room), super::members::roster_ns(room)],
            )
            .map(|_| ())
        })
    }

    /// What the TypeScript kiwi cached for this room, once.
    pub(super) fn import_cache(&self, home: &Path, room: &str) -> Result<()> {
        if self.imported(&format!("cache:{room}"))? {
            return Ok(());
        }
        self.import_files(home, room)
    }

    fn import_files(&self, home: &Path, room: &str) -> Result<()> {
        let read = |end: &str| {
            std::fs::read_to_string(home.join("cache").join(format!("{room}.jsonl{end}"))).ok()
        };
        let log = read("").map(|t| parse_log(&t)).unwrap_or_default();
        let base = read(".base").and_then(|t| halves::parse(&t));
        let passed =
            read(".skipped").and_then(|t| serde_json::from_str::<(i64, BTreeSet<i64>)>(&t).ok());
        let note = home.join("cache").join(format!("{room}.jsonl.unopened"));
        let noted = match std::fs::read(note) {
            Ok(t) => serde_json::from_slice::<Vec<(i64, i64)>>(&t).ok(),
            Err(e) => (e.kind() == std::io::ErrorKind::NotFound).then(Vec::new),
        };
        let (log, base, noted) = match noted {
            Some(noted) => (log, base, noted),
            None if holds_private(&log, base.as_ref()) => (log, base, vec![]),
            None => (vec![], None, vec![]),
        };
        self.with(|db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let last = last_saved(&tx, room)?;
            let fresh = log.iter().filter(|m| seq_of(m) > Some(last));
            write_rows(&tx, room, fresh, OTHERS)?;
            if !noted.is_empty() {
                let mut waiting = read_unopened(&tx, room)?;
                waiting.extend(noted);
                write_unopened(&tx, room, &waiting)?;
            }
            if let Some(b) = &base {
                tx.execute(
                    "INSERT OR IGNORE INTO log_base (room, n, base, form) VALUES (?1, ?2, ?3, ?4)",
                    params![room, base_n(b), b.to_string(), OTHERS],
                )?;
            }
            if let Some((of, seqs)) = passed {
                let n = saved_base(&tx, room)?;
                if (1..=n).contains(&of) {
                    let mut skipped = read_skipped(&tx, room, n);
                    skipped.extend(seqs.range(n + 1..));
                    write_skipped(&tx, room, n, &skipped);
                }
            }
            tx.commit()
        })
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
                if self.reader_left() {
                    return Ok(());
                }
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
                if self.reader_left() {
                    return Ok(());
                }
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

    pub fn seen_read(&self, home: &Path, channel: &str, agent: &str) -> Result<BTreeSet<i64>> {
        self.import_cursor(home, channel, agent)?;
        self.with(|db| {
            let mut st =
                db.prepare_cached("SELECT seq FROM seen WHERE channel = ?1 AND agent = ?2")?;
            let rows = st.query_map(params![channel, agent], |r| r.get::<_, i64>(0))?;
            Ok(rows.filter_map(|r| r.ok()).collect())
        })
    }
}

/// Saves where one member reads, and nothing more once it left. A bare `Store` can't: it
/// doesn't know who reads.
pub struct Positions(Store);

impl Positions {
    pub fn cursor_write(&self, home: &Path, channel: &str, agent: &str, seq: i64) -> Result<()> {
        self.0.import_cursor(home, channel, agent)?;
        self.0.with(|db| {
            if self.0.reader_left() {
                return Ok(());
            }
            db.execute(
                "INSERT OR REPLACE INTO cursors (channel, agent, seq) VALUES (?1, ?2, ?3)",
                params![channel, agent, seq],
            )
            .map(|_| ())
        })
    }

    pub fn position_start(&self, home: &Path, channel: &str, agent: &str, at: i64) -> Result<()> {
        self.0.import_cursor(home, channel, agent)?;
        self.0.with(|db| {
            if self.0.reader_left() {
                return Ok(());
            }
            let tx = db.transaction()?;
            tx.execute(
                "DELETE FROM seen WHERE channel = ?1 AND agent = ?2",
                params![channel, agent],
            )?;
            tx.execute(
                "INSERT OR REPLACE INTO cursors (channel, agent, seq) VALUES (?1, ?2, ?3)",
                params![channel, agent, at],
            )?;
            tx.commit()
        })
    }

    pub fn cursor_start(&self, home: &Path, channel: &str, agent: &str, seq: i64) -> Result<i64> {
        self.0.import_cursor(home, channel, agent)?;
        self.0.with(|db| {
            if self.0.reader_left() {
                return Ok(seq);
            }
            let tx = db.transaction()?;
            tx.execute(
                "INSERT OR IGNORE INTO cursors (channel, agent, seq) VALUES (?1, ?2, ?3)",
                params![channel, agent, seq],
            )?;
            let at = tx.query_row(
                "SELECT seq FROM cursors WHERE channel = ?1 AND agent = ?2",
                params![channel, agent],
                |r| r.get(0),
            )?;
            tx.commit()?;
            Ok(at)
        })
    }

    /// cursors.ts markSeen: remember seqs read past the cursor; those at or under it go.
    pub fn seen_mark(&self, home: &Path, channel: &str, agent: &str, seqs: &[i64]) -> Result<()> {
        if seqs.is_empty() {
            return Ok(());
        }
        let cursor = self.0.cursor_read(home, channel, agent)?.unwrap_or(0);
        self.0.with(|db| {
            if self.0.reader_left() {
                return Ok(());
            }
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

impl Store {
    pub(crate) fn positions_of(
        &self,
        room: &str,
        id: &kiwi_proto::Identity,
        history: u64,
        keys: Option<&Path>,
    ) -> Positions {
        Positions(self.written_by(room, id, history, keys))
    }
}

#[cfg(test)]
impl Store {
    fn anyones(&self) -> Positions {
        Positions(self.clone())
    }

    pub fn cursor_write(&self, home: &Path, channel: &str, agent: &str, seq: i64) -> Result<()> {
        self.anyones().cursor_write(home, channel, agent, seq)
    }

    pub fn position_start(&self, home: &Path, channel: &str, agent: &str, at: i64) -> Result<()> {
        self.anyones().position_start(home, channel, agent, at)
    }

    pub fn cursor_start(&self, home: &Path, channel: &str, agent: &str, seq: i64) -> Result<i64> {
        self.anyones().cursor_start(home, channel, agent, seq)
    }

    pub fn seen_mark(&self, home: &Path, channel: &str, agent: &str, seqs: &[i64]) -> Result<()> {
        self.anyones().seen_mark(home, channel, agent, seqs)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rows(from: i64, to: i64) -> Vec<Value> {
        (from..=to)
            .map(|seq| json!({"seq": seq, "body": "m"}))
            .collect()
    }

    fn saved(s: &Store, room: &str) -> (Option<i64>, usize) {
        s.with(|db| Saved::read(db, room))
            .map(|kept| (kept.base.as_ref().map(base_n), kept.log.len()))
            .unwrap()
    }

    #[test]
    fn a_gap_in_what_one_reader_holds_drops_the_base_only_if_the_saved_history_has_it_too() {
        let s = Store::memory().unwrap();
        let base = json!({"n": 7});
        s.log_change("R", Change::KeepBase { base: &base }).unwrap();
        s.log_append("R", &rows(8, 9)).unwrap();
        s.note_unopened("R", &BTreeMap::from([(10, 1)]), &BTreeSet::new())
            .unwrap();
        let drop = |first| s.log_change("R", Change::DropGapped { first }).unwrap();
        assert!(!drop(11));
        assert_eq!(saved(&s, "R"), (Some(7), 2));
        assert!(drop(12));
        assert_eq!(saved(&s, "R"), (None, 2));
    }

    fn save(s: &Store, rows: &[Value], waiting: &[(i64, i64)], skipped: &[i64]) -> bool {
        let piece = Piece {
            rows,
            over: false,
            waiting: &waiting.iter().copied().collect(),
            settled: &BTreeSet::new(),
            skipped: &skipped.iter().copied().collect(),
        };
        s.save_piece("R", &piece).is_ok_and(|done| done.is_some())
    }

    #[test]
    fn a_hole_in_the_middle_is_a_gap_too_also_before_one_that_waits_for_a_key() {
        for (past, waiting) in [(vec![], vec![(12, 1)]), (rows(12, 12), vec![])] {
            let s = Store::memory().unwrap();
            let base = json!({"n": 7});
            s.log_change("R", Change::KeepBase { base: &base }).unwrap();
            assert!(save(&s, &rows(8, 8), &[], &[]));
            assert!(save(&s, &past, &waiting, &[]));
            let drop = Change::DropGapped { first: 13 };
            assert!(s.log_change("R", drop).unwrap());
            assert_eq!(saved(&s, "R").0, None);
        }
    }

    #[test]
    fn a_page_is_saved_whole_or_not_at_all() {
        for step in [
            "INSERT ON docs WHEN NEW.ns = 'log-unopened'",
            "INSERT ON log WHEN NEW.seq = 10",
        ] {
            let s = Store::memory().unwrap();
            let base = json!({"n": 7});
            s.log_change("R", Change::KeepBase { base: &base }).unwrap();
            s.log_append("R", &rows(8, 8)).unwrap();
            let stops =
                format!("CREATE TRIGGER stops BEFORE {step} BEGIN SELECT RAISE(ABORT, 'x'); END");
            s.with(|db| db.execute_batch(&stops)).unwrap();
            assert!(!save(&s, &rows(9, 10), &[(12, 1)], &[11]), "{step}");
            assert_eq!(saved(&s, "R"), (Some(7), 1), "{step}");
            assert!(s.unopened("R").unwrap().is_empty(), "{step}");
            s.with(|db| db.execute_batch("DROP TRIGGER stops")).unwrap();
            assert!(save(&s, &rows(9, 10), &[(12, 1)], &[11]), "{step}");
            let drop = Change::DropGapped { first: 13 };
            assert!(!s.log_change("R", drop).unwrap(), "{step}");
        }
    }

    #[test]
    fn a_number_skipped_on_purpose_is_no_gap_with_its_own_base_or_a_later_one() {
        let s = Store::memory().unwrap();
        let (first, next, other) = (json!({"n": 7}), json!({"n": 10}), json!({"n": 6}));
        let drop = |first| s.log_change("R", Change::DropGapped { first }).unwrap();
        s.log_change("R", Change::KeepBase { base: &first })
            .unwrap();
        assert!(save(&s, &[rows(8, 8), rows(10, 10)].concat(), &[], &[9]));
        assert!(!drop(11));
        assert!(save(&s, &[rows(11, 11), rows(13, 13)].concat(), &[], &[12]));
        s.log_change("R", Change::Trim { base: &next }).unwrap();
        assert!(!drop(14));
        s.with(|db| {
            db.execute("DELETE FROM log", [])?;
            db.execute("DELETE FROM log_base", [])
        })
        .unwrap();
        s.log_change("R", Change::KeepBase { base: &other })
            .unwrap();
        assert!(save(&s, &[rows(7, 11), rows(13, 13)].concat(), &[], &[]));
        assert!(drop(14));
    }

    fn left_by_the_older_program(skipped: impl FnOnce(&Path)) -> (tempfile::TempDir, Store) {
        let home = tempfile::tempdir().unwrap();
        let cache = home.path().join("cache");
        std::fs::create_dir_all(&cache).unwrap();
        std::fs::write(cache.join("R.jsonl.base"), json!({"n": 7}).to_string()).unwrap();
        let row = json!({"seq": 8, "body": "m"}).to_string();
        std::fs::write(cache.join("R.jsonl"), row).unwrap();
        skipped(&cache.join("R.jsonl.skipped"));
        let s = Store::memory().unwrap();
        s.import_cache(home.path(), "R").unwrap();
        (home, s)
    }

    #[test]
    fn numbers_the_older_program_skipped_are_taken_over_and_go_when_the_channel_is_left() {
        let (home, s) = left_by_the_older_program(|path| {
            std::fs::write(path, json!([6, [7, 9]]).to_string()).unwrap()
        });
        let drop = Change::DropGapped { first: 10 };
        assert!(!s.log_change("R", drop).unwrap());
        s.log_forget(home.path(), "R").unwrap();
        assert!(!home.path().join("cache/R.jsonl.skipped").exists());
    }

    #[test]
    fn a_list_of_the_older_program_that_cannot_be_read_counts_as_none() {
        let (_home, s) = left_by_the_older_program(|path| std::fs::create_dir(path).unwrap());
        assert_eq!(saved(&s, "R"), (Some(7), 1));
        assert!(save(&s, &rows(10, 10), &[], &[11]));
        let drop = Change::DropGapped { first: 12 };
        assert!(s.log_change("R", drop).unwrap());
        assert!(save(&s, &rows(12, 12), &[], &[]));
        assert_eq!(saved(&s, "R"), (None, 3));
    }

    #[test]
    fn without_the_skipped_numbers_messages_are_saved_and_a_drop_sets_private_parts_aside() {
        let s = Store::memory().unwrap();
        let base = json!({"n": 7, "secret": ["private"]});
        s.log_change("R", Change::KeepBase { base: &base }).unwrap();
        assert!(save(&s, &rows(8, 8), &[], &[9]));
        let stops = ["INSERT", "DELETE"].map(|step| {
            let row = match step {
                "INSERT" => "NEW",
                _ => "OLD",
            };
            format!(
                "CREATE TRIGGER stops_{step} BEFORE {step} ON docs WHEN {row}.ns = 'log-skipped' \
                 BEGIN SELECT RAISE(ABORT, 'x'); END;"
            )
        });
        s.with(|db| {
            db.execute("UPDATE docs SET value = x'00' WHERE ns = 'log-skipped'", [])?;
            db.execute_batch(&stops.concat())
        })
        .unwrap();
        assert!(save(&s, &rows(10, 10), &[(12, 1)], &[11]));
        assert_eq!(s.unopened("R").unwrap().len(), 1);
        let drop = Change::DropGapped { first: 13 };
        assert!(s.log_change("R", drop).unwrap());
        assert!(s.log_aside("R").unwrap());
        assert!(save(&s, &rows(13, 13), &[], &[]));
        assert_eq!(saved(&s, "R"), (None, 3));
        let next = json!({"n": 9});
        s.log_change("R", Change::KeepBase { base: &next }).unwrap();
        assert_eq!(saved(&s, "R").0, Some(9));
    }

    #[test]
    fn rows_that_do_not_follow_the_base_do_not_close_the_gap() {
        let s = Store::memory().unwrap();
        let base = json!({"n": 4});
        s.log_change("R", Change::KeepBase { base: &base }).unwrap();
        s.log_append("R", &rows(8, 12)).unwrap();
        let drop = Change::DropGapped { first: 13 };
        assert!(s.log_change("R", drop).unwrap());
        assert_eq!(saved(&s, "R"), (None, 5));
    }

    #[test]
    fn a_late_drop_of_a_wrong_base_leaves_the_good_one_another_reader_put_there() {
        let s = Store::memory().unwrap();
        let (bad, good) = (json!({"n": 9, "bad": true}), json!({"n": 9}));
        let wrong = |b: &Value| b.get("bad").is_some();
        let late = Change::DropWrong { wrong: &wrong };
        s.log_change("R", Change::KeepBase { base: &bad }).unwrap();
        assert!(s.log_change("R", late).unwrap());
        assert_eq!(saved(&s, "R"), (None, 0));
        s.log_change("R", Change::KeepBase { base: &good }).unwrap();
        assert!(!s.log_change("R", late).unwrap());
        assert_eq!(saved(&s, "R"), (Some(9), 0));
    }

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
        let trim = json!({"n": 2});
        assert!(s.log_change("R", Change::Trim { base: &trim }).unwrap());
        assert_eq!(s.log_read(home.path(), "R").unwrap().len(), 1);
        assert_eq!(s.base_read(home.path(), "R").unwrap().unwrap()["n"], 2);
        let keep = |n: i64| {
            let base = json!({"n": n});
            s.log_change("R", Change::KeepBase { base: &base }).unwrap();
        };
        keep(1);
        assert_eq!(s.base_read(home.path(), "R").unwrap().unwrap()["n"], 2);
        keep(5);
        assert_eq!(s.base_read(home.path(), "R").unwrap().unwrap()["n"], 5);
    }

    #[test]
    fn leaving_keeps_copies_another_client_set_aside_later() {
        let home = tempfile::tempdir().unwrap();
        let cache = home.path().join("cache");
        std::fs::create_dir_all(&cache).unwrap();
        let s = Store::memory().unwrap();
        s.log_load(home.path(), "R").unwrap();
        let kept = ["R.jsonl.aside", "R.jsonl.base.aside.1"];
        for name in kept {
            std::fs::write(cache.join(name), "only copy").unwrap();
        }
        for name in ["R.jsonl", "R.jsonl.seq", "R.jsonl.base"] {
            std::fs::write(cache.join(name), "{}").unwrap();
        }
        assert!(s.log_forget(home.path(), "R").unwrap());
        let mut left: Vec<String> = std::fs::read_dir(&cache)
            .unwrap()
            .map(|f| f.unwrap().file_name().into_string().unwrap())
            .collect();
        left.sort();
        assert_eq!(left, kept);
        for name in kept {
            assert_eq!(
                std::fs::read_to_string(cache.join(name)).unwrap(),
                "only copy"
            );
        }
    }

    #[test]
    fn only_the_very_note_that_was_worked_through_is_cleared() {
        let s = Store::memory().unwrap();
        let first = s
            .with(|db| note_going(db, &Job::new(BTreeMap::new())))
            .unwrap();
        let second = s
            .with(|db| note_going(db, &Job::new(BTreeMap::new())))
            .unwrap();
        assert!(!s.with(|db| clear_going(db, &first)).unwrap());
        assert!(s.with(|db| clear_going(db, &second)).unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn a_cleanup_that_is_over_holds_no_lock_even_if_a_child_got_the_file() {
        let home = tempfile::tempdir().unwrap();
        let alone = cleaning_alone(home.path()).unwrap().unwrap();
        let inherited = alone.0.try_clone().unwrap();
        assert!(cleaning_alone(home.path()).unwrap().is_none());
        drop(alone);
        assert!(cleaning_alone(home.path()).unwrap().is_some());
        drop(inherited);
    }

    #[test]
    fn leaving_points_to_the_list_only_when_it_shows_something() {
        let home = tempfile::tempdir().unwrap();
        let cache = home.path().join("cache");
        std::fs::create_dir_all(&cache).unwrap();
        let s = Store::memory().unwrap();
        s.log_load(home.path(), "R").unwrap();
        let active = json!({"seq": 1, "ts": 1, "body": "hi", "sealed": {"room": "r", "n": 1}});
        std::fs::write(cache.join("R.jsonl"), active.to_string()).unwrap();
        let config = home.path().join("config.json");
        let here = [
            None,
            Some(r#"{"channels": {"garden": {"roomId": "R"}}}"#),
            Some(r#"{"channels": {"garden": {}}}"#),
            Some(r#"{"channels": {"garden": {"roomId": ""}}}"#),
            Some("{"),
            Some("{}"),
        ];
        for here in here {
            if let Some(text) = here {
                std::fs::write(&config, text).unwrap();
            }
            assert!(!s.log_forget(home.path(), "R").unwrap(), "{here:?}");
            assert!(s.copies(home.path()).unwrap().rooms.is_empty(), "{here:?}");
            assert!(cache.join("R.jsonl").exists(), "{here:?}");
        }
        std::fs::write(&config, r#"{"channels": {}}"#).unwrap();
        let keys = crate::session::people::identity_dir(home.path(), "R");
        std::fs::create_dir_all(&keys).unwrap();
        std::fs::write(keys.join("ash.json"), "torn").unwrap();
        assert!(!s.log_forget(home.path(), "R").unwrap());
        assert!(s.copies(home.path()).unwrap().rooms.is_empty());
        std::fs::remove_file(keys.join("ash.json")).unwrap();
        assert!(s.log_forget(home.path(), "R").unwrap());
        assert_eq!(s.copies(home.path()).unwrap().rooms.len(), 1);
        std::fs::remove_file(cache.join("R.jsonl")).unwrap();
        assert!(!s.log_forget(home.path(), "R").unwrap());
        std::fs::write(cache.join("R.jsonl.aside"), [0xff]).unwrap();
        assert!(s.log_forget(home.path(), "R").unwrap());
        assert_eq!(s.copies(home.path()).unwrap().rooms.len(), 1);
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
        std::fs::write(dir.join("ash"), "7\n").unwrap();
        std::fs::write(dir.join("ash.seen"), "9\n").unwrap();
        s.position_start(home.path(), "Main", "ash", 3).unwrap();
        assert_eq!(s.cursor_read(home.path(), "Main", "ash").unwrap(), Some(3));
        assert!(s.seen_read(home.path(), "Main", "ash").unwrap().is_empty());
        let wren = s.cursor_read(home.path(), "Main", "wren").unwrap();
        assert_eq!(wren, Some(10));
    }
}
