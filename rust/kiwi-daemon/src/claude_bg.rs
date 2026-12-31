//! Claude Code's background sessions (`claude --bg`): port of src/daemon/claude-bg.ts. One that
//! sits idle for an hour is put to sleep by Claude Code's supervisor: its process ends, and Kiwi's
//! listening hook with it, but `claude --resume <id> --bg` still wakes it.

use crate::codex_queue::{World, off_thread, ran_why};
use crate::harness_path::HarnessPath;
use crate::hooks::procs::{Env, Procs};
use crate::wake_pane::{Next, Typed, Untyped, untyped};
use kiwi_harness::Quiet;
use serde_json::Value;
use std::collections::BTreeMap;
use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

const LIST_WAIT: Duration = Duration::from_secs(15);
const KEEP: Duration = Duration::from_secs(30);
const KNOWN: Duration = Duration::from_secs(300);

/// How new Claude Code's list has to be.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Look {
    /// At most 30 s old. Reads it here when it is older, so never call this where a wait shows.
    Now,
    /// The last one read, whatever its age. One older than 5 minutes is read again on the side.
    Known,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Session {
    session: String,
    cwd: String,
    live: bool,
}

fn read(text: &str) -> Option<Vec<Session>> {
    let Ok(Value::Array(rows)) = serde_json::from_str(text) else {
        return None;
    };
    let said = |r: &Value, k: &str| {
        r.get(k)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    };
    let list = rows
        .iter()
        .filter(|r| r.get("kind").and_then(Value::as_str) == Some("background"))
        .filter_map(|r| {
            Some(Session {
                session: said(r, "sessionId")?,
                cwd: said(r, "cwd")?,
                live: r.get("pid").is_some_and(Value::is_number),
            })
        })
        .collect();
    Some(list)
}

fn asleep_in<'a>(list: &'a [Session], session: &str) -> Option<&'a Session> {
    let mut mine = list.iter().filter(|s| s.session == session);
    let first = mine.next()?;
    (!first.live && mine.all(|s| !s.live)).then_some(first)
}

fn printed(exe: &str) -> Option<String> {
    let until = Instant::now() + LIST_WAIT;
    let mut child = Command::new(exe)
        .quiet()
        .args(["agents", "--json", "--all"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut out = child.stdout.take()?;
    let (tell, told) = mpsc::channel();
    std::thread::spawn(move || {
        let mut text = String::new();
        let _ = tell.send(out.read_to_string(&mut text).ok().map(|_| text));
    });
    let text = told.recv_timeout(LIST_WAIT).ok().flatten();
    while text.is_some() && Instant::now() < until {
        match child.try_wait() {
            Ok(Some(status)) => return text.filter(|_| status.success()),
            Ok(None) => std::thread::sleep(Duration::from_millis(5)),
            Err(_) => break,
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    None
}

/// The bare name is npm's shell script there, which Windows can't start.
#[cfg(windows)]
fn claude(_env: &Env) -> Option<String> {
    let mut dirs: Vec<PathBuf> = HarnessPath::here()
        .dirs(None)
        .into_iter()
        .map(PathBuf::from)
        .collect();
    if let Some(home) = std::env::var_os("USERPROFILE") {
        dirs.push(PathBuf::from(home).join(".local").join("bin"));
    }
    dirs.iter()
        .flat_map(|d| ["claude.exe", "claude.cmd"].map(|name| d.join(name)))
        .find(|p| p.is_file())
        .map(|p| p.to_string_lossy().into_owned())
}

#[cfg(not(windows))]
fn claude(env: &Env) -> Option<String> {
    crate::hooks::seats::on_path(env, "claude").or_else(|| {
        let found = HarnessPath::here().find(kiwi_harness::HarnessKind::Claude, None)?;
        Some(found.to_string_lossy().into_owned())
    })
}

#[derive(Clone)]
struct Kept {
    at: Instant,
    list: Arc<Vec<Session>>,
    failed: bool,
}

static KEPT: Mutex<BTreeMap<String, Kept>> = Mutex::new(BTreeMap::new());
static ONE_READ: Mutex<()> = Mutex::new(());
static READING: AtomicBool = AtomicBool::new(false);

/// Claude Code's list as it is now. None when it couldn't be read: that says nothing about any
/// session, so the list read before stays the known one.
fn fresh(exe: &str) -> Option<Arc<Vec<Session>>> {
    let list = printed(exe).and_then(|t| read(&t)).map(Arc::new);
    if let Ok(mut kept) = KEPT.lock() {
        let before = kept.get(exe).map(|k| k.list.clone());
        let now = Kept {
            at: Instant::now(),
            list: list.clone().or(before).unwrap_or_default(),
            failed: list.is_none(),
        };
        kept.insert(exe.to_owned(), now);
    }
    list
}

fn kept(exe: &str, within: Option<Duration>) -> Option<Kept> {
    let kept = KEPT.lock().ok()?;
    let k = kept.get(exe)?;
    within.is_none_or(|w| k.at.elapsed() < w).then(|| k.clone())
}

fn sessions(exe: &str, look: Look) -> Arc<Vec<Session>> {
    if look == Look::Now {
        if let Some(k) = kept(exe, Some(KEEP)) {
            return k.list;
        }
        let _one = ONE_READ.lock();
        return match kept(exe, Some(KEEP)) {
            Some(k) => k.list,
            None => fresh(exe).unwrap_or_default(),
        };
    }
    let last = kept(exe, None);
    let old = last
        .as_ref()
        .is_none_or(|k| k.at.elapsed() >= if k.failed { KEEP } else { KNOWN });
    if old && !READING.swap(true, Ordering::AcqRel) {
        let exe = exe.to_owned();
        std::thread::spawn(move || {
            fresh(&exe);
            READING.store(false, Ordering::Release);
        });
    }
    last.map(|k| k.list).unwrap_or_default()
}

/// Whether a seat's record names a Claude Code background session that is asleep on this computer.
/// One whose own process still runs, or whose seat is held, is never taken as asleep.
pub(crate) fn asleep(
    record: &Value,
    look: Look,
    env: &impl Fn() -> Env,
    procs: &dyn Procs,
) -> bool {
    let said = |k: &str| {
        record
            .get(k)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
    };
    let Some(session) = said("session").filter(|_| said("harness") == Some("claude")) else {
        return false;
    };
    if record.get("hold").is_some()
        || (said("started").is_some() && crate::seat_wake::record_runs(record, procs))
    {
        return false;
    }
    claude(&env()).is_some_and(|exe| asleep_in(&sessions(&exe, look), session).is_some())
}

const RUNNING: &str = "its background session is running again, so its own hooks take the message";

fn resumable(env: &Env, session: &str) -> Result<(String, PathBuf), Untyped> {
    let no = |why: &str, retry: bool| Untyped {
        why: why.into(),
        next: if retry { Next::Again } else { Next::GiveUp },
    };
    let exe = claude(env).ok_or_else(|| no("claude not found on PATH", false))?;
    let list = fresh(&exe).ok_or_else(|| no(UNLISTED, true))?;
    if !list.iter().any(|s| s.session == session) {
        return Err(no(
            "its background session isn't on this computer anymore",
            false,
        ));
    }
    match asleep_in(&list, session) {
        Some(s) => Ok((exe, PathBuf::from(&s.cwd))),
        None => Err(no(RUNNING, false)),
    }
}

const UNLISTED: &str = "Claude Code didn't list its background sessions";

/// The sessions resumed lately. Held through a whole resume, so two seats of one session (it can
/// be in two channels) never start two copies.
static RESUMED: tokio::sync::Mutex<BTreeMap<String, Instant>> =
    tokio::sync::Mutex::const_new(BTreeMap::new());
/// How long a resumed session may take to show up as running.
const STARTS: Duration = Duration::from_secs(30);

/// Resume a sleeping session with the wake prompt, in its own folder. The list is read again first,
/// so one that came back meanwhile gets no second copy.
pub(crate) async fn resume<W: World>(w: &W, env: Env, session: &str, prompt: &str) -> Typed {
    let mut resumed = RESUMED.lock().await;
    resumed.retain(|_, at| at.elapsed() < STARTS);
    if resumed.contains_key(session) {
        if let Ok(mut kept) = KEPT.lock() {
            kept.remove(&claude(&env).unwrap_or_default());
        }
        return untyped(RUNNING, false);
    }
    let id = session.to_owned();
    let (exe, cwd) = off_thread(move || resumable(&env, &id))
        .await
        .unwrap_or_else(|| {
            Err(Untyped {
                why: UNLISTED.into(),
                next: Next::Again,
            })
        })?;
    let argv = [exe.as_str(), "--resume", session, "--bg", prompt].map(str::to_owned);
    let ran = w.run(argv.into(), Some(cwd)).await;
    if let Ok(mut kept) = KEPT.lock() {
        kept.remove(&exe);
    }
    match ran_why(&ran) {
        None => {
            resumed.insert(session.to_owned(), Instant::now());
            Ok(())
        }
        Some(why) => untyped(why, false),
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::hooks::procs::fake::FakeProcs;
    use serde_json::json;
    use std::path::Path;

    fn row(session: &str, pid: Option<u32>) -> Value {
        let mut r = json!({ "id": "1", "kind": "background", "sessionId": session, "cwd": "/work",
                            "state": "done" });
        if let Some(pid) = pid {
            r["pid"] = json!(pid);
        }
        r
    }

    fn fake_claude(dir: &Path, rows: &Value) -> Env {
        use std::os::unix::fs::PermissionsExt;
        let bin = dir.join("claude");
        std::fs::write(dir.join("rows.json"), rows.to_string()).unwrap();
        let script =
            "#!/bin/sh\necho \"$*\" >> \"${0%/*}/asked\"\n/bin/cat \"${0%/*}/rows.json\"\n";
        std::fs::write(&bin, script).unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        [("PATH".to_owned(), dir.to_string_lossy().into_owned())].into()
    }

    #[test]
    fn the_list_is_read_strictly() {
        let text = json!([
            row("a", None),
            row("b", Some(42)),
            { "kind": "interactive", "sessionId": "tty", "cwd": "/work", "pid": 7 },
            { "kind": "background", "sessionId": 3, "cwd": "/work" },
            { "kind": "background", "sessionId": "", "cwd": "/work" },
            { "kind": "background", "sessionId": "c" },
            "noise",
        ]);
        let said: Vec<(String, bool)> = read(&text.to_string())
            .unwrap()
            .into_iter()
            .map(|s| (s.session, s.live))
            .collect();
        assert_eq!(said, [("a".to_owned(), false), ("b".to_owned(), true)]);
        assert!(read("not json").is_none() && read("{}").is_none());
    }

    #[test]
    fn a_session_with_any_live_copy_is_not_asleep() {
        let list = |rows: Value| read(&rows.to_string()).unwrap();
        assert!(asleep_in(&list(json!([row("a", None)])), "a").is_some());
        for rows in [
            json!([]),
            json!([row("b", None)]),
            json!([row("a", None), row("a", Some(9))]),
            json!([row("a", Some(9)), row("a", None)]),
        ] {
            assert!(asleep_in(&list(rows.clone()), "a").is_none(), "{rows}");
        }
    }

    #[test]
    fn a_long_list_is_read_to_its_end() {
        let dir = tempfile::tempdir().unwrap();
        let rows: Vec<Value> = (0..2_000).map(|i| row(&format!("s{i}"), None)).collect();
        let env = fake_claude(dir.path(), &json!(rows));
        let exe = crate::hooks::seats::on_path(&env, "claude").unwrap();
        assert_eq!(fresh(&exe).unwrap().len(), 2_000);
    }

    #[test]
    fn only_a_claude_seat_whose_process_ended_and_nobody_holds_is_asleep() {
        let dir = tempfile::tempdir().unwrap();
        let env = fake_claude(dir.path(), &json!([row("a", None)]));
        let procs = FakeProcs::default().with(7, 1, "claude");
        let says = |r: Value| asleep(&r, Look::Now, &|| env.clone(), &procs);
        assert!(says(
            json!({ "harness": "claude", "session": "a", "pid": 8, "started": "s8" })
        ));
        assert!(says(
            json!({ "harness": "claude", "session": "a", "pid": 7, "started": "old" })
        ));
        assert!(says(json!({ "harness": "claude", "session": "a" })));
        for awake in [
            json!({ "harness": "claude", "session": "a", "pid": 7, "started": "s7" }),
            json!({ "harness": "claude", "session": "a", "hold": {} }),
            json!({ "harness": "claude", "session": "b" }),
            json!({ "harness": "claude" }),
            json!({ "harness": "codex", "session": "a" }),
        ] {
            assert!(!says(awake.clone()), "{awake}");
        }
        let asked = std::fs::read_to_string(dir.path().join("asked")).unwrap();
        assert_eq!(asked, "agents --json --all\n");
    }

    #[test]
    fn what_is_shown_never_waits_for_the_list() {
        let dir = tempfile::tempdir().unwrap();
        let env = fake_claude(dir.path(), &json!([row("a", None)]));
        let seat = json!({ "harness": "claude", "session": "a" });
        let look = || asleep(&seat, Look::Known, &|| env.clone(), &FakeProcs::default());
        assert!(!look());
        let until = Instant::now() + Duration::from_secs(20);
        while !look() {
            assert!(Instant::now() < until, "the list was never read");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn a_session_is_resumed_only_when_a_new_look_still_finds_it_asleep() {
        let dir = tempfile::tempdir().unwrap();
        let env = fake_claude(dir.path(), &json!([row("a", None)]));
        let refused = || {
            let e = resumable(&env, "a").err().unwrap();
            (e.why, e.next == Next::Again)
        };
        let (exe, cwd) = resumable(&env, "a").ok().unwrap();
        assert_eq!(
            (exe.as_str(), cwd),
            (
                dir.path().join("claude").to_str().unwrap(),
                PathBuf::from("/work")
            )
        );
        fake_claude(dir.path(), &json!([row("a", Some(9))]));
        assert!(refused().0.contains("running again"));
        fake_claude(dir.path(), &json!([]));
        assert!(refused().0.contains("isn't on this computer"));
        assert!(!refused().1);
        std::fs::write(dir.path().join("rows.json"), "oops").unwrap();
        assert_eq!(refused(), (UNLISTED.to_owned(), true));
    }

    #[test]
    fn a_list_that_could_not_be_read_leaves_the_one_before_it() {
        let dir = tempfile::tempdir().unwrap();
        let env = fake_claude(dir.path(), &json!([row("a", None)]));
        let exe = claude(&env).unwrap();
        assert!(fresh(&exe).is_some());
        std::fs::remove_file(dir.path().join("rows.json")).unwrap();
        assert!(fresh(&exe).is_none());
        assert!(asleep_in(&sessions(&exe, Look::Known), "a").is_some());
    }
}
