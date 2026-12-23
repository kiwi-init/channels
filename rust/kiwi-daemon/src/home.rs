//! Folding the TypeScript kiwi's `~/.kiwi` into `~/.channels`, once, under both homes'
//! daemon locks: entries move one by one, and `~/.kiwi` becomes a link to `~/.channels`
//! so the TypeScript CLI and the app keep finding everything.
//!
//! On a name clash `~/.channels` keeps its own `bin/` and `versions/` (the installer's) and
//! takes `~/.kiwi`'s copy of everything else. The copy that loses is kept under
//! `~/.channels/.replaced-by-move/`, never deleted.

use std::path::Path;

/// Names whose `~/.channels` copy wins a clash.
const KEEP_NEW: &[&str] = &["bin", "versions"];
/// The running daemon's own files: never moved, the old home's copies are dropped.
const RUNTIME: &[&str] = &[
    "daemon.lock",
    "daemon.lock.guard",
    "daemon.lock.started",
    "daemon.sock",
    "daemon.token",
    "daemon.spawning",
    "kiwi.db",
    "kiwi.db-wal",
    "kiwi.db-shm",
];
pub const REPLACED: &str = ".replaced-by-move";

#[derive(Debug, Default, PartialEq)]
pub struct Moved {
    pub moved: Vec<String>,
    /// Clashes, and which side's copy was set aside.
    pub replaced: Vec<String>,
    pub linked: bool,
}

/// Whether `old` is a real folder to fold in (not already the link).
pub fn pending(old: &Path) -> bool {
    std::fs::symlink_metadata(old)
        .map(|m| m.is_dir())
        .unwrap_or(false)
}

/// Move `old`'s entries into `new` and leave `old` as a link to `new`. The caller holds
/// both homes' locks, so no daemon runs on either.
pub fn fold(old: &Path, new: &Path) -> std::io::Result<Moved> {
    let mut out = Moved::default();
    std::fs::create_dir_all(new)?;
    let mut names: Vec<_> = std::fs::read_dir(old)?
        .flatten()
        .map(|e| e.file_name())
        .collect();
    names.sort();
    for name in names {
        let n = name.to_string_lossy().into_owned();
        let from = old.join(&name);
        if RUNTIME.contains(&n.as_str()) {
            let _ = std::fs::remove_file(&from);
            continue;
        }
        let to = new.join(&name);
        if std::fs::symlink_metadata(&to).is_ok() {
            let aside = new.join(REPLACED).join(&name);
            std::fs::create_dir_all(new.join(REPLACED))?;
            let _ = std::fs::remove_dir_all(&aside);
            let _ = std::fs::remove_file(&aside);
            if KEEP_NEW.contains(&n.as_str()) {
                std::fs::rename(&from, &aside)?;
                out.replaced.push(format!("{n}: kept ~/.channels copy"));
                continue;
            }
            std::fs::rename(&to, &aside)?;
            out.replaced.push(format!("{n}: kept ~/.kiwi copy"));
        }
        std::fs::rename(&from, &to)?;
        out.moved.push(n);
    }
    std::fs::remove_dir(old)?;
    out.linked = link_dir(new, old).is_ok();
    Ok(out)
}

/// Whether a folder link can be made beside `new` (Windows may refuse).
pub fn can_link(new: &Path) -> bool {
    let probe = new.with_file_name(".channels-link-probe");
    let _ = std::fs::remove_dir(&probe);
    let _ = std::fs::remove_file(&probe);
    let ok = link_dir(new, &probe).is_ok();
    let _ = std::fs::remove_dir(&probe);
    let _ = std::fs::remove_file(&probe);
    ok
}

#[cfg(unix)]
fn link_dir(target: &Path, link: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(target, link)
}

#[cfg(windows)]
fn link_dir(target: &Path, link: &Path) -> std::io::Result<()> {
    // A junction needs no rights on Windows; a symlink does.
    std::os::windows::fs::symlink_dir(target, link).or_else(|_| {
        let ok = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        if ok {
            Ok(())
        } else {
            Err(std::io::Error::other("no link"))
        }
    })
}

/// Ask a daemon answering on the old home to stop, and wait until its socket is gone.
pub async fn stop_old_daemon(old: &Path) {
    let sock = crate::paths::daemon_sock(old);
    let Ok(token) = std::fs::read_to_string(crate::paths::daemon_token(old)) else {
        return;
    };
    #[cfg(unix)]
    {
        use tokio::io::AsyncWriteExt;
        let Ok(mut s) = tokio::net::UnixStream::connect(&sock).await else {
            return;
        };
        let line = serde_json::json!({ "id": 1, "verb": "stop", "token": token.trim() })
            .to_string()
            + "\n";
        let _ = s.write_all(line.as_bytes()).await;
        for _ in 0..50 {
            if tokio::net::UnixStream::connect(&sock).await.is_err() {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    }
    #[cfg(windows)]
    {
        use tokio::io::AsyncWriteExt;
        let name = sock.to_string_lossy().into_owned();
        let Ok(mut s) = tokio::net::windows::named_pipe::ClientOptions::new().open(&name) else {
            return;
        };
        let line = serde_json::json!({ "id": 1, "verb": "stop", "token": token.trim() })
            .to_string()
            + "\n";
        let _ = s.write_all(line.as_bytes()).await;
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn folds_with_clash_rules_and_links_back() {
        let user = tempfile::tempdir().unwrap();
        let (old, new) = (user.path().join(".kiwi"), user.path().join(".channels"));
        fs::create_dir_all(old.join("bin")).unwrap();
        fs::write(old.join("bin/kiwi"), "old launcher").unwrap();
        fs::create_dir_all(old.join("agents")).unwrap();
        fs::write(old.join("agents/runners.json"), "[]").unwrap();
        fs::write(old.join("config.json"), "old config").unwrap();
        fs::write(old.join("daemon.lock"), "123").unwrap();
        fs::write(old.join("daemon.lock.started"), "123 old").unwrap();
        fs::write(old.join("daemon.token"), "t").unwrap();
        // The installer already made ~/.channels with its bin and versions, and a config.
        fs::create_dir_all(new.join("bin")).unwrap();
        fs::write(new.join("bin/kiwi"), "new launcher").unwrap();
        fs::create_dir_all(new.join("versions/1")).unwrap();
        fs::write(new.join("config.json"), "new config").unwrap();
        fs::write(new.join("daemon.lock"), "456").unwrap();
        fs::write(new.join("daemon.lock.started"), "456 new").unwrap();

        assert!(pending(&old));
        let m = fold(&old, &new).unwrap();
        assert_eq!(
            fs::read_to_string(new.join("bin/kiwi")).unwrap(),
            "new launcher",
            "bin: ~/.channels wins"
        );
        assert_eq!(
            fs::read_to_string(new.join(REPLACED).join("bin/kiwi")).unwrap(),
            "old launcher",
            "the loser is kept"
        );
        assert_eq!(
            fs::read_to_string(new.join("config.json")).unwrap(),
            "old config",
            "others: ~/.kiwi wins"
        );
        assert_eq!(
            fs::read_to_string(new.join(REPLACED).join("config.json")).unwrap(),
            "new config"
        );
        assert!(new.join("agents/runners.json").is_file());
        assert!(new.join("versions/1").is_dir());
        assert_eq!(
            fs::read_to_string(new.join("daemon.lock")).unwrap(),
            "456",
            "the running daemon's lock stays"
        );
        assert_eq!(
            fs::read_to_string(new.join("daemon.lock.started")).unwrap(),
            "456 new",
            "and its start"
        );
        assert!(
            !new.join("daemon.token").exists(),
            "the old daemon's token is dropped"
        );
        assert_eq!(m.moved, vec!["agents", "config.json"]);
        assert_eq!(m.replaced.len(), 2);
        assert!(m.linked);
        assert!(!pending(&old), "now a link");
        assert_eq!(
            fs::read_to_string(old.join("config.json")).unwrap(),
            "old config",
            "old path still reads"
        );
    }

    #[test]
    fn nothing_to_fold() {
        let user = tempfile::tempdir().unwrap();
        assert!(!pending(&user.path().join(".kiwi")));
    }
}
