use crate::store::{Result, Store, now_ms};
use rusqlite::{Connection, OptionalExtension, Row, TransactionBehavior, params};
use serde_json::{Value, json};

const FINISHED_KEPT: i64 = 200;

#[derive(Clone, Debug)]
pub struct Said {
    pub n: i64,
    pub room: String,
    pub by: String,
    pub id: String,
    pub channel: String,
    pub agent: String,
    pub payload: Value,
    pub at: i64,
    pub state: String,
    pub why: Option<String>,
    pub given: Option<i64>,
    pub reply: Option<String>,
    pub copy: Copied,
    pub heard: bool,
}

#[derive(Clone, Debug, Default)]
pub struct Copied {
    pub state: String,
    pub seq: Option<i64>,
    pub why: Option<String>,
    pub tried_head: Option<i64>,
    pub tried_at: Option<i64>,
}

#[derive(Clone, Debug)]
pub struct Reply {
    pub id: String,
    pub channel: String,
    pub agent: String,
    pub body: String,
    pub at: i64,
    pub copy: Copied,
}

#[cfg(all(test, unix))]
impl Said {
    pub(crate) fn for_test(n: i64, id: &str, payload: Value) -> Said {
        Said {
            n,
            room: "ROOM".into(),
            by: String::new(),
            id: id.into(),
            channel: "ch".into(),
            agent: "bee".into(),
            payload,
            at: 1,
            state: "due".into(),
            why: None,
            given: None,
            reply: None,
            copy: Copied {
                state: "own".into(),
                seq: None,
                why: None,
                tried_head: None,
                tried_at: None,
            },
            heard: false,
        }
    }
}

pub struct New<'a> {
    pub room: &'a str,
    pub by: &'a str,
    pub channel: &'a str,
    pub agent: &'a str,
    pub payload: &'a Value,
}

/// A due scheduled task's words, kept before its run is claimed.
pub struct Scheduled<'a> {
    pub room: &'a str,
    pub by: &'a str,
    pub channel: &'a str,
    pub agent: &'a str,
    pub id: &'a str,
    pub claim: &'a str,
    pub words: &'a str,
    pub due: i64,
}

pub enum Out {
    Said(Said),
    Reply(Reply, Vec<Said>),
}

const SAID: &str = "n, room, by_pk, id, channel, agent, payload, at, state, why, given, reply, copy, seq, copy_why, tried_head, tried_at, out IS NULL AND seq IS NOT NULL";
const REPLY: &str = "id, channel, agent, body, at, copy, seq, copy_why, tried_head, tried_at";

fn copied(r: &Row, from: usize) -> Result<Copied> {
    Ok(Copied {
        state: r.get(from)?,
        seq: r.get(from + 1)?,
        why: r.get(from + 2)?,
        tried_head: r.get(from + 3)?,
        tried_at: r.get(from + 4)?,
    })
}

fn said(r: &Row) -> Result<Said> {
    let payload: String = r.get(6)?;
    Ok(Said {
        n: r.get(0)?,
        room: r.get(1)?,
        by: r.get(2)?,
        id: r.get(3)?,
        channel: r.get(4)?,
        agent: r.get(5)?,
        payload: serde_json::from_str(&payload).unwrap_or(Value::Null),
        at: r.get(7)?,
        state: r.get(8)?,
        why: r.get(9)?,
        given: r.get(10)?,
        reply: r.get(11)?,
        copy: copied(r, 12)?,
        heard: r.get(17)?,
    })
}

fn reply(r: &Row) -> Result<Reply> {
    Ok(Reply {
        id: r.get(0)?,
        channel: r.get(1)?,
        agent: r.get(2)?,
        body: r.get(3)?,
        at: r.get(4)?,
        copy: copied(r, 5)?,
    })
}

fn rows(db: &Connection, filter: &str, p: impl rusqlite::Params) -> Result<Vec<Said>> {
    let mut st = db.prepare_cached(&format!("SELECT {SAID} FROM said WHERE {filter}"))?;
    st.query_map(p, said)?.collect()
}

fn next_out(db: &Connection) -> Result<i64> {
    db.query_row(
        "SELECT 1 + MAX((SELECT COALESCE(MAX(out), 0) FROM said), (SELECT COALESCE(MAX(out), 0) FROM said_replies))",
        [],
        |r| r.get(0),
    )
}

pub(crate) fn forget(db: &Connection, room: &str) -> Result<()> {
    db.execute(
        "DELETE FROM said_images WHERE n IN (SELECT n FROM said WHERE room = ?1)",
        [room],
    )?;
    db.execute(
        "DELETE FROM said_posts WHERE (channel, agent) IN (SELECT channel, agent FROM said WHERE room = ?1)",
        [room],
    )?;
    db.execute("DELETE FROM said WHERE room = ?1", [room])?;
    db.execute("DELETE FROM said_replies WHERE room = ?1", [room])?;
    Ok(())
}

impl Store {
    fn surely<T>(&self, f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        self.with(|db| {
            db.execute_batch("PRAGMA synchronous = FULL;")?;
            let done = (|| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let got = f(&tx)?;
                tx.commit()?;
                Ok(got)
            })();
            db.execute_batch("PRAGMA synchronous = NORMAL;")?;
            done
        })
    }

    pub fn said_find(&self, room: &str, by: &str, id: &str) -> Result<Option<Said>> {
        self.with(|db| {
            let found = rows(db, "room = ?1 AND by_pk = ?2 AND id = ?3", [room, by, id])?;
            Ok(found.into_iter().next())
        })
    }

    pub fn said_keep(&self, new: &New, sealed: &[(String, Vec<u8>)]) -> Result<Said> {
        let id = new.payload["id"].as_str().unwrap_or_default();
        self.surely(|db| {
            let added = db.execute(
                "INSERT OR IGNORE INTO said (room, by_pk, id, channel, agent, payload, at, state, copy)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'waiting', 'none')",
                params![new.room, new.by, id, new.channel, new.agent, new.payload.to_string(), now_ms()],
            )?;
            let kept = rows(db, "room = ?1 AND by_pk = ?2 AND id = ?3", [new.room, new.by, id])?
                .into_iter()
                .next()
                .ok_or(rusqlite::Error::QueryReturnedNoRows)?;
            if added > 0 {
                for (blob, data) in sealed {
                    db.execute(
                        "INSERT OR IGNORE INTO said_images (n, blob, data) VALUES (?1, ?2, ?3)",
                        params![kept.n, blob, data],
                    )?;
                }
            }
            Ok(kept)
        })
    }

    pub fn said_heard(&self, new: &New, seq: i64) -> Result<Option<i64>> {
        let id = new.payload["id"].as_str().unwrap_or_default();
        self.surely(|db| {
            let added = db.execute(
                "INSERT OR IGNORE INTO said (room, by_pk, id, channel, agent, payload, at, state, given, copy, seq)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'given', ?7, 'published', ?8)",
                params![new.room, new.by, id, new.channel, new.agent, new.payload.to_string(), now_ms(), seq],
            )?;
            Ok((added > 0).then(|| db.last_insert_rowid()))
        })
    }

    pub fn said_images(&self, n: i64) -> Result<Vec<(String, Vec<u8>)>> {
        self.with(|db| {
            let mut st = db.prepare_cached("SELECT blob, data FROM said_images WHERE n = ?1")?;
            st.query_map([n], |r| Ok((r.get(0)?, r.get(1)?)))?.collect()
        })
    }

    pub fn scheduled(&self, channel: &str, agent: &str) -> Result<Vec<Said>> {
        self.with(|db| {
            rows(
                db,
                "channel = ?1 AND agent = ?2 AND state = 'planned' ORDER BY n",
                [channel, agent],
            )
        })
    }

    pub fn scheduled_keep(&self, new: &Scheduled) -> Result<Said> {
        self.surely(|db| {
            let had = |db: &Connection| {
                let found = rows(db, "room = ?1 AND id = ?2", [new.room, new.id])?;
                Ok::<_, rusqlite::Error>(found.into_iter().next())
            };
            db.execute(
                "DELETE FROM said WHERE room = ?1 AND id = ?2 AND state = 'planned' AND (channel <> ?3 OR agent <> ?4)",
                [new.room, new.id, new.channel, new.agent],
            )?;
            if let Some(kept) = had(db)? {
                return Ok(kept);
            }
            let payload = json!({ "id": new.id, "body": new.words, "claim": new.claim, "due": new.due });
            db.execute(
                "INSERT INTO said (room, by_pk, id, channel, agent, payload, at, state, copy)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'planned', 'own')",
                params![
                    new.room,
                    new.by,
                    new.id,
                    new.channel,
                    new.agent,
                    payload.to_string(),
                    now_ms()
                ],
            )?;
            had(db)?.ok_or(rusqlite::Error::QueryReturnedNoRows)
        })
    }

    pub fn scheduled_counts(&self, n: i64) -> Result<()> {
        self.said_set(n, "planned", "waiting", None)
    }

    /// Like `scheduled_counts`, for a session Kiwi doesn't run: one of its hooks takes them.
    pub fn scheduled_waits(&self, n: i64) -> Result<()> {
        self.said_set(n, "planned", "due", None)
    }

    pub fn words_due(&self, room: &str, agent: &str) -> Result<Vec<Said>> {
        self.with(|db| {
            let due = "room = ?1 AND agent = ?2 AND state = 'due' ORDER BY n";
            rows(db, due, [room, agent])
        })
    }

    /// The seats with words of a scheduled task that wait for a claim or for a session.
    pub fn scheduled_seats(&self) -> Result<Vec<(String, String)>> {
        self.with(|db| {
            let mut st = db.prepare_cached(
                "SELECT DISTINCT channel, agent FROM said WHERE state IN ('planned', 'due')",
            )?;
            st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect()
        })
    }

    pub fn scheduled_drop(&self, n: i64) -> Result<()> {
        self.surely(|db| {
            db.execute("DELETE FROM said WHERE n = ?1 AND state = 'planned'", [n])
                .map(|_| ())
        })
    }

    pub fn said_take(&self, n: i64) -> Result<bool> {
        self.surely(|db| {
            let out = next_out(db)?;
            let took = db.execute(
                "UPDATE said SET state = 'given', why = NULL, given = ?2,
                   out = CASE WHEN copy = 'none' THEN ?3 ELSE out END,
                   copy = CASE copy WHEN 'none' THEN 'waiting' ELSE copy END
                 WHERE n = ?1 AND state IN ('waiting', 'lost')",
                params![n, now_ms(), out],
            )?;
            Ok(took > 0)
        })
    }

    pub fn said_withdraw(&self, n: i64) -> Result<bool> {
        self.surely(|db| {
            let took = db.execute(
                "UPDATE said SET state = 'withdrawn', why = NULL
                 WHERE n = ?1 AND state = 'waiting' AND out IS NULL",
                [n],
            )?;
            if took > 0 {
                db.execute("DELETE FROM said_images WHERE n = ?1", [n])?;
            }
            Ok(took > 0)
        })
    }

    pub fn said_in(&self, channel: &str, agent: &str, states: &[&str]) -> Result<Vec<Said>> {
        self.with(|db| {
            let open = rows(
                db,
                "channel = ?1 AND agent = ?2 AND state NOT IN ('answered', 'failed', 'withdrawn') ORDER BY n",
                [channel, agent],
            )?;
            Ok(open
                .into_iter()
                .filter(|s| states.contains(&s.state.as_str()))
                .collect())
        })
    }

    pub fn said_move(
        &self,
        channel: &str,
        agent: &str,
        from: &[&str],
        to: &str,
        why: Option<&str>,
    ) -> Result<()> {
        for s in self.said_in(channel, agent, from)? {
            self.said_set(s.n, &s.state, to, why)?;
        }
        Ok(())
    }

    pub fn said_set(&self, n: i64, from: &str, to: &str, why: Option<&str>) -> Result<()> {
        self.surely(|db| {
            db.execute(
                "UPDATE said SET state = ?3, why = ?4 WHERE n = ?1 AND state = ?2",
                params![n, from, to, why],
            )?;
            Ok(())
        })
    }

    pub fn said_lost(&self) -> Result<()> {
        self.surely(|db| {
            db.execute("UPDATE said SET state = 'lost' WHERE state = 'given'", [])?;
            db.execute("DELETE FROM said_posts", [])?;
            Ok(())
        })
    }

    pub fn said_posted(
        &self,
        channel: &str,
        agent: &str,
        seq: i64,
        id: &str,
        body: &str,
    ) -> Result<()> {
        self.with(|db| {
            db.execute(
                "INSERT OR IGNORE INTO said_posts (channel, agent, seq, id, body, at)
                 SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE EXISTS
                   (SELECT 1 FROM said WHERE channel = ?1 AND agent = ?2 AND state = 'given')",
                params![channel, agent, seq, id, body, now_ms()],
            )?;
            Ok(())
        })
    }

    pub fn said_answer(
        &self,
        channel: &str,
        agent: &str,
        ns: &[i64],
        text: &str,
        id: &str,
    ) -> Result<()> {
        self.surely(|db| {
            let post = db
                .query_row(
                    "SELECT id, body, at, seq FROM said_posts WHERE channel = ?1 AND agent = ?2 ORDER BY seq DESC LIMIT 1",
                    [channel, agent],
                    |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, i64>(2)?,
                            r.get::<_, i64>(3)?,
                        ))
                    },
                )
                .optional()?;
            db.execute(
                "DELETE FROM said_posts WHERE channel = ?1 AND agent = ?2",
                [channel, agent],
            )?;
            let open = rows(
                db,
                "channel = ?1 AND agent = ?2 AND state = 'given' ORDER BY n",
                [channel, agent],
            )?;
            let mine: Vec<Said> = open
                .into_iter()
                .filter(|s| ns.contains(&s.n))
                .collect();
            let Some(first) = mine.first() else {
                return Ok(());
            };
            let reply = match (&post, text.trim().is_empty()) {
                (Some((id, body, at, seq)), _) => {
                    db.execute(
                        "INSERT OR IGNORE INTO said_replies (id, room, channel, agent, body, at, copy, seq)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'published', ?7)",
                        params![id, first.room, channel, agent, body, at, seq],
                    )?;
                    Some(id.as_str())
                }
                (None, true) => None,
                (None, false) => {
                    db.execute(
                        "INSERT INTO said_replies (id, room, channel, agent, body, at, out, copy)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'waiting')",
                        params![id, first.room, channel, agent, text.trim(), now_ms(), next_out(db)?],
                    )?;
                    Some(id)
                }
            };
            for s in &mine {
                db.execute(
                    "UPDATE said SET state = 'answered', why = ?2, reply = ?3 WHERE n = ?1",
                    params![s.n, reply.is_none().then_some("its turn ended without a word"), reply],
                )?;
            }
            Ok(())
        })
    }

    pub fn said_no_posts(&self, channel: &str, agent: &str) -> Result<()> {
        self.with(|db| {
            db.execute(
                "DELETE FROM said_posts WHERE channel = ?1 AND agent = ?2",
                [channel, agent],
            )?;
            Ok(())
        })
    }

    pub fn said_busy(&self) -> Result<Vec<(String, String)>> {
        self.with(|db| {
            let mut st = db.prepare_cached(
                "SELECT channel, agent FROM said WHERE state NOT IN ('planned', 'due', 'answered', 'failed', 'withdrawn') OR copy = 'waiting'
                 UNION SELECT channel, agent FROM said_replies WHERE copy = 'waiting'",
            )?;
            st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect()
        })
    }

    pub fn said_next_out(&self, channel: &str, agent: &str) -> Result<Option<Out>> {
        self.with(|db| {
            let mine = [channel, agent];
            let message = db
                .query_row(
                    "SELECT out, n FROM said WHERE channel = ?1 AND agent = ?2 AND copy = 'waiting' AND out IS NOT NULL ORDER BY out LIMIT 1",
                    mine,
                    |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
                )
                .optional()?;
            let answer = db
                .query_row(
                    "SELECT out, id FROM said_replies WHERE channel = ?1 AND agent = ?2 AND copy = 'waiting' ORDER BY out LIMIT 1",
                    mine,
                    |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
                )
                .optional()?;
            match (message, answer) {
                (Some((at, n)), other) if other.as_ref().is_none_or(|(o, _)| at < *o) => {
                    Ok(rows(db, "n = ?1", [n])?.into_iter().next().map(Out::Said))
                }
                (_, Some((_, id))) => {
                    let got = db.query_row(
                        &format!("SELECT {REPLY} FROM said_replies WHERE id = ?1"),
                        [&id],
                        reply,
                    )?;
                    let to = rows(db, "reply = ?1 ORDER BY n", [&id])?;
                    Ok(Some(Out::Reply(got, to)))
                }
                _ => Ok(None),
            }
        })
    }

    pub fn said_tried(&self, of: &Out, head: i64) -> Result<()> {
        self.surely(|db| {
            match of {
                Out::Said(s) => db.execute(
                    "UPDATE said SET tried_head = ?2, tried_at = ?3 WHERE n = ?1",
                    params![s.n, head, now_ms()],
                )?,
                Out::Reply(r, _) => db.execute(
                    "UPDATE said_replies SET tried_head = ?2, tried_at = ?3 WHERE id = ?1",
                    params![r.id, head, now_ms()],
                )?,
            };
            Ok(())
        })
    }

    pub fn said_copied(
        &self,
        of: &Out,
        state: &str,
        seq: Option<i64>,
        why: Option<&str>,
    ) -> Result<()> {
        self.surely(|db| {
            match of {
                Out::Said(s) => {
                    db.execute(
                        "UPDATE said SET copy = ?2, seq = ?3, copy_why = ?4 WHERE n = ?1",
                        params![s.n, state, seq, why],
                    )?;
                }
                Out::Reply(r, _) => {
                    db.execute(
                        "UPDATE said_replies SET copy = ?2, seq = ?3, copy_why = ?4 WHERE id = ?1",
                        params![r.id, state, seq, why],
                    )?;
                }
            }
            Ok(())
        })?;
        self.said_trim()
    }

    fn said_trim(&self) -> Result<()> {
        self.with(|db| {
            let tx = db.transaction()?;
            let over = "state IN ('answered', 'failed', 'withdrawn') AND copy <> 'waiting'";
            tx.execute(
                &format!("DELETE FROM said_images WHERE n IN (SELECT n FROM said WHERE {over})"),
                [],
            )?;
            let open = "NOT EXISTS (SELECT 1 FROM said_replies r WHERE r.id = said.reply AND r.copy = 'waiting')";
            tx.execute(
                &format!(
                    "DELETE FROM said WHERE {over} AND {open} AND n <= (SELECT MAX(n) FROM said) - {}",
                    FINISHED_KEPT * 10
                ),
                [],
            )?;
            tx.execute(
                "DELETE FROM said_replies WHERE copy <> 'waiting' AND NOT EXISTS (SELECT 1 FROM said WHERE said.reply = said_replies.id)",
                [],
            )?;
            tx.commit()
        })
    }

    pub fn said_read(&self, room: &str, by: &str) -> Result<Vec<Value>> {
        self.with(|db| {
            let over = "state IN ('answered', 'failed', 'withdrawn') AND copy <> 'waiting'";
            let all = rows(
                db,
                &format!(
                    "room = ?1 AND by_pk = ?2 AND copy <> 'own' AND (NOT ({over})
                       OR reply IN (SELECT id FROM said_replies WHERE copy = 'waiting')
                       OR n IN (SELECT n FROM said WHERE room = ?1 AND by_pk = ?2 AND copy <> 'own' AND {over} ORDER BY n DESC LIMIT {FINISHED_KEPT}))
                     ORDER BY n"
                ),
                [room, by],
            )?;
            all.iter().map(|s| shown(db, s)).collect()
        })
    }

    pub fn said_shown(&self, s: &Said) -> Result<Value> {
        self.with(|db| shown(db, s))
    }

    pub fn said_marks(&self, channel: &str, agent: &str) -> Result<Vec<Mark>> {
        self.with(|db| {
            let given = rows(
                db,
                "channel = ?1 AND agent = ?2 AND given IS NOT NULL ORDER BY n DESC LIMIT 400",
                [channel, agent],
            )?;
            let mut out: Vec<Mark> = Vec::new();
            for s in given {
                out.push(Mark {
                    at: s.given.unwrap_or(s.at),
                    text: super::words(&s),
                    prompt: true,
                    id: s.id,
                });
                let reply = s.reply;
                let Some(reply) = reply.filter(|r| !out.iter().any(|m| m.id == *r)) else {
                    continue;
                };
                let said = db
                    .query_row(
                        "SELECT body, at FROM said_replies WHERE id = ?1 AND out IS NOT NULL",
                        [&reply],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?;
                if let Some((text, at)) = said {
                    out.push(Mark {
                        id: reply,
                        at,
                        text,
                        prompt: false,
                    });
                }
            }
            Ok(out)
        })
    }
}

#[derive(Clone, Debug)]
pub struct Mark {
    pub id: String,
    pub at: i64,
    pub text: String,
    pub prompt: bool,
}

fn copy_of(c: &Copied) -> Value {
    let mut v = json!({ "state": c.state });
    if let Some(seq) = c.seq {
        v["seq"] = json!(seq);
    }
    if let Some(why) = &c.why {
        v["why"] = json!(why);
    }
    v
}

fn shown(db: &Connection, s: &Said) -> Result<Value> {
    let state = match s.state.as_str() {
        "lost" => "given",
        other => other,
    };
    let mut session = json!({ "state": state });
    if let Some(why) = &s.why {
        session["why"] = json!(why);
    }
    let reply = match &s.reply {
        None => Value::Null,
        Some(id) => {
            let r = db.query_row(
                &format!("SELECT {REPLY} FROM said_replies WHERE id = ?1"),
                [id],
                reply,
            )?;
            let mut st = db
                .prepare_cached("SELECT id FROM said WHERE reply = ?1 AND by_pk = ?2 ORDER BY n")?;
            let answers: Vec<String> = st
                .query_map([id, &s.by], |r| r.get(0))?
                .collect::<Result<_>>()?;
            json!({ "id": r.id, "body": r.body, "at": r.at, "answers": answers, "copy": copy_of(&r.copy) })
        }
    };
    Ok(json!({
        "id": s.id, "at": s.at, "payload": s.payload,
        "session": session, "copy": copy_of(&s.copy), "reply": reply,
    }))
}
