//! The ZCode recipe (src/loop/zcode.ts, and `recipeFor("zcode")` in recipes.ts): `zcode-cli`
//! starts with no arguments and takes its first prompt typed into its window. It keeps sessions
//! in `<KIWI_ZCODE_DIR or ~/.zcode/cli>/db/db.sqlite`; the top session in the seat's folder whose
//! user message holds the launch's nonce is ours. The seat binds to the `zcode-cli` process (the
//! launcher may wrap it), and the folder's sessions say whether it is idle. Kiwi can't wake ZCode
//! from outside, so the first prompt starts its own listener.

use super::files::{self, CLOCK_MS, Proc};
use super::recipe::{Bound, Idle, Launch, Recipe, Screen, Started};
use kiwi_core::hook_text::reach::start_listener;
use kiwi_core::loop_recipes::zcode_argv;
use kiwi_core::wake::WakeHarness;
use rusqlite::OptionalExtension;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

pub struct Zcode {
    env: BTreeMap<String, String>,
    dir: PathBuf,
}

impl Zcode {
    pub fn new(env: &BTreeMap<String, String>, dir: &Path) -> Zcode {
        Zcode {
            env: env.clone(),
            dir: dir.to_path_buf(),
        }
    }

    /// `zcodeDb`: next to ZCode's config.json (`zcodeConfigPath`).
    fn db(&self) -> PathBuf {
        let root = match files::var(&self.env, "KIWI_ZCODE_DIR") {
            Some(d) => PathBuf::from(d),
            None => files::home_of(&self.env).join(".zcode").join("cli"),
        };
        root.join("db").join("db.sqlite")
    }
}

const READY: &str = "Type a prompt";

/// `zcodeScreen`.
pub fn zcode_screen(text: &str) -> Screen {
    if text.contains(READY) {
        Screen::Ready
    } else {
        Screen::Starting
    }
}

/// `zcodeSession`.
fn zcode_session(file: &Path, cwd: &Path, nonce: &str, since: i64) -> Option<String> {
    files::with_db(
        file,
        |db| {
            db.query_row(
                "select s.id from session s
                 where s.directory = ?1 and s.time_created >= ?2 and s.parent_id is null
                   and exists (select 1 from part p join message m on m.id = p.message_id
                               where p.session_id = s.id and json_extract(m.data, '$.role') = 'user' and instr(json_extract(p.data, '$.text'), ?3) > 0)
                 order by s.time_created limit 1",
                rusqlite::params![files::real_dir(cwd), since - CLOCK_MS, nonce],
                |r| r.get::<_, String>(0),
            )
            .optional()
        },
        None,
    )
}

/// `zcodeIdle`: idle when no top session in the folder since `since` has a user message after
/// its last finished turn.
fn zcode_idle(file: &Path, cwd: &Path, since: i64) -> Idle {
    let from = since - CLOCK_MS;
    files::with_db(
        file,
        |db| {
            db.query_row(
                "with here as (
                   select s.id, (select max(t.completed_at) from turn_usage t where t.session_id = s.id) as ended
                   from session s
                   where s.directory = ?1 and s.parent_id is null and (s.time_created >= ?2 or s.time_updated >= ?3)
                 )
                 select
                   (select count(*) from here h
                    where exists (select 1 from message m
                                  where m.session_id = h.id and json_extract(m.data, '$.role') = 'user' and m.time_created > coalesce(h.ended, 0))) as busy,
                   (select max(ended) from here) as ended",
                rusqlite::params![files::real_dir(cwd), from, from],
                |r| {
                    Ok(Idle {
                        idle: r.get::<_, i64>(0)? == 0,
                        since: r.get::<_, Option<f64>>(1)?.map(|t| t as i64),
                    })
                },
            )
        },
        Idle::default(),
    )
}

/// `zcodeProcess`: the last `zcode-cli` among the launched process and its descendants.
fn zcode_process(pid: u32, procs: &[Proc]) -> Option<u32> {
    procs
        .iter()
        .filter(|p| p.pid == pid)
        .cloned()
        .chain(files::descendants_of(pid, procs))
        .filter(|p| {
            let first = p.args.split_whitespace().next().unwrap_or("");
            Path::new(first).file_name().and_then(|n| n.to_str()) == Some("zcode-cli")
        })
        .last()
        .map(|p| p.pid)
}

impl Recipe for Zcode {
    fn harness(&self) -> &'static str {
        "zcode"
    }

    fn label(&self) -> &'static str {
        "ZCode"
    }

    fn program(&self) -> &'static str {
        "zcode-cli"
    }

    fn takes_effort(&self) -> bool {
        false
    }

    fn takes_model(&self) -> bool {
        false
    }

    fn argv(&self, l: &Launch) -> Vec<String> {
        zcode_argv(l.bin)
    }

    fn first_line(&self) -> Option<String> {
        start_listener("kiwi", Some(WakeHarness::Zcode))
    }

    fn hooks(&self, home: &Path) -> Option<String> {
        files::extra_hooks_note("zcode", home, &self.env)
    }

    fn screen(&self, text: &str) -> Option<Screen> {
        Some(zcode_screen(text))
    }

    fn started(&self, pid: u32, since: i64, nonce: &str) -> Option<Started> {
        let db = self.db();
        let session = zcode_session(&db, &self.dir, nonce, since)?;
        let zpid = zcode_process(pid, &files::processes())?;
        let dir = self.dir.clone();
        Some(Started {
            id: session,
            bound: Bound {
                harness: "zcode".into(),
                session: Some(format!("zcode-pid-{zpid}")),
                pid: Some(zpid as u64),
                served: None,
            },
            idle: Box::new(move || zcode_idle(&db, &dir, since)),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn argv_and_screen_follow_the_typescript_recipe() {
        let z = Zcode::new(&BTreeMap::new(), Path::new("/w"));
        let a = z.argv(&Launch {
            bin: "/bin/zcode-cli",
            model: Some("m"),
            effort: Some("high"),
            prompt: "typed later",
        });
        assert_eq!(a, ["/bin/zcode-cli"]);
        assert_eq!(z.screen("> Type a prompt"), Some(Screen::Ready));
        assert_eq!(z.screen(""), Some(Screen::Starting));
        assert!(z.first_line().unwrap().contains("no timeout"));
    }

    #[test]
    fn the_seat_binds_to_the_zcode_cli_process() {
        let p = |pid, ppid, args: &str| Proc {
            pid,
            ppid,
            args: args.into(),
        };
        let t = [
            p(10, 1, "bash -lc zcode-cli"),
            p(11, 10, "node /opt/zcode/bin/zcode-cli"),
            p(12, 10, "/usr/local/bin/zcode-cli --x"),
            p(13, 1, "zcode-cli"),
        ];
        assert_eq!(zcode_process(10, &t), Some(12));
        assert_eq!(zcode_process(13, &t), Some(13));
        assert_eq!(zcode_process(99, &t), None);
    }

    #[test]
    fn the_session_and_its_idle_come_from_the_database() {
        let tmp = tempfile::tempdir().unwrap();
        let work = tmp.path().join("work");
        std::fs::create_dir_all(&work).unwrap();
        std::fs::create_dir_all(tmp.path().join("db")).unwrap();
        let file = tmp.path().join("db/db.sqlite");
        let db = rusqlite::Connection::open(&file).unwrap();
        db.execute_batch(
            "CREATE TABLE session (id TEXT, parent_id TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
             CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
             CREATE TABLE part (session_id TEXT, message_id TEXT, data TEXT);
             CREATE TABLE turn_usage (session_id TEXT, completed_at INTEGER);",
        )
        .unwrap();
        let dir = files::real_dir(&work);
        db.execute(
            "INSERT INTO session VALUES ('z1', NULL, ?1, 5000, 5000)",
            [&dir],
        )
        .unwrap();
        db.execute(
            "INSERT INTO message VALUES ('m1', 'z1', 5001, '{\"role\":\"user\"}')",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO part VALUES ('z1', 'm1', '{\"text\":\"go nonce-1\"}')",
            [],
        )
        .unwrap();
        assert_eq!(zcode_session(&file, &work, "nonce-2", 5000), None);
        assert_eq!(
            zcode_session(&file, &work, "nonce-1", 5000).as_deref(),
            Some("z1")
        );
        assert!(!zcode_idle(&file, &work, 5000).idle);
        db.execute("INSERT INTO turn_usage VALUES ('z1', 6000)", [])
            .unwrap();
        assert_eq!(
            zcode_idle(&file, &work, 5000),
            Idle {
                idle: true,
                since: Some(6000)
            }
        );
    }
}
