//! Where the daemon keeps its files. Same names as the TypeScript daemon
//! (src/daemon/protocol.ts, src/daemon/lock.ts) so either one finds the other.

use std::path::{Path, PathBuf};

/// `$KIWI_HOME`, else `~/.kiwi`.
pub fn kiwi_home() -> PathBuf {
    if let Some(h) = std::env::var_os("KIWI_HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(h);
    }
    home_dir().join(".kiwi")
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
