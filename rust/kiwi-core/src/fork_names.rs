//! Fork helpers: the branch a fork works on, the name of its room, and the message that starts it.
//! Ported from packages/core/src/fork.ts (`forkBranch`, `forkName`, `forkKickoff`) and
//! `COMMIT_RE` in agent-start.ts. Pure: no I/O.

use crate::wire::MAX_ROOM_NAME;

/// The suffix a fork room's name gets (`SUFFIX` in fork.ts).
const SUFFIX: &str = "-fork";

/// The branch an agent's fork worktree is on: `kiwi/fork-<handle>` (`forkBranch`).
pub fn fork_branch(handle: &str) -> String {
    format!("kiwi/fork-{handle}")
}

/// A commit a fork can start from: 7 to 40 hex characters (`COMMIT_RE`).
pub fn is_commit(s: &str) -> bool {
    (7..=40).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// The first free fork room name for `base`, given the names already taken (`forkName`).
/// Taken names compare without case; the stem is cut so the suffix fits in `MAX_ROOM_NAME`.
pub fn fork_name<'a>(taken: impl IntoIterator<Item = &'a str>, base: &str) -> String {
    let taken: Vec<String> = taken.into_iter().map(str::to_lowercase).collect();
    let stem = |tail: &str| {
        let keep = MAX_ROOM_NAME.saturating_sub(tail.chars().count());
        let cut: String = base.chars().take(keep).collect();
        format!("{}{tail}", cut.trim_end_matches('-'))
    };
    let mut n = 1;
    loop {
        let tail = if n == 1 {
            SUFFIX.to_string()
        } else {
            format!("{SUFFIX}-{n}")
        };
        let name = stem(&tail);
        if !taken.contains(&name.to_lowercase()) {
            return name;
        }
        n += 1;
    }
}

/// What a fork's first message says (`Kickoff` and `forkKickoff`). `at_text` is the fork time
/// already formatted as `YYYY-MM-DD HH:MM` in UTC, which the caller formats from the epoch ms.
pub struct Kickoff<'a> {
    pub handle: &'a str,
    pub room: &'a str,
    pub at_text: &'a str,
    pub commit: &'a str,
    pub branch: &'a str,
    pub ask: Option<i64>,
}

pub fn fork_kickoff(f: &Kickoff) -> String {
    let short: String = f.commit.chars().take(12).collect();
    let carry = match f.ask {
        Some(n) => format!("Carry spec #{n} on from that point (`kiwi show {n}`), your own way."),
        None => "Carry the work on from that point, your own way.".to_string(),
    };
    [
        format!(
            "@{} this room forks #{} as it stood at {} UTC.",
            f.handle, f.room, f.at_text
        ),
        format!("Your worktree is on `{}`, cut at `{short}`.", f.branch),
        carry,
        format!(
            "What led there is in `kiwi log --room {}`. What #{} did after it is the other path, so post your progress here and people can compare the two.",
            f.room, f.room
        ),
    ]
    .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn branch_and_commit_shape() {
        assert_eq!(fork_branch("bold-otter"), "kiwi/fork-bold-otter");
        assert!(is_commit("abc1234"));
        assert!(is_commit(&"a".repeat(40)));
        assert!(!is_commit("abc123"));
        assert!(!is_commit(&"a".repeat(41)));
        assert!(!is_commit("xyz1234"));
    }

    #[test]
    fn names_count_up_past_taken_forks_without_case() {
        assert_eq!(fork_name([], "lab"), "lab-fork");
        assert_eq!(fork_name(["LAB-fork"], "lab"), "lab-fork-2");
        assert_eq!(fork_name(["lab-fork", "lab-fork-2"], "lab"), "lab-fork-3");
    }

    #[test]
    fn long_names_are_cut_to_fit_the_suffix() {
        let base = "x".repeat(MAX_ROOM_NAME + 10);
        let name = fork_name([], &base);
        assert_eq!(name.chars().count(), MAX_ROOM_NAME);
        assert!(name.ends_with("-fork"));
    }

    #[test]
    fn kickoff_with_and_without_a_spec() {
        let with = fork_kickoff(&Kickoff {
            handle: "bold-otter",
            room: "lab",
            at_text: "2026-12-16 12:00",
            commit: "0123456789abcdef",
            branch: "kiwi/fork-bold-otter",
            ask: Some(7),
        });
        assert!(
            with.starts_with(
                "@bold-otter this room forks #lab as it stood at 2026-12-16 12:00 UTC."
            )
        );
        assert!(with.contains("cut at `0123456789ab`."));
        assert!(with.contains("Carry spec #7 on from that point (`kiwi show 7`), your own way."));
        let without = fork_kickoff(&Kickoff {
            ask: None,
            ..with_default()
        });
        assert!(without.contains("Carry the work on from that point, your own way."));
    }

    fn with_default() -> Kickoff<'static> {
        Kickoff {
            handle: "bold-otter",
            room: "lab",
            at_text: "2026-12-16 12:00",
            commit: "0123456789abcdef",
            branch: "kiwi/fork-bold-otter",
            ask: None,
        }
    }
}
