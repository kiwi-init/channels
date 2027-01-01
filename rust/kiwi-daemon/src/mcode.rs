use crate::hooks::config;
use crate::hooks::procs::Procs;
use crate::joined_activity::Env;
use crate::loops::files;
use crate::seat_wake::pid_of;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

const LOGS: &str = "/v2/observability/logs/sessions/";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Session {
    pub id: String,
    pub data_dir: PathBuf,
}

pub struct Saved {
    pub transcript: PathBuf,
    pub workspace: String,
    pub title: Option<String>,
    pub status: String,
    pub updated_at: i64,
}

pub fn data_dir(env: &Env) -> PathBuf {
    let said = |k: &str| files::var(env, k).map(str::trim).filter(|v| !v.is_empty());
    if let Some(dir) = said("MINIMAX_DATA_DIR").or_else(|| said("MAVIS_DATA_DIR")) {
        return PathBuf::from(dir);
    }
    let folder = said("MAVIS_PROFILE")
        .filter(|p| crate::joined_activity::session_id(p))
        .map_or(".minimax".to_owned(), |p| format!(".minimax-{p}"));
    files::home_of(env).join(folder)
}

fn is_id(id: &str) -> bool {
    id.strip_prefix("mvs_").is_some_and(|hex| {
        hex.len() == 32
            && hex
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

fn session_of_log(target: &str) -> Option<Session> {
    let (data_dir, rest) = target.rsplit_once(LOGS)?;
    let (id, log) = rest.split_once('/')?;
    let run = log.strip_prefix("runtime-")?.strip_suffix(".log")?;
    (is_id(id) && !run.is_empty() && !run.contains('/')).then(|| Session {
        id: id.to_owned(),
        data_dir: PathBuf::from(data_dir),
    })
}

pub fn session_of(pid: u32) -> Option<Session> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    let mut found: Option<Session> = None;
    for fd in std::fs::read_dir(format!("/proc/{pid}/fd")).ok()?.flatten() {
        let Some(open) = std::fs::read_link(fd.path())
            .ok()
            .and_then(|t| session_of_log(&t.to_string_lossy()))
        else {
            continue;
        };
        if found.as_ref().is_some_and(|f| *f != open) {
            return None;
        }
        found = Some(open);
    }
    found
}

pub fn remembered(record: &Value) -> Option<Session> {
    let session = record.get("mcode")?;
    Some(Session {
        id: session.get("id")?.as_str()?.to_owned(),
        data_dir: PathBuf::from(session.get("dataDir")?.as_str()?),
    })
}

fn resumed(record: &Value, pid: u32, env: &Env, procs: &dyn Procs) -> Option<Session> {
    let session = remembered(record)?;
    let args = procs.args(pid)?;
    args.windows(2)
        .find(|w| w[0] == "--session" && w[1] == session.id)?;
    let title = pane_title(&session, &saved(&session)?);
    let place = |k: &str| record.get("tmux")?.get(k)?.as_str();
    let out = std::process::Command::new(files::var(env, "KIWI_TMUX").unwrap_or("tmux"))
        .args(["-u", "-S", place("socket")?, "display-message", "-p", "-t"])
        .args([place("pane")?, "#{pane_title}"])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    (out.status.success() && String::from_utf8_lossy(&out.stdout).trim() == title)
        .then_some(session)
}

pub fn pane_title(session: &Session, saved: &Saved) -> String {
    let title = saved
        .title
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty() && t.to_lowercase() != "new session");
    let label = title.map(str::to_owned).unwrap_or_else(|| {
        let folder = Path::new(&saved.workspace)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        format!("{folder} ({})", kiwi_core::js::slice_to(&session.id, 8))
    });
    format!("Ready | {label} | MCode")
}

pub fn bound(record: &Value, env: &Env, procs: &dyn Procs) -> Option<Session> {
    if record.get("hold").is_some() {
        return None;
    }
    let pid = pid_of(record)?;
    let started = record.get("started")?.as_str().filter(|s| !s.is_empty())?;
    let same = || procs.start(pid).as_deref() == Some(started);
    if !same() {
        return None;
    }
    session_of(pid)
        .or_else(|| resumed(record, pid, env, procs))
        .filter(|_| same())
}

pub fn saved(session: &Session) -> Option<Saved> {
    if !is_id(&session.id) || !session.data_dir.is_absolute() {
        return None;
    }
    let data = session.data_dir.join("v2");
    let (workspace, history, title, status, updated_at) = files::with_db(
        &data.join("sqlite").join("runtime-state.sqlite"),
        |db| {
            db.query_row(
                "SELECT workspace_dir, history_relative_dir, title, status, updated_at_ms FROM local_runtime_sessions WHERE session_id = ?1 AND archived = 0",
                [&session.id],
                |r| {
                    Ok(Some((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Option<String>>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, i64>(4)?,
                    )))
                },
            )
        },
        None,
    )?;
    let sessions = std::fs::canonicalize(data.join("sessions")).ok()?;
    let transcript = std::fs::canonicalize(sessions.join(history).join("messages.jsonl")).ok()?;
    (transcript.starts_with(&sessions) && transcript.is_file()).then_some(Saved {
        transcript,
        workspace,
        title,
        status,
        updated_at,
    })
}

pub fn remember(home: &Path, record: &Value, session: &Session) {
    if remembered(record).as_ref() == Some(session) {
        return;
    }
    let same_seat = |b: &Value| {
        b.get("hold").is_none()
            && ["alias", "as", "session", "pid", "started"]
                .iter()
                .all(|k| b.get(k) == record.get(k))
    };
    let note = json!({ "id": session.id, "dataDir": session.data_dir });
    let told = config::update(home, |cfg| {
        let bindings = cfg.get_mut("bindings").and_then(Value::as_object_mut);
        for binding in bindings.into_iter().flat_map(|b| b.values_mut()) {
            let seats = match binding {
                Value::Array(seats) => seats.as_mut_slice(),
                seat => std::slice::from_mut(seat),
            };
            for seat in seats.iter_mut().filter(|b| same_seat(b)) {
                seat["mcode"] = note.clone();
            }
        }
    });
    if let Err(why) = told {
        crate::log(format!("couldn't remember an MCode session: {why}"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "mvs_0123456789abcdef0123456789abcdef";

    #[test]
    fn a_log_names_its_session_and_data_folder() {
        let log = |id: &str, name: &str| format!("/h/.minimax{LOGS}{id}/{name}");
        assert_eq!(
            session_of_log(&log(ID, "runtime-1.log")),
            Some(Session {
                id: ID.into(),
                data_dir: "/h/.minimax".into()
            })
        );
        assert_eq!(session_of_log(&log("mvs_12", "runtime-1.log")), None);
        assert_eq!(session_of_log(&log(ID, "other.log")), None);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn an_mcode_seat_works_while_its_session_is_started_and_the_session_is_remembered() {
        use crate::hooks::procs::fake::FakeProcs;
        use crate::joined_activity::Reads;
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path().join("data");
        let logs = PathBuf::from(format!("{}{LOGS}{ID}", data.display()));
        let history = data.join("v2/sessions/h1");
        for dir in [&logs, &history, &data.join("v2/sqlite")] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let _log = std::fs::File::create(logs.join("runtime-1.log")).unwrap();
        std::fs::write(
            history.join("messages.jsonl"),
            r#"{"message":{"role":"assistant","model":"MiniMax-M3"}}"#,
        )
        .unwrap();
        let db = rusqlite::Connection::open(data.join("v2/sqlite/runtime-state.sqlite")).unwrap();
        db.execute_batch("CREATE TABLE local_runtime_sessions (session_id TEXT, workspace_dir TEXT, history_relative_dir TEXT, title TEXT, status TEXT, updated_at_ms INTEGER, archived INTEGER)").unwrap();
        db.execute(
            "INSERT INTO local_runtime_sessions VALUES (?1, '/w/app', 'h1', 'New session', 'started', 70, 0)",
            [ID],
        )
        .unwrap();
        let me = std::process::id();
        let procs = FakeProcs::default().with(me, 1, "mcode");
        let record = json!({ "alias": "main", "as": "wren", "harness": "mcode", "pid": me, "started": format!("s{me}") });
        let home = tmp.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(
            home.join("config.json"),
            json!({ "channels": {}, "bindings": { "/w": [record.clone()] } }).to_string(),
        )
        .unwrap();
        let reads = Reads::default();
        let see = |r: &Value| reads.now(&home, r, &Env::new(), &procs);
        assert_eq!(
            see(&record),
            Some(json!({ "state": "working", "model": "MiniMax-M3" }))
        );
        let kept = config::load(&home).unwrap();
        let kept = &kept["bindings"]["/w"][0]["mcode"];
        assert_eq!(kept["id"], ID);
        assert_eq!(kept["dataDir"], json!(data));
        db.execute("UPDATE local_runtime_sessions SET status = 'idle'", [])
            .unwrap();
        assert_eq!(
            see(&record),
            Some(json!({ "state": "idle", "since": 70, "model": "MiniMax-M3" }))
        );
        let mut held = record.clone();
        held["hold"] = json!({});
        assert_eq!(see(&held), None);
        let mut restarted = record;
        restarted["started"] = json!("earlier");
        assert_eq!(see(&restarted), None);
    }
}
