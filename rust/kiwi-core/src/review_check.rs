//! Port of packages/core/src/review-check.ts.

use indexmap::IndexSet;
use serde::{Deserialize, Serialize};

use crate::js;
use crate::serde_util::OMap;
use crate::stage::same_head;
use crate::state::github::{rules_of, sha_key};
use crate::state::types::{ChannelState, GithubState, PrState};
use crate::wire_tmp::is_review_check;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RetiredHead {
    pub repo: String,
    pub sha: String,
}

fn still_required(github: &GithubState, repo: &str, check: &str) -> Option<bool> {
    rules_of(github, repo).map(|r| r.required.iter().any(|c| c == check))
}

/// The open PR heads in connected repos whose `check` hasn't passed, for a retired review
/// check to clear. Reads `repos` and `github`. Sorted by repo then sha; TypeScript uses
/// `localeCompare`, taken here as byte order (PORTING.md).
pub fn retired_heads(state: &ChannelState, check: &str) -> Vec<RetiredHead> {
    let connected: IndexSet<String> = state.repos.iter().map(|r| js::lower(r)).collect();
    let mut out: OMap<String, RetiredHead> = OMap::new();
    for pr in state.github.prs.values() {
        let Some(sha) = pr.sha.as_deref().filter(|s| !s.is_empty()) else {
            continue;
        };
        if pr.state != PrState::Open || !connected.contains(&js::lower(&pr.repo)) {
            continue;
        }
        if still_required(&state.github, &pr.repo, check) == Some(false) {
            continue;
        }
        let key = sha_key(&pr.repo, sha);
        let passed = state
            .github
            .checks
            .get(&key)
            .and_then(|c| c.get(check))
            .is_some_and(|c| c.conclusion.as_deref() == Some("success"));
        if !passed {
            out.insert(
                key,
                RetiredHead {
                    repo: pr.repo.clone(),
                    sha: sha.to_owned(),
                },
            );
        }
    }
    let mut heads: Vec<RetiredHead> = out.into_iter().map(|(_, v)| v).collect();
    heads.sort_by(|a, b| a.repo.cmp(&b.repo).then_with(|| a.sha.cmp(&b.sha)));
    heads
}

/// The workflow runs recorded on a head (any key for the repo whose sha is the same head),
/// review checks left out.
pub fn recorded_runs(github: &GithubState, repo: &str, sha: &str) -> Vec<i64> {
    let prefix = format!("{}@", js::lower(repo));
    let mut out = IndexSet::new();
    for (key, checks) in github.checks.iter() {
        let Some(head) = key.strip_prefix(&prefix) else {
            continue;
        };
        if !same_head(sha, head) {
            continue;
        }
        for c in checks.values() {
            if let Some(run) = c.run.filter(|_| !is_review_check(&c.name)) {
                out.insert(run);
            }
        }
    }
    let mut runs: Vec<i64> = out.into_iter().collect();
    runs.sort_unstable();
    runs
}
