//! Agent worktrees under `~/.kiwi/agents/<channel>/<agent>`: made when an agent
//! starts, removed with `git worktree remove` when it ends, swept on daemon start.
//! Port of src/headless/worktrees.ts with the same safety rules. Kiwi never installs
//! dependencies into them.

use kiwi_harness::Quiet;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime};

/// Folders under `agents/` that hold kiwi's own files, never a checkout.
const OWN: &[&str] = &["bin", "logs", "starting"];
/// Untouched this long before a sweep removes a worktree.
pub const SWEEP_IDLE_MS: u128 = 30 * 60_000;
const MADE: &str = "kiwi-made";
const REBUILDABLE_DIRS: &[&str] = &["node_modules", "__pycache__"];
const REBUILDABLE_FILE: &str = ".DS_Store";

fn git(dir: &Path, args: &[&str]) -> std::io::Result<std::process::Output> {
    Command::new("git")
        .quiet()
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

fn said_by(o: &std::process::Output) -> String {
    let text = String::from_utf8_lossy(&o.stderr);
    let first = text.trim().lines().next().unwrap_or_default();
    match first.trim_start_matches("fatal: ") {
        "" => "git failed".into(),
        why => why.into(),
    }
}

fn in_a_repo(dir: &Path) -> bool {
    dir.ancestors().any(|d| {
        !std::fs::symlink_metadata(d.join(".git"))
            .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
    })
}

/// The top of the repository `dir` is in, or `None` when it is in none. When git can't say
/// although there is a repository, that is an error.
pub fn repo_top(dir: &Path) -> Result<Option<PathBuf>, String> {
    let why = match git(dir, &["rev-parse", "--show-toplevel"]) {
        Ok(o) if o.status.success() => {
            let top = String::from_utf8_lossy(&o.stdout).trim().to_string();
            return Ok((!top.is_empty()).then(|| PathBuf::from(top)));
        }
        Ok(o) => said_by(&o),
        Err(e) => format!("git didn't run: {e}"),
    };
    match in_a_repo(dir) {
        true => Err(format!(
            "couldn't read the repository in {}: {why}",
            dir.display()
        )),
        false => Ok(None),
    }
}

/// What `dir` holds that is nowhere else yet, if anything.
pub fn unpushed(dir: &Path) -> Result<Option<String>, String> {
    if std::fs::symlink_metadata(dir).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
        || repo_top(dir)?.is_none()
    {
        return Ok(None);
    }
    let dirty = lines_of(dir, &["status", "--porcelain"])?;
    if dirty > 0 {
        let files = counted(dirty, "file", "files");
        return Ok(Some(format!("uncommitted changes ({files})")));
    }
    if lines_of(dir, &["remote"])? == 0 {
        return Ok(None);
    }
    if no_commit_yet(dir)? {
        return Ok(None);
    }
    let ahead = lines_of(dir, &["log", "--oneline", "HEAD", "--not", "--remotes"])?;
    let commits = || format!("{} no remote has", counted(ahead, "commit", "commits"));
    Ok((ahead > 0).then(commits))
}

fn no_commit_yet(dir: &Path) -> Result<bool, String> {
    let head =
        git(dir, &["symbolic-ref", "-q", "HEAD"]).map_err(|e| format!("git didn't run: {e}"))?;
    let at = String::from_utf8_lossy(&head.stdout).trim().to_string();
    Ok(head.status.success() && lines_of(dir, &["for-each-ref", &at])? == 0)
}

fn lines_of(dir: &Path, args: &[&str]) -> Result<usize, String> {
    match git(dir, args) {
        Ok(o) if o.status.success() => Ok(String::from_utf8_lossy(&o.stdout).lines().count()),
        Ok(o) => Err(format!("git {}: {}", args[0], said_by(&o))),
        Err(e) => Err(format!("git didn't run: {e}")),
    }
}

/// The branch of a worktree whose repository has no remote: its commits are only there.
pub fn only_here(dir: &Path) -> Option<String> {
    worktree_git_dir(&repo_top(dir).ok()??)?;
    if lines_of(dir, &["remote"]) != Ok(0) {
        return None;
    }
    let head = git(dir, &["symbolic-ref", "--short", "HEAD"]).ok()?;
    let branch = String::from_utf8_lossy(&head.stdout).trim().to_string();
    (head.status.success() && !branch.is_empty()).then_some(branch)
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

pub fn record_made(dir: &Path) -> std::io::Result<()> {
    let git_dir = worktree_git_dir(dir).ok_or(std::io::ErrorKind::NotFound)?;
    std::fs::write(git_dir.join(MADE), "")
}

fn made_by_kiwi(dir: &Path) -> bool {
    worktree_git_dir(dir).is_some_and(|git_dir| git_dir.join(MADE).is_file())
}

fn untouched_since(at: &Path, since: SystemTime) -> std::io::Result<bool> {
    let meta = std::fs::symlink_metadata(at)?;
    if meta.modified()? > since {
        return Ok(false);
    }
    if meta.is_dir() {
        for entry in std::fs::read_dir(at)? {
            if !untouched_since(&entry?.path(), since)? {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

fn idle_since(dir: &Path, git_dir: &Path, since: SystemTime) -> std::io::Result<bool> {
    for file in ["index", "HEAD"] {
        let file = git_dir.join(file);
        if file.exists() && !untouched_since(&file, since)? {
            return Ok(false);
        }
    }
    untouched_since(dir, since)
}

fn rebuildable(dir: &Path, ignored: &str) -> bool {
    let mut at = dir.to_path_buf();
    Path::new(ignored).components().any(|part| {
        at.push(part);
        let name = part.as_os_str();
        let Ok(meta) = std::fs::symlink_metadata(&at) else {
            return false;
        };
        if meta.is_dir() {
            REBUILDABLE_DIRS.iter().any(|r| name == *r)
                || (name == "target" && at.join("CACHEDIR.TAG").is_file())
        } else {
            meta.is_file() && name == REBUILDABLE_FILE
        }
    })
}

fn hidden_from_status(dir: &Path) -> Result<Option<String>, String> {
    let listed = match git(dir, &["ls-files", "-v", "-z"]) {
        Ok(o) if o.status.success() => o,
        _ => return Err("git can't list its files".into()),
    };
    Ok(String::from_utf8_lossy(&listed.stdout)
        .split('\0')
        .filter_map(|row| row.split_once(' '))
        .find(|(tag, _)| *tag == "S" || tag.starts_with(|c: char| c.is_ascii_lowercase()))
        .map(|(_, file)| file.to_owned()))
}

fn counted(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

fn work_in(dir: &Path) -> Result<(), String> {
    let status = match git(
        dir,
        &[
            "--no-optional-locks",
            "status",
            "--porcelain",
            "-z",
            "--no-renames",
            "--untracked-files=all",
            "--ignored=matching",
        ],
    ) {
        Ok(o) if o.status.success() => o,
        _ => return Err("git can't read it".into()),
    };
    let said = String::from_utf8_lossy(&status.stdout).into_owned();
    let (ignored, dirty): (Vec<&str>, Vec<&str>) = said
        .split('\0')
        .filter(|row| !row.is_empty())
        .partition(|row| row.starts_with("!! "));
    if !dirty.is_empty() {
        return Err(counted(
            dirty.len(),
            "uncommitted or untracked file",
            "uncommitted or untracked files",
        ));
    }
    if let Some(file) = hidden_from_status(dir)? {
        return Err(format!("git is told not to report changes to {file}"));
    }
    let ignored: Vec<&str> = ignored
        .into_iter()
        .map(|row| &row[3..])
        .filter(|path| !rebuildable(dir, path))
        .collect();
    if let Some(first) = ignored.first() {
        let more = match ignored.len() - 1 {
            0 => String::new(),
            n => format!(" and {n} more"),
        };
        return Err(format!("git-ignored work in it: {first}{more}"));
    }
    match git(dir, &["for-each-ref", "--count=1", "--contains", "HEAD"]) {
        Ok(o) if o.status.success() && !o.stdout.is_empty() => Ok(()),
        Ok(o) if o.status.success() => Err("commits no branch has".into()),
        _ => Err("git can't read its commits".into()),
    }
}

#[derive(Debug, PartialEq)]
pub enum Removal {
    Removed,
    Kept(String),
}

/// Remove one agent worktree Kiwi made, unless a live agent works in it or it holds work
/// git would lose. The branch and its commits stay in the repository.
pub fn remove(dir: &Path, root: &Path, live: &[PathBuf]) -> Removal {
    if !under_agents(dir, root) {
        return Removal::Kept("not an agent folder".into());
    }
    if worktree_git_dir(dir).is_none() {
        return Removal::Kept("not a git worktree".into());
    }
    if !made_by_kiwi(dir) {
        return Removal::Kept("Kiwi has no record of making it".into());
    }
    let at = real(dir);
    if live.iter().any(|d| real(d).starts_with(&at)) {
        return Removal::Kept("another agent works in it".into());
    }
    if let Err(why) = work_in(dir) {
        return Removal::Kept(why);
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
            .quiet()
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

/// Remove every agent worktree Kiwi made that no live agent uses and nobody touched for `idle_ms`.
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
        if !made_by_kiwi(&dir) {
            out.kept
                .push((dir, "Kiwi has no record of making it".into()));
            continue;
        }
        if idle_ms > 0 {
            let idle = now - Duration::from_millis(idle_ms as u64);
            match idle_since(&dir, &gd, idle) {
                Ok(true) => {}
                Ok(false) => continue,
                Err(e) => {
                    out.kept
                        .push((dir, format!("couldn't read all of it: {e}")));
                    continue;
                }
            }
        }
        match remove(&dir, root, &live) {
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
    record_made(&dir).map_err(|e| format!("couldn't note that Kiwi made it: {e}"))?;
    Ok(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn a_folder_without_a_repository_differs_from_one_git_cannot_read() {
        let plain = tempfile::tempdir().unwrap();
        assert_eq!(repo_top(plain.path()), Ok(None));
        assert_eq!(unpushed(plain.path()), Ok(None));
        assert_eq!(unpushed(&plain.path().join("gone")), Ok(None));
        let repo = repo();
        assert!(repo_top(repo.path()).unwrap().is_some());

        std::fs::write(plain.path().join(".git"), "gitdir: /nowhere/at/all\n").unwrap();
        let below = plain.path().join("api");
        std::fs::create_dir(&below).unwrap();
        for dir in [plain.path(), &below] {
            assert!(repo_top(dir).is_err() && unpushed(dir).is_err());
        }
    }

    #[test]
    fn work_left_counts_files_and_commits_and_names_the_branch_without_a_remote() {
        let repo = repo();
        let home = tempfile::tempdir().unwrap();
        let dir = create(repo.path(), home.path(), "main", "fox", "kiwi/fox", None).unwrap();
        assert_eq!(unpushed(&dir), Ok(None));
        assert_eq!(only_here(&dir).as_deref(), Some("kiwi/fox"));
        let below = dir.join("api");
        std::fs::create_dir(&below).unwrap();
        assert_eq!(only_here(&below).as_deref(), Some("kiwi/fox"));
        assert_eq!(only_here(repo.path()), None);
        std::fs::write(dir.join("new.txt"), "x").unwrap();
        let left = unpushed(&dir).unwrap().unwrap();
        assert_eq!(left, "uncommitted changes (1 file)");
        std::fs::remove_file(dir.join("new.txt")).unwrap();
        let url = repo.path().to_string_lossy().into_owned();
        assert!(
            git(&dir, &["remote", "add", "origin", &url])
                .unwrap()
                .status
                .success()
        );
        assert!(unpushed(&dir).unwrap().unwrap().ends_with("no remote has"));
        assert_eq!(only_here(&dir), None);
    }

    #[test]
    fn a_repository_without_a_commit_has_nothing_to_push() {
        let new = tempfile::tempdir().unwrap();
        for args in [
            &["init", "-q"][..],
            &["remote", "add", "origin", "/nowhere"],
        ] {
            assert!(git(new.path(), args).unwrap().status.success());
        }
        assert_eq!(unpushed(new.path()), Ok(None));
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
            remove(&dir, &root, &[]),
            Removal::Kept("1 uncommitted or untracked file".into())
        );
        std::fs::remove_file(dir.join("notes.txt")).unwrap();
        assert_eq!(remove(&dir, &root, &[]), Removal::Removed);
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
        assert_eq!(remove(&live_cwd, &root, &[]), Removal::Removed);
        assert!(!live.exists());
    }

    fn hour_later() -> SystemTime {
        SystemTime::now() + Duration::from_secs(3600)
    }

    fn ignore(repo: &Path, patterns: &str) {
        std::fs::write(repo.join(".git/info/exclude"), patterns).unwrap();
    }

    #[test]
    fn a_worktree_kiwi_did_not_make_is_kept() {
        let r = repo();
        let home = tempfile::tempdir().unwrap();
        let root = home.path().join("agents");
        let dir = root.join("main").join("by-hand");
        std::fs::create_dir_all(dir.parent().unwrap()).unwrap();
        let path = dir.to_string_lossy().into_owned();
        let made = git(r.path(), &["worktree", "add", "-b", "mine", &path]).unwrap();
        assert!(made.status.success());
        let why = "Kiwi has no record of making it".to_owned();
        let s = sweep(&root, &[], hour_later(), SWEEP_IDLE_MS);
        assert!(s.removed.is_empty());
        assert_eq!(s.kept, vec![(dir.clone(), why.clone())]);
        assert_eq!(
            create(r.path(), &root, "main", "by-hand", "mine", None).unwrap(),
            dir
        );
        assert_eq!(remove(&dir, &root, &[]), Removal::Kept(why));
        assert!(dir.exists());
    }

    #[test]
    fn ignored_work_is_kept_and_what_can_be_rebuilt_is_not() {
        let r = repo();
        let home = tempfile::tempdir().unwrap();
        let root = home.path().join("agents");
        ignore(r.path(), ".scratch/\nnode_modules/\ntarget/\n*.log\n");
        let dir = create(r.path(), &root, "main", "wren", "kiwi/wren", None).unwrap();
        let put = |file: &str| {
            let file = dir.join(file);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, "x").unwrap();
        };
        put("ui/node_modules/a/index.js");
        put("target/debug/app");
        put(".scratch/notes.md");
        put("run.log");
        let kept = |why: &str| {
            let s = sweep(&root, &[], hour_later(), SWEEP_IDLE_MS);
            assert_eq!(s.kept, vec![(dir.clone(), why.to_owned())]);
            assert_eq!(remove(&dir, &root, &[]), Removal::Kept(why.to_owned()));
        };
        kept("git-ignored work in it: .scratch/ and 2 more");
        std::fs::remove_dir_all(dir.join(".scratch")).unwrap();
        std::fs::remove_file(dir.join("run.log")).unwrap();
        kept("git-ignored work in it: target/");
        put("target/CACHEDIR.TAG");
        let s = sweep(&root, &[], hour_later(), SWEEP_IDLE_MS);
        assert_eq!(s.removed, vec![dir.clone()]);
        assert!(!dir.exists());
    }

    #[test]
    fn untracked_files_count_even_when_git_is_told_to_hide_them() {
        let r = repo();
        let home = tempfile::tempdir().unwrap();
        let root = home.path().join("agents");
        let dir = create(r.path(), &root, "main", "wren", "kiwi/wren", None).unwrap();
        let set = git(r.path(), &["config", "status.showUntrackedFiles", "no"]).unwrap();
        assert!(set.status.success());
        std::fs::write(dir.join("notes.md"), "draft").unwrap();
        assert_eq!(
            remove(&dir, &root, &[]),
            Removal::Kept("1 uncommitted or untracked file".into())
        );
    }

    #[test]
    fn edits_hidden_by_an_index_flag_are_kept() {
        let r = repo();
        let home = tempfile::tempdir().unwrap();
        let root = home.path().join("agents");
        std::fs::write(r.path().join("draft"), "first").unwrap();
        for args in [
            &["add", "draft"][..],
            &[
                "-c",
                "user.email=k@k",
                "-c",
                "user.name=k",
                "commit",
                "-qm",
                "draft",
            ],
        ] {
            assert!(git(r.path(), args).unwrap().status.success());
        }
        for (agent, flag, undo) in [
            ("wren", "--assume-unchanged", "--no-assume-unchanged"),
            ("finch", "--skip-worktree", "--no-skip-worktree"),
        ] {
            let branch = format!("kiwi/{agent}");
            let dir = create(r.path(), &root, "main", agent, &branch, None).unwrap();
            let set = |flag: &str| {
                let done = git(&dir, &["update-index", flag, "draft"]).unwrap();
                assert!(done.status.success());
            };
            set(flag);
            std::fs::write(dir.join("draft"), "edited").unwrap();
            let why = "git is told not to report changes to draft".to_owned();
            let s = sweep(&root, &[], hour_later(), SWEEP_IDLE_MS);
            assert_eq!(s.kept, vec![(dir.clone(), why.clone())]);
            assert_eq!(remove(&dir, &root, &[]), Removal::Kept(why));
            set(undo);
            std::fs::write(dir.join("draft"), "first").unwrap();
            assert_eq!(remove(&dir, &root, &[]), Removal::Removed);
        }
    }

    #[test]
    fn a_rebuildable_name_on_the_wrong_kind_of_file_is_work() {
        let r = repo();
        let home = tempfile::tempdir().unwrap();
        let root = home.path().join("agents");
        ignore(r.path(), "node_modules\n__pycache__\n.DS_Store\n");
        let dir = create(r.path(), &root, "main", "wren", "kiwi/wren", None).unwrap();
        for file in ["node_modules", "__pycache__"] {
            std::fs::write(dir.join(file), "notes").unwrap();
            assert_eq!(
                remove(&dir, &root, &[]),
                Removal::Kept(format!("git-ignored work in it: {file}"))
            );
            std::fs::remove_file(dir.join(file)).unwrap();
        }
        std::fs::create_dir(dir.join(".DS_Store")).unwrap();
        std::fs::write(dir.join(".DS_Store/notes.md"), "notes").unwrap();
        assert_eq!(
            remove(&dir, &root, &[]),
            Removal::Kept("git-ignored work in it: .DS_Store/".into())
        );
        std::fs::remove_dir_all(dir.join(".DS_Store")).unwrap();
        std::fs::write(dir.join(".DS_Store"), "x").unwrap();
        assert_eq!(remove(&dir, &root, &[]), Removal::Removed);
    }

    #[test]
    fn commits_on_no_branch_are_kept() {
        let r = repo();
        let home = tempfile::tempdir().unwrap();
        let root = home.path().join("agents");
        let dir = create(r.path(), &root, "main", "wren", "kiwi/wren", None).unwrap();
        for args in [
            &["checkout", "-q", "--detach"][..],
            &[
                "-c",
                "user.email=k@k",
                "-c",
                "user.name=k",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "loose",
            ],
        ] {
            assert!(git(&dir, args).unwrap().status.success());
        }
        assert_eq!(
            remove(&dir, &root, &[]),
            Removal::Kept("commits no branch has".into())
        );
        assert!(git(&dir, &["branch", "saved"]).unwrap().status.success());
        assert_eq!(remove(&dir, &root, &[]), Removal::Removed);
    }

    #[test]
    fn a_recent_write_deep_in_the_folder_counts_as_use() {
        let r = repo();
        let home = tempfile::tempdir().unwrap();
        let root = home.path().join("agents");
        ignore(r.path(), "node_modules/\n");
        let dir = create(r.path(), &root, "main", "wren", "kiwi/wren", None).unwrap();
        let file = dir.join("node_modules/a/b/state.json");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "x").unwrap();
        let later = hour_later();
        std::fs::File::options()
            .write(true)
            .open(&file)
            .unwrap()
            .set_modified(later - Duration::from_secs(60))
            .unwrap();
        let s = sweep(&root, &[], later, SWEEP_IDLE_MS);
        assert!(s.removed.is_empty() && dir.exists());
        let s = sweep(&root, &[], later + Duration::from_secs(3600), SWEEP_IDLE_MS);
        assert_eq!(s.removed, vec![dir]);
    }

    #[test]
    fn ending_an_agent_keeps_a_folder_another_one_works_in() {
        let r = repo();
        let home = tempfile::tempdir().unwrap();
        let root = home.path().join("agents");
        let dir = create(r.path(), &root, "main", "wren", "kiwi/wren", None).unwrap();
        assert_eq!(
            remove(&dir, &root, &[dir.join("ui")]),
            Removal::Kept("another agent works in it".into())
        );
        assert_eq!(remove(&dir, &root, &[]), Removal::Removed);
    }
}
