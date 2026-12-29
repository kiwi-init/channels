//! On Stop, each open task of this seat whose own worktree is checked out next to the hook's
//! folder gets a snapshot of what is on disk (src/hooks/snapshot.ts and answer.ts
//! snapshotsAfter): branch, HEAD and its subject, the uncommitted files, and how far it is from
//! the remote's default branch. A snapshot equal to the task's last one isn't sent again.

use crate::session::send::Post;
use crate::session::state::Session;
use crate::store::Store;
use kiwi_core::state::types::{SnapshotBase, TaskSnapshot};
use kiwi_core::task_snapshot::{SNAPSHOT_DIRTY_SHOWN, SnapshotFacts, same_facts};
use kiwi_core::wire::TaskState;
use kiwi_harness::Quiet;
use serde_json::{Value, json};
use std::path::Path;
use std::time::Duration;

const GIT: Duration = Duration::from_secs(1);
/// answer.ts SNAPSHOT_MS: how long the stop may spend on snapshots.
const BUDGET: Duration = Duration::from_millis(600);
const DEFAULT_PREFIX: &str = "T";

pub(crate) struct Worktree {
    pub path: String,
    pub head: String,
    pub branch: Option<String>,
}

async fn git(args: &[&str], cwd: &str) -> Option<String> {
    let run = tokio::process::Command::new("git")
        .quiet()
        .args(args)
        .current_dir(cwd)
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .output();
    let out = tokio::time::timeout(GIT, run).await.ok()?.ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim_end().to_string())
}

pub(crate) async fn tree_at(dir: &str) -> Option<Worktree> {
    let (path, head, branch) = tokio::join!(
        git(&["rev-parse", "--show-toplevel"], dir),
        git(&["rev-parse", "HEAD"], dir),
        git(&["symbolic-ref", "--quiet", "--short", "HEAD"], dir),
    );
    Some(Worktree {
        path: path?,
        head: head?,
        branch,
    })
}

pub(crate) async fn facts_at(dir: &str) -> Option<SnapshotFacts> {
    facts_of(&tree_at(dir).await?).await
}

pub(crate) async fn keep_commit(dir: &str, name: &str, head: &str) -> bool {
    let kept = git(&["rev-parse", "--verify", "--quiet", name], dir).await;
    let name = match kept.as_deref() {
        Some(at) if at == head => return true,
        Some(at)
            if git(&["merge-base", "--is-ancestor", at, head], dir)
                .await
                .is_none() =>
        {
            format!("{name}-{}", kiwi_core::js::slice_to(head, 9))
        }
        _ => name.to_string(),
    };
    git(&["update-ref", &name, head], dir).await.is_some()
}

pub(crate) fn same_as(old: &TaskSnapshot, facts: &SnapshotFacts) -> bool {
    same_facts(&SnapshotFacts::from(old), facts)
}

/// snapshot.ts parseWorktrees.
fn parse_worktrees(out: &str) -> Vec<Worktree> {
    out.split("\n\n")
        .filter_map(|block| {
            let lines: Vec<&str> = block.lines().collect();
            let field = |k: &str| lines.iter().find_map(|l| l.strip_prefix(k));
            let path = field("worktree ")?;
            let head = field("HEAD ")?;
            if lines.contains(&"bare") || lines.iter().any(|l| l.starts_with("prunable")) {
                return None;
            }
            let branch = field("branch ")
                .and_then(|r| r.strip_prefix("refs/heads/"))
                .map(str::to_string);
            Some(Worktree {
                path: path.to_string(),
                head: head.to_string(),
                branch,
            })
        })
        .collect()
}

async fn base_of(path: &str) -> Option<SnapshotBase> {
    let named = git(
        &[
            "symbolic-ref",
            "--quiet",
            "--short",
            "refs/remotes/origin/HEAD",
        ],
        path,
    )
    .await;
    let name = match named {
        Some(n) => n,
        None => {
            git(&["rev-parse", "--verify", "--quiet", "origin/main"], path).await?;
            "origin/main".to_string()
        }
    };
    let counts = git(
        &[
            "rev-list",
            "--left-right",
            "--count",
            &format!("{name}...HEAD"),
        ],
        path,
    )
    .await?;
    let n: Vec<i64> = counts
        .split_whitespace()
        .map(|c| c.parse().ok())
        .collect::<Option<_>>()?;
    let [behind, ahead] = n[..] else { return None };
    Some(SnapshotBase {
        name,
        ahead,
        behind,
    })
}

/// snapshot.ts factsOf.
async fn facts_of(tree: &Worktree) -> Option<SnapshotFacts> {
    let log = ["log", "-1", "--format=%s", tree.head.as_str()];
    let (subject, status, base) = tokio::join!(
        git(&log, &tree.path),
        git(
            &["status", "--porcelain=v1", "--untracked-files=all"],
            &tree.path
        ),
        base_of(&tree.path),
    );
    let (subject, status) = (subject?, status?);
    let mut dirty: Vec<String> = status
        .lines()
        .filter(|l| l.len() > 3)
        .map(|l| l[3..].to_string())
        .collect();
    dirty.sort();
    let more =
        (dirty.len() > SNAPSHOT_DIRTY_SHOWN).then(|| (dirty.len() - SNAPSHOT_DIRTY_SHOWN) as i64);
    Some(SnapshotFacts {
        path: tree.path.clone(),
        branch: tree.branch.clone(),
        head: tree.head.clone(),
        subject: kiwi_core::js::slice_to(&subject, 200).to_string(),
        dirty: dirty
            .into_iter()
            .take(SNAPSHOT_DIRTY_SHOWN)
            .map(|f| kiwi_core::js::slice_to(&f, 300).to_string())
            .collect(),
        more,
        base,
    })
}

pub(crate) fn event_of(task: i64, f: &SnapshotFacts) -> Value {
    let mut ev = json!({
        "op": "task.snapshot", "task": task, "path": f.path, "branch": f.branch, "head": f.head,
        "subject": f.subject, "dirty": f.dirty,
    });
    if let Some(m) = f.more {
        ev["more"] = json!(m);
    }
    if let Some(b) = &f.base {
        ev["base"] = json!({ "name": b.name, "ahead": b.ahead, "behind": b.behind });
    }
    ev
}

async fn save(s: &mut Session, store: &Store, dir: &Path) {
    let Ok(view) = s.state(store, crate::store::now_ms()).await else {
        return;
    };
    let state = view.state;
    let me = s.me().to_string();
    let mine: Vec<_> = state
        .tasks
        .values()
        .filter(|t| {
            t.owner.as_deref() == Some(me.as_str())
                && t.state != TaskState::Done
                && t.archived != Some(true)
        })
        .collect();
    if mine.is_empty() {
        return;
    }
    let Some(list) = git(&["worktree", "list", "--porcelain"], &dir.to_string_lossy()).await else {
        return;
    };
    let trees = parse_worktrees(&list);
    let prefix = state.branch_prefix.as_deref().unwrap_or(DEFAULT_PREFIX);
    let mut due: Vec<(i64, SnapshotFacts)> = vec![];
    for t in mine {
        let pr = kiwi_core::prs::pr_of_task(&state.github, state.branch_prefix.as_deref(), t);
        let Some(tree) = trees.iter().find(|w| {
            w.branch.as_deref().is_some_and(|b| {
                kiwi_core::prs::task_of_branch(Some(b), Some(prefix)) == Some(t.id)
                    || pr.and_then(|p| p.branch.as_deref()) == Some(b)
            })
        }) else {
            continue;
        };
        let Some(facts) = facts_of(tree).await else {
            continue;
        };
        let same = t.snapshot.as_ref().is_some_and(|old| same_as(old, &facts));
        if !same {
            due.push((t.id, facts));
        }
    }
    for (task, facts) in due {
        let body = format!(
            "T{task} on disk: {} at {}",
            facts.branch.as_deref().unwrap_or("detached HEAD"),
            kiwi_core::js::slice_to(&facts.head, 9)
        );
        let _ = s
            .event(
                store,
                event_of(task, &facts),
                &body,
                &[],
                None,
                &Post::default(),
            )
            .await;
    }
}

/// answer.ts snapshotsAfter: snapshots within the stop's budget, never failing the hook.
pub async fn after_stop(s: &mut Session, store: &Store, dir: &Path) {
    let work = async {
        save(s, store, dir).await;
        s.save_left_work(store).await;
    };
    let _ = tokio::time::timeout(BUDGET, work).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worktrees_parse_and_skip_bare_ones() {
        let out = "worktree /r\nHEAD abc\nbranch refs/heads/main\n\nworktree /r-T7\nHEAD def\nbranch refs/heads/T7-x\n\nworktree /b\nbare\n";
        let t = parse_worktrees(out);
        assert_eq!(t.len(), 2);
        assert_eq!(t[1].branch.as_deref(), Some("T7-x"));
    }
}
