//! Where the daemon keeps its files. Same names as the TypeScript daemon
//! (src/daemon/protocol.ts, src/daemon/lock.ts) so either one finds the other.

use std::path::{Path, PathBuf};

/// The home: `$CHANNELS_HOME`, else `$KIWI_HOME`, else `~/.channels`. The second value
/// is the old `~/.kiwi` to fold into it, when the home is the default one.
pub fn kiwi_home() -> PathBuf {
    resolve_home().0
}

pub fn resolve_home() -> (PathBuf, Option<PathBuf>) {
    for var in ["CHANNELS_HOME", "KIWI_HOME"] {
        if let Some(h) = std::env::var_os(var).filter(|v| !v.is_empty()) {
            return (PathBuf::from(h), None);
        }
    }
    let user = home_dir();
    (user.join(".channels"), Some(user.join(".kiwi")))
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
    write_beside(path, data, 0o600)
}

pub fn write_program(path: &Path, data: &[u8]) -> std::io::Result<()> {
    write_beside(path, data, 0o755)
}

#[cfg_attr(not(unix), allow(unused_variables))]
fn write_beside(path: &Path, data: &[u8], mode: u32) -> std::io::Result<()> {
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
            o.mode(mode);
        }
        let mut f = o.open(&tmp)?;
        f.write_all(data)?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, path)
}
