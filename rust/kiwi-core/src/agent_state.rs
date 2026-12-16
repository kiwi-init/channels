//! Port of src/agent/state.ts: the pure session rules (`poisoned`, `strangers`). The rest of
//! that file is the session itself (relay calls, the cache), which stays with the caller.

use std::collections::HashSet;

use crate::state::types::{FoldBase, MemberKind, RosterMember};

/// What the fold says of a message from a name that isn't on the roster.
pub const NOT_A_MEMBER: &str = " isn't a member";

/// `poisoned(base, roster)`: a kept base that called someone on the roster now (a person or an
/// agent, not a computer) a non-member, so it was folded under a short roster and must be
/// rebuilt.
pub fn poisoned(base: &FoldBase, roster: &[RosterMember]) -> bool {
    let names: HashSet<&str> = roster
        .iter()
        .filter(|r| r.kind != Some(MemberKind::Computer))
        .map(|r| r.name.as_str())
        .collect();
    base.rejected.iter().any(|(_, why)| {
        why.strip_suffix(NOT_A_MEMBER)
            .is_some_and(|name| names.contains(name))
    })
}

/// `strangers(rejected, after)`: whether anything after `after` was refused as from a
/// non-member or as unsigned by its key, which a newer roster might explain.
pub fn strangers<I, S>(rejected: I, after: i64) -> bool
where
    I: IntoIterator<Item = (i64, S)>,
    S: AsRef<str>,
{
    rejected.into_iter().any(|(seq, why)| {
        let why = why.as_ref();
        seq > after && (why.ends_with(NOT_A_MEMBER) || why.starts_with("not signed by "))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn member(name: &str, kind: Option<MemberKind>) -> RosterMember {
        serde_json::from_value(serde_json::json!({
            "name": name, "pk": "pk", "owner": false, "at": 0, "active": true,
            "kind": kind.map(MemberKind::as_str),
        }))
        .unwrap()
    }

    fn base(rejected: &[(i64, &str)]) -> FoldBase {
        let mut b: FoldBase = serde_json::from_value(serde_json::json!({
            "n": 0, "members": [], "lead": null, "charter": null, "hold": null,
            "compact": null, "compactProposal": null, "scopesByKey": [], "scopeSets": [],
            "roleSets": [], "tasks": [], "facts": [], "leases": [], "reactions": [],
            "reactSeqs": [], "chatBy": [], "edits": [], "deleted": [], "trust": [],
            "rejected": [], "asks": [], "answered": [], "threadOf": [], "threadPeople": [],
            "rooms": [], "roomOf": [], "placeOf": [],
        }))
        .unwrap();
        b.rejected = rejected.iter().map(|(s, w)| (*s, w.to_string())).collect();
        b
    }

    // test/trim-roster.test.ts: "a cached base that called a current member a non-member is
    // dropped and rebuilt from the relay (T1004)".
    #[test]
    fn a_base_that_called_a_current_member_a_non_member_is_poisoned() {
        let roster = vec![
            member("human", Some(MemberKind::Human)),
            member("gentle", None),
        ];
        assert!(poisoned(&base(&[(3, "gentle isn't a member")]), &roster));
        assert!(!poisoned(&base(&[(3, "stranger isn't a member")]), &roster));
        assert!(!poisoned(&base(&[]), &roster));
        assert!(!poisoned(&base(&[(3, "gentle isn't trusted")]), &roster));
    }

    // test/trim-roster.test.ts: "a base that rejected a computer's name isn't treated as
    // poisoned, so nothing refetches (T1004)".
    #[test]
    fn a_base_that_rejected_a_computers_name_is_not_poisoned() {
        let roster = vec![
            member("human", Some(MemberKind::Human)),
            member("laptop", Some(MemberKind::Computer)),
        ];
        assert!(!poisoned(&base(&[(9, "laptop isn't a member")]), &roster));
    }

    #[test]
    fn strangers_are_refusals_after_the_mark() {
        let rejected = [(4, "ana isn't a member"), (7, "not signed by bo's key")];
        assert!(strangers(rejected, 0));
        assert!(strangers(rejected, 6));
        assert!(!strangers(rejected, 7));
        assert!(!strangers([(9, "only the owner sets the charter")], 0));
        assert!(!strangers(Vec::<(i64, String)>::new(), 0));
    }
}
