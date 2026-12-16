//! Agent worktrees under `~/.kiwi/agents/<channel>/<agent>`: made when an agent
//! starts, removed with `git worktree remove` when it ends, swept on daemon start.
//! Port of src/headless/worktrees.ts with the same safety rules. Kiwi never installs
//! dependencies into them.

use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::SystemTime;

/// Folders under `agents/` that hold kiwi's own files, never a checkout.
const OWN: &[&str] = &["bin", "logs", "starting"];
/// Untouched this long before a sweep removes a worktree.
pub const SWEEP_IDLE_MS: u128 = 30 * 60_000;

fn git(dir: &Path, args: &[&str]) -> std::io::Result<std::process::Output> {
    Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .stdin(Stdio::null())
        .output()
}

fn lexical(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other),
        }
    }
    out
}

/// The path with symlinks resolved, so a runner's cwd (the real path) and the home as
/// written (say /var behind /private/var) compare equal. When the path is gone, resolve
/// its nearest existing ancestor and keep the rest as written.
pub fn real(p: &Path) -> PathBuf {
    let p = lexical(p);
    let mut rest = Vec::new();
    let mut at = p.as_path();
    loop {
        if let Ok(c) = std::fs::canonicalize(at) {
            let mut out = c;
            for part in rest.iter().rev() {
                out.push(part);
            }
            return out;
        }
        match (at.parent(), at.file_name()) {
            (Some(parent), Some(name)) => {
                rest.push(name.to_os_string());
                at = parent;
            }
            _ => return p,
        }
    }
}

/// Whether `dir` sits inside the agents root and outside kiwi's own folders.
pub fn under_agents(dir: &Path, root: &Path) -> bool {
    let (dir, root) = (real(dir), real(root));
    match dir.strip_prefix(&root) {
        Ok(rel) => match rel.components().next() {
            Some(Component::Normal(first)) => !OWN.iter().any(|o| first == *o),
            _ => false,
        },
        Err(_) => false,
    }
}

/// The worktree's folder inside the main repository's `.git`, when `dir` is a linked worktree.
pub fn worktree_git_dir(dir: &Path) -> Option<PathBuf> {
    let dot = dir.join(".git");
    if !std::fs::metadata(&dot).ok()?.is_file() {
        return None;
    }
    let text = std::fs::read_to_string(&dot).ok()?;
    let at = text
        .lines()
        .find_map(|l| l.strip_prefix("gitdir: "))?
        .trim();
    let gd = if Path::new(at).is_absolute() {
        PathBuf::from(at)
    } else {
        dir.join(at)
    };
    gd.join("commondir").exists().then_some(gd)
}

/// Every agent worktree: `agents/<channel>/<agent>` and `agents/forks/<agent>`.
pub fn agent_worktrees(root: &Path) -> Vec<PathBuf> {
    let kids = |d: &Path| -> Vec<PathBuf> {
        let mut v: Vec<PathBuf> = std::fs::read_dir(d)
            .map(|rd| {
                rd.flatten()
                    .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
                    .map(|e| e.path())
                    .collect()
            })
            .unwrap_or_default();
        v.sort();
        v
    };
    let mut found = Vec::new();
    for group in kids(root) {
        if group
            .file_name()
            .map(|n| OWN.iter().any(|o| n == *o))
            .unwrap_or(true)
        {
            continue;
        }
        for dir in kids(&group) {
            if worktree_git_dir(&dir).is_some() {
                found.push(dir);
            }
        }
    }
    found
}

fn last_touched(dir: &Path, git_dir: &Path) -> SystemTime {
    [
        dir.to_path_buf(),
        git_dir.join("index"),
        git_dir.join("HEAD"),
        dir.join(".git"),
    ]
    .iter()
    .filter_map(|p| std::fs::metadata(p).and_then(|m| m.modified()).ok())
    .max()
    .unwrap_or(SystemTime::UNIX_EPOCH)
}

#[derive(Debug, PartialEq)]
pub enum Removal {
    Removed,
    Kept(String),
}

/// Remove one agent worktree, unless it holds uncommitted or untracked work.
/// The branch and its commits stay in the repository.
pub fn remove(dir: &Path, root: &Path) -> Removal {
    if !under_agents(dir, root) {
        return Removal::Kept("not an agent folder".into());
    }
    if worktree_git_dir(dir).is_none() {
        return Removal::Kept("not a git worktree".into());
    }
    let status = match git(dir, &["status", "--porcelain"]) {
        Ok(o) if o.status.success() => o,
        _ => return Removal::Kept("git can't read it".into()),
    };
    let dirty = String::from_utf8_lossy(&status.stdout).trim().to_string();
    if !dirty.is_empty() {
        let n = dirty.lines().count();
        return Removal::Kept(format!(
            "{n} uncommitted or untracked {}",
            if n == 1 { "file" } else { "files" }
        ));
    }
    // Run from the main repository, not inside the folder being removed: Windows won't
    // delete a process's working directory.
    let common = worktree_git_dir(dir).and_then(|gd| {
        let c = std::fs::read_to_string(gd.join("commondir")).ok()?;
        let c = Path::new(c.trim());
        Some(if c.is_absolute() {
            c.to_path_buf()
        } else {
            gd.join(c)
        })
    });
    let removed = match &common {
        Some(c) => Command::new("git")
            .arg("--git-dir")
            .arg(c)
            .args(["worktree", "remove"])
            .arg(dir)
            .current_dir(c)
            .stdin(Stdio::null())
            .output(),
        None => git(dir, &["worktree", "remove", &dir.to_string_lossy()]),
    };
    match removed {
        Ok(o) if o.status.success() => Removal::Removed,
        Ok(o) => {
            let e = String::from_utf8_lossy(&o.stderr)
                .trim()
                .trim_start_matches("fatal: ")
                .to_string();
            Removal::Kept(if e.is_empty() {
                "git worktree remove failed".into()
            } else {
                e
            })
        }
        Err(e) => Removal::Kept(format!("git didn't run: {e}")),
    }
}

#[derive(Debug, Default, serde::Serialize)]
pub struct Swept {
    pub removed: Vec<PathBuf>,
    pub kept: Vec<(PathBuf, String)>,
}

/// Remove every agent worktree no live agent uses and nobody touched for `idle_ms`.
pub fn sweep(root: &Path, live: &[PathBuf], now: SystemTime, idle_ms: u128) -> Swept {
    let live: Vec<PathBuf> = live.iter().map(|d| real(d)).collect();
    let mut out = Swept::default();
    for dir in agent_worktrees(root) {
        let at = real(&dir);
        if live.iter().any(|d| d.starts_with(&at)) {
            continue;
        }
        let Some(gd) = worktree_git_dir(&dir) else {
            continue;
        };
        let age = now
            .duration_since(last_touched(&dir, &gd))
            .map(|d| d.as_millis())
            .unwrap_or(0);
        if age < idle_ms {
            continue;
        }
        match remove(&dir, root) {
            Removal::Removed => out.removed.push(dir),
            Removal::Kept(why) => out.kept.push((dir, why)),
        }
    }
    out
}

/// Make the worktree an agent starts in: `agents/<channel>/<agent>` on branch `branch`
/// (made from `base`, default HEAD, if it doesn't exist). An existing worktree there is reused.
pub fn create(
    repo: &Path,
    root: &Path,
    channel: &str,
    agent: &str,
    branch: &str,
    base: Option<&str>,
) -> Result<PathBuf, String> {
    for part in [channel, agent] {
        if part.is_empty()
            || part.contains(['/', '\\'])
            || part == "."
            || part == ".."
            || OWN.contains(&part)
        {
            return Err(format!("\"{part}\" can't name an agent folder"));
        }
    }
    add(repo, &root.join(channel).join(agent), branch, base)
}

/// Make a fork's worktree: `agents/forks/<handle>` on branch `fork/<handle>`, made from
/// `commit`. An existing worktree there is reused.
pub fn create_fork(
    repo: &Path,
    root: &Path,
    handle: &str,
    commit: &str,
) -> Result<PathBuf, String> {
    if handle.is_empty() || handle.contains(['/', '\\']) || handle == "." || handle == ".." {
        return Err(format!("\"{handle}\" can't name a fork folder"));
    }
    add(
        repo,
        &root.join("forks").join(handle),
        &format!("fork/{handle}"),
        Some(commit),
    )
}

/// `git worktree add` at `dir` on `branch`, made from `base` when the branch is new.
fn add(repo: &Path, dir: &Path, branch: &str, base: Option<&str>) -> Result<PathBuf, String> {
    let dir = dir.to_path_buf();
    if worktree_git_dir(&dir).is_some() {
        return Ok(dir);
    }
    if let Some(parent) = dir.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let has_branch = git(
        repo,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("refs/heads/{branch}"),
        ],
    )
    .map(|o| o.status.success())
    .unwrap_or(false);
    let d = dir.to_string_lossy().into_owned();
    let mut args = vec!["worktree", "add"];
    if has_branch {
        args.extend([d.as_str(), branch]);
    } else {
        args.extend(["-b", branch, d.as_str()]);
        if let Some(b) = base {
            args.push(b);
        }
    }
    let o = git(repo, &args).map_err(|e| format!("git didn't run: {e}"))?;
    if !o.status.success() {
        return Err(String::from_utf8_lossy(&o.stderr)
            .trim()
            .trim_start_matches("fatal: ")
            .to_string());
    }
    Ok(dir)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn repo() -> tempfile::TempDir {
        let t = tempfile::tempdir().unwrap();
        let r = t.path();
        let run = |args: &[&str]| {
            assert!(
                Command::new("git")
                    .arg("-C")
                    .arg(r)
                    .args(args)
                    .output()
                    .unwrap()
                    .status
                    .success(),
                "{args:?}"
            )
        };
        run(&["init", "-q", "-b", "main"]);
        run(&[
            "-c",
            "user.email=k@k",
            "-c",
            "user.name=k",
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "first",
        ]);
        t
    }

    #[test]
    fn guards() {
        let root = Path::new("/h/.kiwi/agents");
        assert!(under_agents(Path::new("/h/.kiwi/agents/main/wren"), root));
        assert!(!under_agents(Path::new("/h/.kiwi/agents/bin/x"), root));
        assert!(!under_agents(Path::new("/h/.kiwi/agents/../x"), root));
        assert!(!under_agents(Path::new("/h/.kiwi/agents"), root));
        assert!(!under_agents(Path::new("/elsewhere"), root));
    }

    #[test]
    fn fork_worktree_from_a_commit() {
        let r = repo();
        let root = r.path().join("agents");
        let dir = create_fork(r.path(), &root, "dev-2", "HEAD").unwrap();
        assert_eq!(dir, root.join("forks").join("dev-2"));
        let head = Command::new("git")
            .arg("-C")
            .arg(&dir)
            .args(["rev-parse", "--abbrev-ref", "HEAD"])
            .output()
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&head.stdout).trim(), "fork/dev-2");
        assert_eq!(create_fork(r.path(), &root, "dev-2", "HEAD").unwrap(), dir);
        assert!(create_fork(r.path(), &root, "a/b", "HEAD").is_err());
    }

    #[test]
    fn create_remove_keeps_branch_and_dirty() {
        let r = repo();
        let home = tempfile::tempdir().unwrap();
        let root = home.path().join("agents");
        let dir = create(r.path(), &root, "main", "wren", "kiwi/wren", None).unwrap();
        assert!(worktree_git_dir(&dir).is_some());
        assert_eq!(agent_worktrees(&root), vec![dir.clone()]);
        // Reused when asked again.
        assert_eq!(
            create(r.path(), &root, "main", "wren", "kiwi/wren", None).unwrap(),
            dir
        );
        std::fs::write(dir.join("notes.txt"), "wip").unwrap();
        assert_eq!(
            remove(&dir, &root),
            Removal::Kept("1 uncommitted or untracked file".into())
        );
        std::fs::remove_file(dir.join("notes.txt")).unwrap();
        assert_eq!(remove(&dir, &root), Removal::Removed);
        assert!(!dir.exists());
        let b = git(r.path(), &["rev-parse", "--verify", "refs/heads/kiwi/wren"]).unwrap();
        assert!(b.status.success(), "branch stays");
        assert!(create(r.path(), &root, "main", "..", "x", None).is_err());
    }

    #[test]
    fn sweep_spares_live_and_recent() {
        let r = repo();
        let home = tempfile::tempdir().unwrap();
        let root = home.path().join("agents");
        let live = create(r.path(), &root, "main", "live", "kiwi/live", None).unwrap();
        let old = create(r.path(), &root, "main", "old", "kiwi/old", None).unwrap();
        let s = sweep(
            &root,
            std::slice::from_ref(&live),
            SystemTime::now(),
            SWEEP_IDLE_MS,
        );
        assert!(s.removed.is_empty(), "recent worktrees stay");
        let later = SystemTime::now() + Duration::from_secs(3600);
        let s = sweep(&root, std::slice::from_ref(&live), later, SWEEP_IDLE_MS);
        assert_eq!(s.removed, vec![old.clone()]);
        assert!(live.exists() && !old.exists());
    }

    /// The home as written goes through a symlink (/var -> /private/var on macOS), while
    /// a runner reports its cwd as the real path. Both must count as the same worktree.
    #[cfg(unix)]
    #[test]
    fn home_behind_a_symlink() {
        let r = repo();
        let real_home = tempfile::tempdir().unwrap();
        let links = tempfile::tempdir().unwrap();
        let home = links.path().join("home");
        std::os::unix::fs::symlink(real_home.path(), &home).unwrap();
        let root = home.join("agents");
        let live = create(r.path(), &root, "main", "live", "kiwi/live", None).unwrap();
        let gone = create(r.path(), &root, "main", "gone", "kiwi/gone", None).unwrap();
        let live_cwd = std::fs::canonicalize(&live).unwrap();
        assert_ne!(live_cwd, live, "the test needs the link to matter");
        let later = SystemTime::now() + Duration::from_secs(3600);
        let s = sweep(&root, std::slice::from_ref(&live_cwd), later, SWEEP_IDLE_MS);
        assert_eq!(
            s.removed,
            vec![gone.clone()],
            "the running agent's worktree stays"
        );
        assert!(live.exists());
        assert!(under_agents(&live_cwd, &root));
        assert_eq!(remove(&live_cwd, &root), Removal::Removed);
        assert!(!live.exists());
    }
}
