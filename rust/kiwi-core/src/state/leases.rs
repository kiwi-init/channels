//! Port of packages/core/src/state/leases.ts.
//!
//! A lease is a named lock with a line of waiters; time alone moves it along.

use crate::state::types::{Lease, LeaseWaiter};

pub const LEASE_WAIT_MS: i64 = 2 * 3_600_000;

/// Told of each waiter that leaves the line, and when: it got the lease, gave up, or left.
pub type LeftLine<'a> = Option<&'a mut dyn FnMut(&LeaseWaiter, i64)>;

fn tell(left: &mut LeftLine, q: &LeaseWaiter, at: i64) {
    if let Some(f) = left.as_mut() {
        f(q, at);
    }
}

fn holds(lease: &Lease) -> bool {
    lease.holder.as_deref().is_some_and(|h| !h.is_empty())
}

fn expire(queue: Vec<LeaseWaiter>, at: i64, left: &mut LeftLine) -> Vec<LeaseWaiter> {
    let (kept, gone): (Vec<_>, Vec<_>) = queue
        .into_iter()
        .partition(|q| q.joined + LEASE_WAIT_MS > at);
    for q in &gone {
        tell(left, q, q.joined + LEASE_WAIT_MS);
    }
    kept
}

fn settle_with(lease: &mut Lease, t: i64, left: &mut LeftLine) {
    while holds(lease) && lease.until <= t {
        let ended = lease.until;
        lease.queue = expire(std::mem::take(&mut lease.queue), ended, left);
        if lease.queue.is_empty() {
            lease.holder = None;
            lease.note = None;
            break;
        }
        let next = lease.queue.remove(0);
        tell(left, &next, ended);
        lease.holder = Some(next.name);
        lease.note = next.note;
        lease.since = ended;
        lease.until = ended + next.ttl;
    }
    lease.queue = expire(std::mem::take(&mut lease.queue), t, left);
}

pub fn settle(lease: &mut Lease, t: i64, mut left: LeftLine) {
    settle_with(lease, t, &mut left);
}

#[allow(clippy::too_many_arguments)]
pub fn take(
    lease: &mut Lease,
    who: &str,
    ttl: i64,
    at: i64,
    note: Option<&str>,
    task: Option<i64>,
    mut left: LeftLine,
) {
    settle_with(lease, at, &mut left);
    let queued = lease.queue.iter().position(|q| q.name == who);
    if !holds(lease) || lease.holder.as_deref() == Some(who) {
        if lease.holder.as_deref() != Some(who) {
            lease.since = at;
        }
        lease.holder = Some(who.to_owned());
        lease.until = at + ttl;
        lease.note = note.map(str::to_owned);
        if let Some(i) = queued {
            let q = lease.queue[i].clone();
            tell(&mut left, &q, at);
        }
        lease.queue.retain(|q| q.name != who);
        return;
    }
    let Some(i) = queued else {
        lease.queue.push(LeaseWaiter {
            name: who.to_owned(),
            ttl,
            joined: at,
            note: note.map(str::to_owned),
            task,
        });
        return;
    };
    if lease.queue[i].task.is_some() && lease.queue[i].task != task {
        let was = lease.queue[i].clone();
        tell(&mut left, &was, at);
    }
    let q = &mut lease.queue[i];
    q.ttl = ttl;
    if let Some(n) = note {
        q.note = Some(n.to_owned());
    }
    q.task = task;
}

pub fn free(lease: &mut Lease, who: &str, at: i64, breaking: bool, mut left: LeftLine) -> bool {
    settle_with(lease, at, &mut left);
    if holds(lease) && (lease.holder.as_deref() == Some(who) || breaking) {
        lease.until = at;
        settle_with(lease, at, &mut left);
        return true;
    }
    let Some(i) = lease.queue.iter().position(|q| q.name == who) else {
        return false;
    };
    let leaving = lease.queue.remove(i);
    tell(&mut left, &leaving, at);
    true
}

pub fn left_at(lease: &Lease, who: &str, now: i64) -> Option<i64> {
    let mut out = None;
    let mut seen = |q: &LeaseWaiter, at: i64| {
        if q.name == who {
            out = Some(at);
        }
    };
    settle(&mut lease.clone(), now, Some(&mut seen));
    out
}

pub fn next_in(lease: &Lease, at: i64) -> Option<&str> {
    lease
        .queue
        .iter()
        .find(|q| q.joined + LEASE_WAIT_MS > at)
        .map(|q| q.name.as_str())
}

/// Where `who` stands in line, from 1; 0 when not in it.
pub fn place_in(lease: &Lease, who: &str) -> usize {
    lease
        .queue
        .iter()
        .position(|q| q.name == who)
        .map_or(0, |i| i + 1)
}

#[cfg(test)]
mod tests {
    //! The lease rules of test/leases.test.ts, driven directly instead of through the fold.
    use super::*;

    const T0: i64 = 1_700_000_000_000;
    const MIN: i64 = 60_000;

    fn lease() -> Lease {
        Lease {
            name: "build".into(),
            holder: None,
            since: 0,
            until: 0,
            note: None,
            queue: vec![],
        }
    }

    fn names(l: &Lease) -> Vec<&str> {
        l.queue.iter().map(|q| q.name.as_str()).collect()
    }

    // "the first to ask holds it; the rest wait in line, in log order"
    #[test]
    fn first_to_ask_holds_it() {
        let mut l = lease();
        take(
            &mut l,
            "ann",
            30 * MIN,
            T0,
            Some("release 0.18"),
            None,
            None,
        );
        take(&mut l, "bob", 30 * MIN, T0 + 1000, None, None, None);
        take(&mut l, "cat", 30 * MIN, T0 + 2000, None, None, None);
        settle(&mut l, T0 + MIN, None);
        assert_eq!(l.holder.as_deref(), Some("ann"));
        assert_eq!(l.until, T0 + 30 * MIN);
        assert_eq!(l.note.as_deref(), Some("release 0.18"));
        assert_eq!(names(&l), ["bob", "cat"]);
        assert_eq!(next_in(&l, T0 + MIN), Some("bob"));
        assert_eq!(place_in(&l, "cat"), 2);
        assert_eq!(place_in(&l, "jon"), 0);
    }

    // "letting go hands it to the next in line at once, with the time they asked for"
    #[test]
    fn letting_go_hands_it_on() {
        let mut l = lease();
        take(&mut l, "ann", 30 * MIN, T0, None, None, None);
        take(&mut l, "bob", 10 * MIN, T0 + 1000, None, None, None);
        let mut told = vec![];
        let mut log = |q: &LeaseWaiter, at: i64| told.push((q.name.clone(), at));
        assert!(free(&mut l, "ann", T0 + 5 * MIN, false, Some(&mut log)));
        assert_eq!(told, [("bob".to_owned(), T0 + 5 * MIN)]);
        assert_eq!(l.holder.as_deref(), Some("bob"));
        assert_eq!((l.since, l.until), (T0 + 5 * MIN, T0 + 15 * MIN));
        assert!(l.queue.is_empty());
    }

    // "when it runs out, the next in line holds it from then; with no one waiting it's gone"
    #[test]
    fn running_out_moves_the_line() {
        let mut l = lease();
        take(&mut l, "ann", 10 * MIN, T0, None, None, None);
        take(&mut l, "bob", 20 * MIN, T0 + 1000, None, None, None);
        let mut at15 = l.clone();
        settle(&mut at15, T0 + 15 * MIN, None);
        assert_eq!(at15.holder.as_deref(), Some("bob"));
        assert_eq!((at15.since, at15.until), (T0 + 10 * MIN, T0 + 30 * MIN));
        settle(&mut l, T0 + 31 * MIN, None);
        assert_eq!(l.holder, None);
        assert_eq!(left_at(&at15, "bob", T0 + 31 * MIN), None);
    }

    // "asking again renews your own; a wait gives up after a while"
    #[test]
    fn renewing_and_giving_up() {
        let mut l = lease();
        take(&mut l, "ann", 10 * MIN, T0, None, None, None);
        take(&mut l, "ann", 10 * MIN, T0 + 5 * MIN, None, None, None);
        assert_eq!((l.since, l.until), (T0, T0 + 15 * MIN));
        let mut long = lease();
        take(&mut long, "ann", 24 * 60 * MIN, T0, None, None, None);
        take(&mut long, "bob", 30 * MIN, T0 + 1000, None, None, None);
        assert_eq!(
            left_at(&long, "bob", T0 + LEASE_WAIT_MS + MIN),
            Some(T0 + 1000 + LEASE_WAIT_MS)
        );
        settle(&mut long, T0 + LEASE_WAIT_MS + MIN, None);
        assert!(long.queue.is_empty());
    }

    // "an agent lets go only of its own; a person may free anyone's; leaving the line works too"
    #[test]
    fn freeing_and_leaving() {
        let mut l = lease();
        take(&mut l, "ann", 30 * MIN, T0, None, None, None);
        take(&mut l, "bob", 30 * MIN, T0 + 1000, None, None, None);
        take(&mut l, "cat", 30 * MIN, T0 + 2000, None, None, None);
        let mut broken = l.clone();
        assert!(free(&mut l, "bob", T0 + 3000, false, None));
        assert_eq!(l.holder.as_deref(), Some("ann"));
        assert_eq!(names(&l), ["cat"]);
        assert!(!free(&mut l, "dan", T0 + 4000, false, None));
        assert!(free(&mut broken, "jon", T0 + 5000, true, None));
        assert_eq!(broken.holder.as_deref(), Some("bob"));
    }
}
