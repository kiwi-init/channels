//! Port of `forkPoint` and `forkSeats` in packages/core/src/fork.ts. Pure: the caller turns the
//! messages into `ForkTurn`s (`turnsOf` in turns.ts, not ported yet) and passes them in.

use crate::fork_names::is_commit;
use std::collections::HashSet;

/// The part of a `Turn` a fork point reads: when a seat recorded a commit, and which seat.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ForkTurn {
    pub at: i64,
    pub seat: String,
    pub commit: Option<String>,
}

/// `forkSeats(owners, lead)`: the task owners, plus the lead if there is at least one owner.
pub fn fork_seats<'a>(
    owners: impl IntoIterator<Item = Option<&'a str>>,
    lead: Option<&str>,
) -> HashSet<String> {
    let mut seats: HashSet<String> = owners.into_iter().flatten().map(str::to_string).collect();
    if let (false, Some(lead)) = (seats.is_empty(), lead) {
        if !lead.is_empty() {
            seats.insert(lead.to_string());
        }
    }
    seats
}

/// `forkPoint(turns, seats, at)`: the last turn at or before `at` that recorded a commit, from a
/// seat in `seats` (any seat when `seats` is empty). A later turn wins a tie, as in the TypeScript.
pub fn fork_point<'a>(
    turns: &'a [ForkTurn],
    seats: &HashSet<String>,
    at: i64,
) -> Option<&'a ForkTurn> {
    let mut best: Option<&ForkTurn> = None;
    for t in turns {
        let commit_ok = t.commit.as_deref().is_some_and(is_commit);
        let seat_ok = seats.is_empty() || seats.contains(&t.seat);
        if t.at <= at && commit_ok && seat_ok && best.is_none_or(|b| t.at >= b.at) {
            best = Some(t);
        }
    }
    best
}

#[cfg(test)]
mod tests {
    use super::*;

    fn turn(at: i64, seat: &str, commit: Option<&str>) -> ForkTurn {
        ForkTurn {
            at,
            seat: seat.to_string(),
            commit: commit.map(str::to_string),
        }
    }

    /// Test: "the fork point is the last commit a spec seat recorded at or before the time".
    #[test]
    fn the_fork_point_is_the_last_commit_a_seat_recorded_by_then() {
        let turns = [
            turn(100, "fox", Some("aaaaaaa")),
            turn(200, "owl", Some("bbbbbbb")),
            turn(300, "fox", None),
            turn(350, "elk", Some("ccccccc")),
            turn(400, "fox", Some("ddddddd")),
        ];
        let seats: HashSet<String> = ["fox", "owl"].iter().map(|s| s.to_string()).collect();
        let commit = |at, seats: &HashSet<String>| {
            fork_point(&turns, seats, at).and_then(|t| t.commit.clone())
        };
        assert_eq!(commit(350, &seats).as_deref(), Some("bbbbbbb"));
        assert_eq!(commit(400, &seats).as_deref(), Some("ddddddd"));
        assert_eq!(commit(360, &HashSet::new()).as_deref(), Some("ccccccc"));
        assert_eq!(fork_point(&turns, &seats, 50), None);
    }

    /// Test: "a spec's seats are its task owners and the lead, and none when no task has an owner".
    #[test]
    fn seats_are_the_owners_and_the_lead() {
        let mut got: Vec<String> =
            fork_seats([Some("fox"), None, Some("owl"), Some("fox")], Some("lead"))
                .into_iter()
                .collect();
        got.sort();
        assert_eq!(got, ["fox", "lead", "owl"]);
        assert!(fork_seats([None], Some("lead")).is_empty());
    }

    #[test]
    fn a_later_tie_wins() {
        let turns = [
            turn(10, "a", Some("1111111")),
            turn(10, "b", Some("2222222")),
        ];
        assert_eq!(
            fork_point(&turns, &HashSet::new(), 10).and_then(|t| t.commit.as_deref()),
            Some("2222222")
        );
    }
}
