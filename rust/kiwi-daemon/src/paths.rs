//! Where the daemon keeps its files. Same names as the TypeScript daemon
//! (src/daemon/protocol.ts, src/daemon/lock.ts) so either one finds the other.

pub use kiwi_ipc::homes::given_home;
use kiwi_ipc::homes::{Homes, homes};
use std::fs::File;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

/// The home: `$CHANNELS_HOME`, else `$KIWI_HOME`, else `~/.channels`. The second value
/// is the old `~/.kiwi` to fold into it, when the home is the default one. A `~/.kiwi` that is the
/// person's own link, with no `~/.channels`, is the home itself.
pub fn kiwi_home() -> PathBuf {
    resolve_home().0
}

pub fn resolve_home() -> (PathBuf, Option<PathBuf>) {
    if let Some(h) = given_home() {
        return (h, None);
    }
    let user = home_dir();
    let (kiwi, channels) = (user.join(".kiwi"), user.join(".channels"));
    match homes(&kiwi, &channels) {
        Homes::KiwiLinked => (kiwi, None),
        Homes::KiwiToMove => (channels, Some(kiwi)),
        Homes::Channels | Homes::Both(_) | Homes::Nowhere { .. } => (channels, None),
    }
}

/// Why no daemon may start on the default home: its link leads nowhere.
pub fn home_is_gone() -> Option<String> {
    let user = home_dir();
    homes(&user.join(".kiwi"), &user.join(".channels")).stops()
}

pub(crate) fn home_dir() -> PathBuf {
    #[cfg(windows)]
    let var = "USERPROFILE";
    #[cfg(not(windows))]
    let var = "HOME";
    std::env::var_os(var)
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

pub use kiwi_ipc::{socket_path as daemon_sock, token_path as daemon_token};

pub fn daemon_lock(home: &Path) -> PathBuf {
    home.join("daemon.lock")
}

/// The one SQLite file that replaces the JSON files.
pub fn store_path(home: &Path) -> PathBuf {
    home.join("kiwi.db")
}

/// Agent worktrees live at `agents/<channel>/<agent>` (and `agents/forks/<agent>`).
pub fn agents_dir(home: &Path) -> PathBuf {
    home.join("agents")
}

/// Write a file only this user can read, atomically.
pub fn write_private(path: &Path, data: &[u8]) -> std::io::Result<()> {
    write_beside(path, data, Rights::Mode(0o600), true)
}

pub fn write_note(path: &Path, data: &[u8]) -> std::io::Result<()> {
    write_beside(path, data, Rights::Mode(0o600), false)
}

pub use kiwi_ipc::own_exe;

pub fn write_program(path: &Path, data: &[u8]) -> std::io::Result<()> {
    write_beside(path, data, Rights::Mode(0o755), true)
}

pub fn behind_links(path: &Path) -> std::io::Result<PathBuf> {
    let next = |link: &PathBuf| {
        let to = std::fs::read_link(link).ok()?;
        Some(link.parent()?.join(to))
    };
    let stays = |why: String| std::io::Error::other(format!("{why}, so it stays as it is"));
    let end = std::iter::successors(Some(path.to_path_buf()), next)
        .take(40)
        .find(|p| !p.is_symlink())
        .ok_or_else(|| stays("it is a link that leads to no file".into()))?;
    if end != path && !end.parent().is_some_and(Path::is_dir) {
        return Err(stays(format!(
            "it is a link into a folder that isn't there ({})",
            end.display()
        )));
    }
    match File::options().write(true).open(&end) {
        Err(e) if e.kind() != ErrorKind::NotFound => {
            Err(stays(format!("it can't be written ({e})")))
        }
        _ => Ok(end),
    }
}

pub fn write_keeping_rights(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let path = &behind_links(path)?;
    let before = std::fs::metadata(path).ok().map(|m| m.permissions());
    write_beside(
        path,
        data,
        before.map_or(Rights::Usual, Rights::Before),
        true,
    )
}

/// Replaces a file that still says `was`. False when it says something else by now, which stays.
pub(crate) fn replace_unchanged(path: &Path, was: &[u8], data: &[u8]) -> std::io::Result<bool> {
    let path = &behind_links(path)?;
    let rights = Rights::Before(std::fs::metadata(path)?.permissions());
    let same = || std::fs::read(path).is_ok_and(|now| now == was);
    write_beside_if(path, data, rights, true, &same)
}

#[cfg_attr(not(unix), allow(dead_code))]
enum Rights {
    Mode(u32),
    Before(std::fs::Permissions),
    Usual,
}

const BESIDE: &str = ".kiwi-tmp";

pub(crate) fn is_left_beside(name: &str) -> bool {
    let number = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    name.strip_prefix('.')
        .and_then(|n| n.strip_suffix(BESIDE)?.split_once('-'))
        .is_some_and(|(pid, count)| number(pid) && number(count))
}

fn write_beside(path: &Path, data: &[u8], rights: Rights, sync: bool) -> std::io::Result<()> {
    write_beside_if(path, data, rights, sync, &|| true).map(|_| ())
}

fn write_beside_if(
    path: &Path,
    data: &[u8],
    rights: Rights,
    sync: bool,
    still: &dyn Fn() -> bool,
) -> std::io::Result<bool> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    #[cfg(test)]
    unblocked(path)?;
    let (tmp, file) = new_beside(path, &rights)?;
    let written = fill(file, data, rights, sync).and_then(|()| match still() {
        true => std::fs::rename(&tmp, path).map(|()| true),
        false => Ok(false),
    });
    if !matches!(written, Ok(true)) {
        let _ = std::fs::remove_file(&tmp);
    }
    written
}

pub(crate) fn delete(path: &Path) -> std::io::Result<()> {
    #[cfg(test)]
    unblocked(path)?;
    std::fs::remove_file(path)
}

/// Whether a file in `dir` can be made and deleted, which replacing one there needs.
pub(crate) fn takes_changes(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let (tmp, _) = new_beside(&dir.join("new"), &Rights::Mode(0o600))?;
    std::fs::remove_file(tmp)
}

fn new_beside(path: &Path, rights: &Rights) -> std::io::Result<(PathBuf, File)> {
    static WRITES: AtomicU64 = AtomicU64::new(0);
    let mut new = File::options();
    new.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        match rights {
            Rights::Mode(mode) => new.mode(*mode),
            Rights::Before(_) => new.mode(0o600),
            Rights::Usual => &mut new,
        };
    }
    #[cfg(not(unix))]
    let _ = rights;
    loop {
        let count = WRITES.fetch_add(1, Ordering::Relaxed);
        let tmp = path.with_file_name(format!(".{}-{count}{BESIDE}", std::process::id()));
        match new.open(&tmp) {
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            opened => return opened.map(|file| (tmp, file)),
        }
    }
}

fn fill(mut file: File, data: &[u8], rights: Rights, sync: bool) -> std::io::Result<()> {
    if let Rights::Before(rights) = rights {
        let _ = file.set_permissions(rights);
    }
    file.write_all(data)?;
    if sync { file.sync_all() } else { Ok(()) }
}

#[cfg(test)]
static BLOCKED: std::sync::Mutex<Vec<PathBuf>> = std::sync::Mutex::new(Vec::new());

#[cfg(test)]
fn unblocked(path: &Path) -> std::io::Result<()> {
    match BLOCKED.lock().unwrap().iter().any(|p| p == path) {
        true => Err(std::io::Error::other("blocked by a test")),
        false => Ok(()),
    }
}

#[cfg(test)]
pub(crate) struct Blocked(PathBuf);

#[cfg(test)]
pub(crate) fn block(path: &Path) -> Blocked {
    BLOCKED.lock().unwrap().push(path.to_path_buf());
    Blocked(path.to_path_buf())
}

#[cfg(test)]
impl Drop for Blocked {
    fn drop(&mut self) {
        BLOCKED.lock().unwrap().retain(|p| *p != self.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_someone_saved_in_between_is_not_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("kiwi.ts");
        std::fs::write(&file, "theirs").unwrap();
        assert!(!replace_unchanged(&file, b"ours", b"new").unwrap());
        assert_eq!(std::fs::read(&file).unwrap(), b"theirs");
        assert!(replace_unchanged(&file, b"theirs", b"new").unwrap());
        assert_eq!(std::fs::read(&file).unwrap(), b"new");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        std::fs::remove_file(&file).unwrap();
        assert!(replace_unchanged(&file, b"new", b"again").is_err());
        assert!(!file.exists());
    }
    use std::io::Read;

    type Write = fn(&Path, &[u8]) -> std::io::Result<()>;
    const WRITERS: [Write; 4] = [
        write_private,
        write_note,
        write_program,
        write_keeping_rights,
    ];

    fn names_in(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn a_program_whose_file_was_replaced_is_what_is_there_by_now() {
        let dir = tempfile::tempdir().unwrap();
        let kiwi = dir.path().join("kiwi");
        let gone = dir.path().join("kiwi (deleted)");
        assert_eq!(kiwi_ipc::there_by_now(&gone), None);
        std::fs::write(&kiwi, "").unwrap();
        assert_eq!(kiwi_ipc::there_by_now(&gone), Some(kiwi.clone()));
        assert_eq!(kiwi_ipc::there_by_now(&kiwi), None);
        std::fs::write(&gone, "").unwrap();
        assert_eq!(kiwi_ipc::there_by_now(&gone), None);
    }

    #[test]
    fn who_reads_a_file_while_it_is_written_reads_all_of_the_one_before() {
        for write in WRITERS {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("a.b.heard");
            write(&path, b"old").unwrap();
            let mut reader = File::open(&path).unwrap();
            write(&path, b"new").unwrap();
            let mut read = String::new();
            reader.read_to_string(&mut read).unwrap();
            assert_eq!(read, "old");
            assert_eq!(std::fs::read(&path).unwrap(), b"new");
            assert_eq!(names_in(dir.path()), ["a.b.heard"]);
        }
    }

    #[test]
    fn a_write_that_fails_leaves_nothing_beside_the_file() {
        for write in WRITERS {
            let dir = tempfile::tempdir().unwrap();
            let taken = dir.path().join("taken");
            std::fs::create_dir(&taken).unwrap();
            std::fs::write(taken.join("mine"), "kept").unwrap();
            assert!(write(&taken, b"new").is_err());
            assert_eq!(names_in(dir.path()), ["taken"]);
        }
    }

    #[test]
    fn settings_a_person_made_read_only_stay_as_they_are() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        std::fs::write(&path, "mine").unwrap();
        let before = std::fs::metadata(&path).unwrap().permissions();
        let mut locked = before.clone();
        locked.set_readonly(true);
        std::fs::set_permissions(&path, locked).unwrap();
        let why = write_keeping_rights(&path, b"new").unwrap_err().to_string();
        assert!(why.contains("stays as it is"), "{why}");
        assert_eq!(std::fs::read(&path).unwrap(), b"mine");
        assert_eq!(names_in(dir.path()), ["settings.json"]);
        std::fs::set_permissions(&path, before).unwrap();
        write_keeping_rights(&path, b"new").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"new");
    }

    #[cfg(unix)]
    #[test]
    fn a_link_that_leads_to_no_file_stays_a_link() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let at = |name: &str| dir.path().join(name);
        symlink(at("round"), at("round")).unwrap();
        symlink(at("gone/file"), at("nowhere")).unwrap();
        std::fs::write(at("0"), "mine").unwrap();
        for i in 1..=45 {
            symlink(at(&(i - 1).to_string()), at(&i.to_string())).unwrap();
        }
        let before = names_in(dir.path());
        for name in ["round", "nowhere", "45"] {
            let why = write_keeping_rights(&at(name), b"new").unwrap_err();
            assert!(why.to_string().contains("stays as it is"), "{name}: {why}");
        }
        assert_eq!(names_in(dir.path()), before);
        assert!(before.iter().all(|n| n == "0" || at(n).is_symlink()));
        assert_eq!(std::fs::read(at("0")).unwrap(), b"mine");
        write_keeping_rights(&at("20"), b"new").unwrap();
        assert!(at("20").is_symlink() && at("1").is_symlink());
        assert_eq!(std::fs::read(at("0")).unwrap(), b"new");
    }

    #[test]
    fn two_files_that_differ_only_in_their_ending_are_written_at_once() {
        let dir = tempfile::tempdir().unwrap();
        std::thread::scope(|s| {
            for end in ["wakes", "told", "heard"] {
                let path = dir.path().join(format!("wren.{end}"));
                s.spawn(move || {
                    for _ in 0..50 {
                        write_note(&path, end.as_bytes()).unwrap();
                        assert_eq!(std::fs::read_to_string(&path).unwrap(), end);
                    }
                });
            }
        });
        assert_eq!(names_in(dir.path()).len(), 3);
    }

    #[test]
    fn only_our_own_leftovers_are_known_as_ours() {
        let dir = tempfile::tempdir().unwrap();
        let (tmp, _) = new_beside(&dir.path().join("x.heard"), &Rights::Usual).unwrap();
        assert!(is_left_beside(tmp.file_name().unwrap().to_str().unwrap()));
        for name in [
            "x.heard",
            ".kiwi-tmp",
            ".12.kiwi-tmp",
            ".-.kiwi-tmp",
            ".a-1.kiwi-tmp",
            "12-1.kiwi-tmp",
            ".12-1.kiwi-tmp.bak",
        ] {
            assert!(!is_left_beside(name), "{name}");
        }
    }
}
