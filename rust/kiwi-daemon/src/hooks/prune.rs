use super::listen::is_token;
use super::marks::encode_uri_component;
use crate::lock::Alive;
use serde_json::Value;
use std::fs::File;
use std::io::Read;
use std::path::Path;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, SystemTime};

pub const EVERY: Duration = Duration::from_secs(24 * 3600);
const KEEP: Duration = Duration::from_secs(7 * 24 * 3600);
const LARGEST: u64 = 1024 * 1024;
const MOST: usize = 5_000;

static WRITING: Mutex<()> = Mutex::new(());

#[cfg(test)]
pub(crate) static AT_A_FILE: Mutex<Vec<std::path::PathBuf>> = Mutex::new(Vec::new());

pub(crate) fn writing() -> MutexGuard<'static, ()> {
    WRITING.lock().unwrap_or_else(PoisonError::into_inner)
}

pub fn prune_hook_files(
    home: &Path,
    now: SystemTime,
    sessions: &[String],
    stopping: &dyn Fn() -> bool,
) -> usize {
    prune_asking(home, now, sessions, stopping, &crate::lock::alive)
}

fn prune_asking(
    home: &Path,
    now: SystemTime,
    sessions: &[String],
    stopping: &dyn Fn() -> bool,
    alive: &dyn Fn(u32) -> Alive,
) -> usize {
    let mut held: Vec<String> = sessions
        .iter()
        .filter(|s| !s.is_empty())
        .map(|s| encode_uri_component(s))
        .collect();
    let Some(slots) = slot_sessions(&home.join("listen-hooks"), stopping, alive) else {
        return 0;
    };
    held.extend(slots);
    let mut pruned = 0;
    for kind in ["listen-hooks", "hook-state"] {
        let path = home.join(kind);
        let Some(folder) = Folder::open(&path) else {
            continue;
        };
        let Ok(entries) = std::fs::read_dir(&path) else {
            continue;
        };
        for e in entries.flatten() {
            if pruned >= MOST || stopping() {
                return pruned;
            }
            let name = e.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            if held.iter().any(|s| names_session(name, s)) {
                continue;
            }
            #[cfg(test)]
            AT_A_FILE.lock().unwrap().push(home.to_path_buf());
            let _writing = writing();
            let old = folder.read_old(name, now);
            if old.is_some_and(|text| ours(kind, name, &text)) && folder.remove(name) {
                pruned += 1;
            }
        }
    }
    pruned
}

fn slot_sessions(
    listen_hooks: &Path,
    stopping: &dyn Fn() -> bool,
    alive: &dyn Fn(u32) -> Alive,
) -> Option<Vec<String>> {
    let Some(folder) = Folder::open(listen_hooks) else {
        return Some(vec![]);
    };
    let mut out = vec![];
    for e in std::fs::read_dir(listen_hooks)
        .into_iter()
        .flatten()
        .flatten()
    {
        if stopping() {
            return None;
        }
        let name = e.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        let parts: Vec<&str> = name.split('.').collect();
        let (Some(last), true) = (parts.last(), parts.len() >= 3) else {
            continue;
        };
        let Some(text) = folder.read(name) else {
            continue;
        };
        if text
            .trim()
            .parse()
            .is_ok_and(|pid| alive(pid) != Alive::Gone)
        {
            out.push(name.to_string());
            out.push(parts[2..].join("."));
            if !ours("listen-hooks", name, &text) {
                out.push(last.to_string());
            }
        }
    }
    out.retain(|s| !s.is_empty());
    Some(out)
}

struct Folder {
    #[cfg(unix)]
    handle: File,
    #[cfg(windows)]
    _handle: File,
    #[cfg(windows)]
    path: std::path::PathBuf,
}

#[cfg(unix)]
impl Folder {
    fn open(path: &Path) -> Option<Folder> {
        use rustix::fs::{CWD, Mode, OFlags, openat};
        let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let handle = openat(CWD, path, flags, Mode::empty()).ok()?;
        Some(Folder {
            handle: handle.into(),
        })
    }

    fn file(&self, name: &str) -> Option<File> {
        use rustix::fs::{Mode, OFlags, openat};
        let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC;
        Some(
            openat(&self.handle, name, flags, Mode::empty())
                .ok()?
                .into(),
        )
    }

    fn remove(&self, name: &str) -> bool {
        rustix::fs::unlinkat(&self.handle, name, rustix::fs::AtFlags::empty()).is_ok()
    }
}

#[cfg(windows)]
const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
#[cfg(windows)]
const BACKUP_SEMANTICS: u32 = 0x0200_0000;
#[cfg(windows)]
const SHARE_READ_WRITE: u32 = 0x3;

#[cfg(windows)]
impl Folder {
    fn open(path: &Path) -> Option<Folder> {
        use std::os::windows::fs::OpenOptionsExt;
        let handle = File::options()
            .read(true)
            .share_mode(SHARE_READ_WRITE)
            .custom_flags(BACKUP_SEMANTICS | OPEN_REPARSE_POINT)
            .open(path)
            .ok()?;
        handle.metadata().ok()?.is_dir().then(|| Folder {
            _handle: handle,
            path: path.to_path_buf(),
        })
    }

    fn file(&self, name: &str) -> Option<File> {
        use std::os::windows::fs::OpenOptionsExt;
        File::options()
            .read(true)
            .custom_flags(OPEN_REPARSE_POINT)
            .open(self.path.join(name))
            .ok()
    }

    fn remove(&self, name: &str) -> bool {
        std::fs::remove_file(self.path.join(name)).is_ok()
    }
}

impl Folder {
    fn read_old(&self, name: &str, now: SystemTime) -> Option<String> {
        let file = self.file(name)?;
        let written = file.metadata().ok()?.modified().ok()?;
        if now.duration_since(written).ok()? <= KEEP {
            return None;
        }
        Folder::text(file)
    }

    fn read(&self, name: &str) -> Option<String> {
        Folder::text(self.file(name)?)
    }

    fn text(file: File) -> Option<String> {
        let m = file.metadata().ok()?;
        if !m.is_file() || m.len() > LARGEST {
            return None;
        }
        let mut text = String::new();
        file.take(LARGEST).read_to_string(&mut text).ok()?;
        Some(text)
    }
}

fn ours(folder: &str, name: &str, text: &str) -> bool {
    if crate::paths::is_left_beside(name) {
        return true;
    }
    let parts: Vec<&str> = name.split('.').collect();
    let Some((ending, named)) = parts.split_last() else {
        return false;
    };
    if named.iter().any(|p| !encoded(p)) {
        return false;
    }
    match (folder, *ending) {
        ("listen-hooks", "heard") => !named.is_empty() && is_heard(text),
        ("listen-hooks", "delivered") => named.len() >= 3 && is_delivered(name, text),
        ("listen-hooks", "pending") => {
            named.len() >= 4
                && named.last().is_some_and(|t| is_token(t))
                && text.split('\n').next().is_some_and(is_number)
        }
        ("hook-state", "answering") => {
            named.len() >= 2 && named.last() == Some(&text) && is_number(text)
        }
        ("hook-state", "persona") => named.len() >= 3 && is_persona(text),
        ("hook-state", "checkpoint-ask") => named.len() >= 3 && is_checkpoint_ask(text),
        ("hook-state", "over-line") => {
            named.len() >= 3 && text.strip_prefix("seq ").is_some_and(is_number)
        }
        ("hook-state", "listener-asks") => named.len() >= 3 && is_number(text),
        _ => false,
    }
}

fn encoded(part: &str) -> bool {
    let decoded = super::decode_uri(part);
    !part.is_empty() && encode_uri_component(&decoded) == part
}

fn is_number(s: &str) -> bool {
    (1..=16).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit())
}

fn is_seq(s: &str) -> bool {
    is_number(s) && s != "0"
}

fn is_heard(text: &str) -> bool {
    let line = |l: &str| {
        serde_json::from_str::<Value>(l).is_ok_and(|v| {
            v["alias"].is_string() && v["as"].is_string() && v["seq"].as_i64().is_some()
        })
    };
    !text.trim().is_empty() && text.lines().all(line)
}

fn is_delivered(name: &str, text: &str) -> bool {
    let fields: Vec<&str> = text.split_whitespace().collect();
    match fields[..] {
        [seq, pid] => is_seq(seq) && is_number(pid),
        [seq, pid, alias, agent] => {
            is_seq(seq) && is_number(pid) && name.starts_with(&format!("{alias}.{agent}."))
        }
        _ => false,
    }
}

fn is_persona(text: &str) -> bool {
    text == "none"
        || (text.len() == 32
            && text
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
}

fn is_checkpoint_ask(text: &str) -> bool {
    let fields: Vec<&str> = text.split(':').collect();
    match fields[..] {
        [seq, tasks, lead] => {
            is_number(seq)
                && (tasks.is_empty() || tasks.split(',').all(is_number))
                && matches!(lead, "" | "lead")
        }
        _ => false,
    }
}

fn names_session(name: &str, session: &str) -> bool {
    format!(".{name}.").contains(&format!(".{session}."))
}

#[cfg(test)]
mod tests {
    use super::*;

    const OLD: Duration = Duration::from_secs(7 * 24 * 3600 + 3600);
    const RECENT: Duration = Duration::from_secs(7 * 24 * 3600 - 3600);

    const KINDS: [(&str, &str); 11] = [
        ("hook-state/SESSION.42.answering", "42"),
        ("hook-state/main.wren.SESSION.checkpoint-ask", "12:3,4:lead"),
        ("hook-state/main.wren.SESSION.listener-asks", "3"),
        ("hook-state/main.wren.SESSION.over-line", "seq 0"),
        ("hook-state/main.wren.SESSION.persona", "none"),
        (
            "hook-state/ma.in.wren.SESSION.persona",
            "0123456789abcdef0123456789abcdef",
        ),
        (
            "listen-hooks/SESSION.heard",
            "{\"alias\":\"main\",\"as\":\"wren\",\"seq\":7}\n{\"alias\":\"main\",\"as\":\"wren\",\"seq\":8}\n",
        ),
        ("listen-hooks/main.wren.SESSION.delivered", "7 0 main wren"),
        ("listen-hooks/main.wren.SESSION.t.delivered", "7 0"),
        (
            "listen-hooks/main.wren.SESSION.0b9f5a52-6c1e-4d0e-9a53-2f7c1d8e4b02.pending",
            "9\nblock",
        ),
        (
            "listen-hooks/main.wren.SESSION.5d2c7e10-3b4f-4a86-8c1d-9e0f6a7b2c35.pending",
            "0\n{}",
        ),
    ];

    fn write(home: &Path, file: &str, text: &str, age: Duration) {
        let path = home.join(file);
        let dir = path.parent().unwrap();
        std::fs::create_dir_all(dir).unwrap();
        let name = path.file_name().unwrap();
        for e in std::fs::read_dir(dir).unwrap() {
            let there = e.unwrap().file_name();
            assert!(
                there == name || !there.eq_ignore_ascii_case(name),
                "{file} and {there:?} are one file where case is ignored"
            );
        }
        std::fs::write(&path, text).unwrap();
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(SystemTime::now() - age)
            .unwrap();
    }

    fn left(home: &Path) -> Vec<String> {
        let mut out = vec![];
        for dir in ["hook-state", "listen-hooks"] {
            for e in std::fs::read_dir(home.join(dir)).into_iter().flatten() {
                out.push(format!(
                    "{dir}/{}",
                    e.unwrap().file_name().to_string_lossy()
                ));
            }
        }
        out.sort();
        out
    }

    fn prune(home: &Path, sessions: &[&str]) -> usize {
        let sessions: Vec<String> = sessions.iter().map(|s| s.to_string()).collect();
        prune_hook_files(home, SystemTime::now(), &sessions, &|| false)
    }

    #[test]
    fn old_files_go_and_recent_ones_stay() {
        let home = tempfile::tempdir().unwrap();
        for (file, text) in KINDS {
            write(home.path(), &file.replace("SESSION", "a%20b"), text, OLD);
            write(home.path(), &file.replace("SESSION", "new"), text, RECENT);
        }
        write(home.path(), "listen-hooks/.42-7.kiwi-tmp", "", OLD);
        write(home.path(), "hook-state/.42-8.kiwi-tmp", "", OLD);
        assert_eq!(prune(home.path(), &[]), KINDS.len() + 2);
        let mut stay = KINDS.map(|(f, _)| f.replace("SESSION", "new"));
        stay.sort();
        assert_eq!(left(home.path()), stay);
        assert_eq!(prune(home.path(), &[]), 0);
    }

    #[test]
    fn the_writers_own_files_are_known() {
        let home = tempfile::tempdir().unwrap();
        let m = super::super::marks::Marks {
            home: home.path(),
            alias: "my channel",
            agent: "wren",
            session: "s/1",
        };
        m.note_persona_told(&kiwi_core::hook_text::persona_line::persona_mark(None));
        m.note_owed_shown("12::");
        m.note_over_line(true, 7);
        assert!(m.note_listener_ask(3));
        crate::session::resolve::note_heard(home.path(), Some("s/1"), "my channel", "wren", &[7]);
        super::super::listen::note_delivered(home.path(), "my channel", "wren", "s/1", 7);
        assert_eq!(left(home.path()).len(), 6);
        assert_eq!(prune(home.path(), &[]), 0);
        let later = SystemTime::now() + OLD;
        assert_eq!(
            prune_hook_files(home.path(), later, &["s/1".into()], &|| false),
            0
        );
        assert_eq!(prune_hook_files(home.path(), later, &[], &|| false), 6);
    }

    #[test]
    fn files_kiwi_did_not_write_stay() {
        let home = tempfile::tempdir().unwrap();
        let foreign = [
            ("hook-state/.persona", "none"),
            ("hook-state/main.wren.my notes.persona", "none"),
            ("hook-state/main.wren.s.delivered", "7 0 main wren"),
            ("hook-state/main.wren.s.persona", "my notes"),
            ("hook-state/main.wren.s.checkpoint-ask", "a:b:c"),
            ("hook-state/main.wren.s.listener-asks", "three"),
            ("hook-state/main.wren.s.over-line", "line 3"),
            ("hook-state/main.wren.t.persona", ""),
            ("hook-state/notes.persona", "none"),
            ("hook-state/notes.txt", "42"),
            ("hook-state/s.42.answering", "43"),
            ("hook-state/s.pid.answering", "pid"),
            ("hook-state/sub/main.wren.s.persona", "none"),
            ("listen-hooks/a.b.txt", "42\nblock"),
            ("listen-hooks/main.wren.pending", "42\nblock"),
            ("listen-hooks/main.wren.s", "42\nblock"),
            ("listen-hooks/main.wren.s.delivered", "7 0 other wren"),
            ("listen-hooks/main.wren.s.persona", "none"),
            ("listen-hooks/main.wren.s.draft.pending", "42\nmy notes"),
            (
                "listen-hooks/main.wren.0b9f5a52-6c1e-4d0e-9a53-2f7c1d8e4b01.pending",
                "42\nmy notes",
            ),
            (
                "listen-hooks/main.wren.s.0b9f5a52-6c1e-4d0e-9a53-2f7c1d8e4b01.pending",
                "my notes",
            ),
            (
                "listen-hooks/main.wren.s.0B9F5A52-6C1E-4D0E-9A53-2F7C1D8E4B03.pending",
                "42\nblock",
            ),
            ("listen-hooks/notes", "42"),
            ("listen-hooks/notes.heard", "I heard this"),
            ("listen-hooks/notes.pending", "42"),
            ("records/main.wren.s.persona", "none"),
        ];
        for (file, text) in foreign {
            write(home.path(), file, text, OLD);
        }
        assert_eq!(prune(home.path(), &[]), 0);
        for (file, _) in foreign {
            assert!(home.path().join(file).exists(), "{file}");
        }
    }

    #[test]
    fn files_of_a_listening_session_stay() {
        let home = tempfile::tempdir().unwrap();
        for (file, text) in KINDS {
            write(home.path(), &file.replace("SESSION", "busy"), text, OLD);
            write(home.path(), &file.replace("SESSION", "not-busy"), text, OLD);
        }
        assert_eq!(prune(home.path(), &["busy", ""]), KINDS.len());
        let mut stay = KINDS.map(|(f, _)| f.replace("SESSION", "busy"));
        stay.sort();
        assert_eq!(left(home.path()), stay);
    }

    #[test]
    fn files_of_a_session_with_dots_stay() {
        let home = tempfile::tempdir().unwrap();
        for (file, text) in KINDS {
            write(home.path(), &file.replace("SESSION", "ren.ren"), text, OLD);
            write(home.path(), &file.replace("SESSION", "ren.wren"), text, OLD);
        }
        assert_eq!(prune(home.path(), &["ren.ren"]), KINDS.len());
        let mut stay = KINDS.map(|(f, _)| f.replace("SESSION", "ren.ren"));
        stay.sort();
        assert_eq!(left(home.path()), stay);
    }

    #[test]
    fn a_live_older_slot_protects_its_whole_session() {
        let home = tempfile::tempdir().unwrap();
        for (file, text) in KINDS {
            write(home.path(), &file.replace("SESSION", "busy"), text, OLD);
            write(home.path(), &file.replace("SESSION", "gone"), text, OLD);
        }
        let pid = std::process::id().to_string();
        write(home.path(), "listen-hooks/main.wren.busy", &pid, OLD);
        assert_eq!(prune(home.path(), &[]), KINDS.len());
        let mut stay = KINDS.map(|(f, _)| f.replace("SESSION", "busy")).to_vec();
        stay.push("listen-hooks/main.wren.busy".into());
        stay.sort();
        assert_eq!(left(home.path()), stay);
    }

    #[test]
    fn a_live_older_slot_that_reads_like_a_pending_file_protects_its_session() {
        for part in ["draft", "0b9f5a52-6c1e-4d0e-9a53-2f7c1d8e4b01"] {
            let home = tempfile::tempdir().unwrap();
            let session = format!("s.{part}.pending");
            let slot = format!("listen-hooks/main.wren.{session}");
            let pid = std::process::id().to_string();
            write(home.path(), &slot, &pid, OLD);
            let mut stay = vec![slot];
            for (file, text) in KINDS {
                let file = file.replace("SESSION", &session);
                write(home.path(), &file, text, OLD);
                stay.push(file);
            }
            let other = "listen-hooks/main.wren.s.delivered";
            write(home.path(), other, "7 0 main wren", OLD);
            assert_eq!(prune(home.path(), &[]), 1, "{part}");
            stay.sort();
            assert_eq!(left(home.path()), stay);
        }
    }

    #[test]
    fn a_pending_file_with_only_a_number_goes_once_no_such_process_can_run() {
        let home = tempfile::tempdir().unwrap();
        let file = "listen-hooks/main.wren.s.0b9f5a52-6c1e-4d0e-9a53-2f7c1d8e4b01.pending";
        let mut ended = crate::lock::brief_process();
        ended.wait().unwrap();
        write(home.path(), file, &ended.id().to_string(), OLD);
        assert_eq!(prune(home.path(), &[]), 1);
    }

    #[test]
    fn a_process_nobody_can_tell_about_keeps_its_files() {
        let home = tempfile::tempdir().unwrap();
        for (file, text) in KINDS {
            write(home.path(), &file.replace("SESSION", "busy"), text, OLD);
        }
        let pending = "listen-hooks/main.wren.s.0b9f5a52-6c1e-4d0e-9a53-2f7c1d8e4b01.pending";
        write(home.path(), "listen-hooks/main.wren.busy", "4242", OLD);
        write(home.path(), pending, "4243", OLD);
        let all = left(home.path());
        let pruned = |alive| {
            let now = SystemTime::now();
            prune_asking(home.path(), now, &[], &|| false, &|pid| {
                assert!([4242, 4243].contains(&pid));
                alive
            })
        };
        assert_eq!(pruned(Alive::Unknown), 0);
        assert_eq!(pruned(Alive::Runs), 0);
        assert_eq!(left(home.path()), all);
        assert_eq!(pruned(Alive::Gone), KINDS.len() + 1);
    }

    #[test]
    fn a_pending_file_that_may_be_a_slot_does_not_keep_the_others() {
        let home = tempfile::tempdir().unwrap();
        let pid = std::process::id().to_string();
        let unclear = "listen-hooks/main.wren.s.0b9f5a52-6c1e-4d0e-9a53-2f7c1d8e4b01.pending";
        write(home.path(), unclear, &pid, OLD);
        for (file, text) in KINDS {
            write(home.path(), &file.replace("SESSION", "gone"), text, OLD);
        }
        assert_eq!(prune(home.path(), &[]), KINDS.len());
        assert_eq!(left(home.path()), [unclear]);
    }

    #[test]
    fn a_stopping_daemon_ends_the_search_for_older_slots_too() {
        let home = tempfile::tempdir().unwrap();
        for (file, text) in KINDS {
            write(home.path(), &file.replace("SESSION", "s"), text, OLD);
        }
        let asked = std::cell::Cell::new(0);
        let stopping = || {
            asked.set(asked.get() + 1);
            asked.get() > 1
        };
        let now = SystemTime::now();
        assert_eq!(prune_hook_files(home.path(), now, &[], &stopping), 0);
        assert_eq!(asked.get(), 2);
        assert_eq!(left(home.path()).len(), KINDS.len());
    }

    #[test]
    fn a_stopping_daemon_ends_the_clean_up_at_the_next_file() {
        let home = tempfile::tempdir().unwrap();
        for (file, text) in KINDS {
            write(home.path(), &file.replace("SESSION", "s"), text, OLD);
        }
        let searched = KINDS
            .iter()
            .filter(|(f, _)| f.starts_with("listen-hooks/"))
            .count();
        let asked = std::cell::Cell::new(0);
        let stopping = || {
            asked.set(asked.get() + 1);
            asked.get() > searched + 2
        };
        let now = SystemTime::now();
        assert_eq!(prune_hook_files(home.path(), now, &[], &stopping), 2);
        assert_eq!(left(home.path()).len(), KINDS.len() - 2);
    }

    #[test]
    fn a_file_written_again_during_the_clean_up_stays() {
        let home = tempfile::tempdir().unwrap();
        let file = "listen-hooks/main.wren.s.delivered";
        write(home.path(), file, "7 0 main wren", OLD);
        let held = writing();
        std::thread::scope(|s| {
            let (at_the_file, reached) = std::sync::mpsc::channel();
            let (done, pruned) = std::sync::mpsc::channel();
            let home = home.path();
            s.spawn(move || {
                let asked = std::cell::Cell::new(0);
                let stopping = || {
                    asked.set(asked.get() + 1);
                    if asked.get() == 2 {
                        at_the_file.send(()).unwrap();
                    }
                    false
                };
                done.send(prune_hook_files(home, SystemTime::now(), &[], &stopping))
            });
            let soon = Duration::from_secs(10);
            reached.recv_timeout(soon).unwrap();
            let waits = pruned.recv_timeout(Duration::from_millis(100));
            assert!(waits.is_err(), "the clean-up didn't wait for the writer");
            std::fs::write(home.join(file), "8 0 main wren").unwrap();
            drop(held);
            assert_eq!(pruned.recv_timeout(soon).unwrap(), 0);
        });
        let text = std::fs::read_to_string(home.path().join(file)).unwrap();
        assert_eq!(text, "8 0 main wren");
    }

    #[cfg(unix)]
    #[test]
    fn links_are_not_followed() {
        use std::os::unix::fs::symlink;
        let outside = tempfile::tempdir().unwrap();
        let o = outside.path();
        write(o, "main.wren.s.persona", "none", OLD);
        write(o, "main.wren.s.delivered", "7 0 main wren", OLD);
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        std::fs::create_dir(h.join("hook-state")).unwrap();
        symlink(
            o.join("main.wren.s.persona"),
            h.join("hook-state/main.wren.s.persona"),
        )
        .unwrap();
        symlink(o, h.join("listen-hooks")).unwrap();
        assert_eq!(prune(h, &[]), 0);
        assert!(o.join("main.wren.s.persona").exists());
        assert!(o.join("main.wren.s.delivered").exists());
        assert!(h.join("hook-state/main.wren.s.persona").is_symlink());
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_swapped_for_a_link_is_not_reached_through_it() {
        let outside = tempfile::tempdir().unwrap();
        write(outside.path(), "main.wren.s.persona", "none", OLD);
        let home = tempfile::tempdir().unwrap();
        write(
            home.path(),
            "hook-state/main.wren.s.persona",
            "none",
            RECENT,
        );
        let dir = home.path().join("hook-state");
        let folder = Folder::open(&dir).unwrap();
        std::fs::rename(&dir, home.path().join("moved")).unwrap();
        std::os::unix::fs::symlink(outside.path(), &dir).unwrap();
        let now = SystemTime::now();
        assert_eq!(folder.read_old("main.wren.s.persona", now), None);
        assert!(folder.remove("main.wren.s.persona"));
        assert!(outside.path().join("main.wren.s.persona").exists());
        assert!(!home.path().join("moved/main.wren.s.persona").exists());
    }

    #[cfg(windows)]
    #[test]
    fn a_junction_is_not_opened_and_an_open_folder_cannot_be_swapped() {
        let outside = tempfile::tempdir().unwrap();
        write(outside.path(), "main.wren.s.persona", "none", OLD);
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join("hook-state");
        let made = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&dir)
            .arg(outside.path())
            .output()
            .unwrap();
        assert!(made.status.success(), "{made:?}");
        assert_eq!(prune(home.path(), &[]), 0);
        assert!(outside.path().join("main.wren.s.persona").exists());
        std::fs::remove_dir(&dir).unwrap();
        std::fs::create_dir(&dir).unwrap();
        let folder = Folder::open(&dir).unwrap();
        assert!(std::fs::rename(&dir, home.path().join("moved")).is_err());
        drop(folder);
        std::fs::rename(&dir, home.path().join("moved")).unwrap();
    }

    #[test]
    fn a_home_without_the_folders_is_fine() {
        let home = tempfile::tempdir().unwrap();
        assert_eq!(prune(home.path(), &[]), 0);
    }
}
