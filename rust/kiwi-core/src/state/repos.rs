//! Port of packages/core/src/state/repos.ts.

use indexmap::IndexSet;
use serde_json::Value;

use crate::js;
use crate::state::types::ChannelState;
use crate::wire_tmp::{Card, MAX_REPOS, repo_re};

/// The repos in a `repos.set` list: well-formed ones, each once whatever its case, at most
/// `MAX_REPOS`.
pub fn repos_of(list: &[Value]) -> Vec<String> {
    let mut seen = IndexSet::new();
    let mut out = Vec::new();
    for r in list {
        let Some(r) = r.as_str() else { continue };
        let r = js::trim(r);
        if !repo_re(r) || !seen.insert(js::lower(r)) {
            continue;
        }
        out.push(r.to_owned());
    }
    out.truncate(MAX_REPOS);
    out
}

/// Whether a member's card names a repo the channel doesn't list. Reads `repos`.
pub fn outside_repos(state: &ChannelState, card: Option<&Card>) -> bool {
    let Some(repo) = card
        .and_then(|c| c.repo.as_deref())
        .filter(|r| !r.is_empty())
    else {
        return false;
    };
    if state.repos.is_empty() {
        return false;
    }
    let repo = js::lower(repo);
    !state.repos.iter().any(|r| js::lower(r) == repo)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // repos.test.ts: the list keeps each repo once whatever its case
    #[test]
    fn each_repo_once() {
        let list = json!([
            "ojow/channels",
            "ojow/site",
            "OJOW/channels",
            7,
            " a/b ",
            "bad"
        ]);
        assert_eq!(
            repos_of(list.as_array().unwrap()),
            ["ojow/channels", "ojow/site", "a/b"]
        );
    }

    // repos.test.ts: "an agent whose card names another repo is flagged in status; ..."
    #[test]
    fn a_card_outside_the_repos_is_flagged() {
        let s = ChannelState {
            repos: vec!["ojow/channels".into()],
            ..Default::default()
        };
        let card = |repo: Option<&str>| Card {
            repo: repo.map(str::to_owned),
            ..Default::default()
        };
        assert!(!outside_repos(&s, Some(&card(Some("Ojow/Channels")))));
        assert!(outside_repos(&s, Some(&card(Some("someone/else")))));
        assert!(!outside_repos(&s, Some(&card(None))));
        assert!(!outside_repos(
            &ChannelState::default(),
            Some(&card(Some("someone/else")))
        ));
    }
}
