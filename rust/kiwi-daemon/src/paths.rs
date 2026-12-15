//! Where the daemon keeps its files. Same names as the TypeScript daemon
//! (src/daemon/protocol.ts, src/daemon/lock.ts) so either one finds the other.

use std::path::{Path, PathBuf};

/// The home: `$CHANNELS_HOME`, else `$KIWI_HOME`, else `~/.channels`. A `~/.kiwi` from the
/// TypeScript kiwi moves to `~/.channels` once and stays reachable as a symlink to it.
pub fn kiwi_home() -> PathBuf {
    for var in ["CHANNELS_HOME", "KIWI_HOME"] {
        if let Some(h) = std::env::var_os(var).filter(|v| !v.is_empty()) {
            return PathBuf::from(h);
        }
    }
    adopt_home(&home_dir())
}

/// `~/.channels`, moving `~/.kiwi` there first if only that exists. Where the move or the
/// link back can't be made (Windows without symlink rights), `~/.kiwi` stays the home.
pub fn adopt_home(user: &Path) -> PathBuf {
    let new = user.join(".channels");
    let old = user.join(".kiwi");
    if std::fs::symlink_metadata(&new).is_ok() {
        return new;
    }
    let old_is_dir = std::fs::symlink_metadata(&old)
        .map(|m| m.is_dir())
        .unwrap_or(false);
    if !old_is_dir {
        return new;
    }
    if std::fs::rename(&old, &new).is_err() {
        return old;
    }
    if link_dir(&new, &old).is_err() {
        // Without the link the TypeScript kiwi and the app would lose their home: put it back.
        return if std::fs::rename(&new, &old).is_ok() {
            old
        } else {
            new
        };
    }
    new
}

#[cfg(unix)]
fn link_dir(target: &Path, link: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(target, link)
}

#[cfg(windows)]
fn link_dir(target: &Path, link: &Path) -> std::io::Result<()> {
    std::os::windows::fs::symlink_dir(target, link)
}

fn home_dir() -> PathBuf {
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
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension(format!("tmp{}", std::process::id()));
    {
        use std::io::Write;
        let mut o = std::fs::OpenOptions::new();
        o.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            o.mode(0o600);
        }
        let mut f = o.open(&tmp)?;
        f.write_all(data)?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kiwi_home_moves_once_and_links_back() {
        let user = tempfile::tempdir().unwrap();
        let u = user.path();
        std::fs::create_dir(u.join(".kiwi")).unwrap();
        std::fs::write(u.join(".kiwi/config.json"), "{}").unwrap();
        let h = adopt_home(u);
        assert_eq!(h, u.join(".channels"));
        assert!(h.join("config.json").is_file());
        if cfg!(unix) {
            assert!(
                std::fs::symlink_metadata(u.join(".kiwi"))
                    .unwrap()
                    .file_type()
                    .is_symlink()
            );
            assert!(
                u.join(".kiwi/config.json").is_file(),
                "old path still reads"
            );
        }
        assert_eq!(adopt_home(u), u.join(".channels"), "only once");
        let fresh = tempfile::tempdir().unwrap();
        assert_eq!(adopt_home(fresh.path()), fresh.path().join(".channels"));
        assert!(
            !fresh.path().join(".channels").exists(),
            "nothing made for a fresh home"
        );
    }
}
