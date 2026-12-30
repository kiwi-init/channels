//! The MiMoCode recipe (src/loop/mimo.ts, and `recipeFor("mimo")` in recipes.ts): MiMoCode takes
//! its first prompt with `--prompt` and keeps sessions in a SQLite database
//! (`<data>/mimocode/mimocode.db`); the top session in the seat's folder with a part holding the
//! launch's nonce is ours, and its main agent's last message says whether it is idle. It stops
//! on SIGINT.

use super::files::{self, CLOCK_MS};
use super::recipe::{Bound, Idle, Launch, Recipe, Started};
use kiwi_core::loop_recipes::mimo_argv;
use kiwi_harness::process::Sig;
use rusqlite::OptionalExtension;
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

pub struct Mimo {
    env: BTreeMap<String, String>,
    dir: PathBuf,
}

impl Mimo {
    pub fn new(env: &BTreeMap<String, String>, dir: &Path) -> Mimo {
        Mimo {
            env: env.clone(),
            dir: dir.to_path_buf(),
        }
    }
}

#[derive(Clone, Copy)]
enum Kind {
    Data,
    State,
}

/// `mimoRoot`.
fn mimo_root(kind: Kind, env: &BTreeMap<String, String>) -> PathBuf {
    let name = match kind {
        Kind::Data => "data",
        Kind::State => "state",
    };
    if let Some(h) = files::var(env, "MIMOCODE_HOME").filter(|h| Path::new(h).is_absolute()) {
        return Path::new(h).join(name);
    }
    let xdg = match kind {
        Kind::Data => files::var(env, "XDG_DATA_HOME"),
        Kind::State => files::var(env, "XDG_STATE_HOME"),
    };
    let base = match xdg {
        Some(x) => PathBuf::from(x),
        None => files::home_of(env).join(".local").join(match kind {
            Kind::Data => "share",
            Kind::State => "state",
        }),
    };
    base.join("mimocode")
}

/// `mimoChosenModel`: the model MiMoCode itself last chose, as `provider/model`.
fn mimo_chosen_model(env: &BTreeMap<String, String>) -> Option<String> {
    let text = std::fs::read_to_string(mimo_root(Kind::State, env).join("model.json")).ok()?;
    let r: Value = serde_json::from_str(&text).ok()?;
    let first = r.get("recent")?.as_array()?.first()?;
    let provider = first.get("providerID")?.as_str()?;
    let model = first.get("modelID")?.as_str()?;
    Some(format!("{provider}/{model}"))
}

pub(crate) fn db_of(env: &BTreeMap<String, String>) -> PathBuf {
    mimo_root(Kind::Data, env).join("mimocode.db")
}

/// `mimoSession`.
fn mimo_session(
    env: &BTreeMap<String, String>,
    cwd: &Path,
    nonce: &str,
    since: i64,
) -> Option<String> {
    files::with_db(
        &db_of(env),
        |db| {
            db.query_row(
                "SELECT s.id AS id FROM session s WHERE s.parent_id IS NULL AND s.directory = ?1 AND s.time_created >= ?2 AND EXISTS (SELECT 1 FROM part p WHERE p.session_id = s.id AND instr(p.data, ?3) > 0) ORDER BY s.time_created LIMIT 1",
                rusqlite::params![files::real_dir(cwd), since - CLOCK_MS, nonce],
                |r| r.get::<_, String>(0),
            )
            .optional()
        },
        None,
    )
}

/// `mimoIdle`: idle once the main agent's last message is an answer that completed.
fn mimo_idle(env: &BTreeMap<String, String>, session: &str) -> Idle {
    let data = files::with_db(
        &db_of(env),
        |db| {
            db.query_row(
                "SELECT data FROM message WHERE session_id = ?1 AND agent_id = 'main' ORDER BY time_created DESC LIMIT 1",
                [session],
                |r| r.get::<_, Option<String>>(0),
            )
            .optional()
            .map(Option::flatten)
        },
        None,
    );
    let done = data
        .and_then(|d| serde_json::from_str::<Value>(&d).ok())
        .filter(|m| m.get("role").and_then(Value::as_str) == Some("assistant"))
        .and_then(|m| m.get("time")?.get("completed")?.as_f64());
    match done {
        Some(t) => Idle {
            idle: true,
            since: Some(t as i64),
        },
        None => Idle::default(),
    }
}

impl Recipe for Mimo {
    fn harness(&self) -> &'static str {
        "mimo"
    }

    fn label(&self) -> &'static str {
        "MiMoCode"
    }

    fn program(&self) -> &'static str {
        "mimo"
    }

    fn takes_effort(&self) -> bool {
        false
    }

    fn takes_model(&self) -> bool {
        true
    }

    fn argv(&self, l: &Launch) -> Vec<String> {
        let chosen = l
            .model
            .map(str::to_string)
            .or_else(|| mimo_chosen_model(&self.env));
        mimo_argv(l.bin, chosen.as_deref(), None, l.prompt)
    }

    fn stop_signal(&self) -> Sig {
        Sig::Int
    }

    fn hooks(&self, home: &Path) -> Option<String> {
        files::extra_hooks_note("mimo", home, &self.env)
    }

    fn started(&self, pid: u32, since: i64, nonce: &str) -> Option<Started> {
        let session = mimo_session(&self.env, &self.dir, nonce, since)?;
        let (env, id) = (self.env.clone(), session.clone());
        Some(Started {
            id: session.clone(),
            bound: Bound {
                harness: "mimo".into(),
                session: Some(session),
                pid: Some(pid as u64),
                served: None,
            },
            idle: Box::new(move || mimo_idle(&env, &id)),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env_at(root: &Path) -> BTreeMap<String, String> {
        [(
            "MIMOCODE_HOME".to_string(),
            root.to_string_lossy().into_owned(),
        )]
        .into()
    }

    #[test]
    fn argv_takes_the_model_mimo_chose() {
        let tmp = tempfile::tempdir().unwrap();
        let m = Mimo::new(&env_at(tmp.path()), Path::new("/w"));
        let launch = |model| Launch {
            bin: "/bin/mimo",
            model,
            effort: None,
            prompt: "do T5",
        };
        assert_eq!(m.argv(&launch(None)), ["/bin/mimo", "--prompt", "do T5"]);
        std::fs::create_dir_all(tmp.path().join("state")).unwrap();
        std::fs::write(
            tmp.path().join("state/model.json"),
            r#"{"recent":[{"providerID":"xm","modelID":"m1"}]}"#,
        )
        .unwrap();
        assert_eq!(
            m.argv(&launch(None)),
            ["/bin/mimo", "-m", "xm/m1", "--prompt", "do T5"]
        );
        assert_eq!(
            m.argv(&launch(Some("a/b"))),
            ["/bin/mimo", "-m", "a/b", "--prompt", "do T5"]
        );
        assert_eq!(m.stop_signal(), Sig::Int);
    }

    #[test]
    fn the_session_and_its_idle_come_from_the_database() {
        let tmp = tempfile::tempdir().unwrap();
        let work = tmp.path().join("work");
        std::fs::create_dir_all(tmp.path().join("data")).unwrap();
        std::fs::create_dir_all(&work).unwrap();
        let db = rusqlite::Connection::open(tmp.path().join("data/mimocode.db")).unwrap();
        db.execute_batch(
            "CREATE TABLE session (id TEXT, parent_id TEXT, directory TEXT, time_created INTEGER);
             CREATE TABLE part (session_id TEXT, data TEXT);
             CREATE TABLE message (session_id TEXT, agent_id TEXT, time_created INTEGER, data TEXT);",
        )
        .unwrap();
        let dir = files::real_dir(&work);
        db.execute("INSERT INTO session VALUES ('s1', NULL, ?1, 100)", [&dir])
            .unwrap();
        db.execute("INSERT INTO part VALUES ('s1', 'hi nonce-1')", [])
            .unwrap();
        db.execute(
            "INSERT INTO message VALUES ('s1', 'main', 1, '{\"role\":\"user\"}')",
            [],
        )
        .unwrap();
        let m = Mimo::new(&env_at(tmp.path()), &work);
        assert!(m.started(5, 100, "nonce-2").is_none());
        let s = m.started(5, 100, "nonce-1").unwrap();
        assert_eq!(s.id, "s1");
        assert_eq!((s.idle)(), Idle::default());
        db.execute(
            "INSERT INTO message VALUES ('s1', 'main', 2, '{\"role\":\"assistant\",\"time\":{\"completed\":77}}')",
            [],
        )
        .unwrap();
        assert_eq!(
            (s.idle)(),
            Idle {
                idle: true,
                since: Some(77)
            }
        );
    }
}
