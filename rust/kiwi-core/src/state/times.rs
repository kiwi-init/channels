//! Port of packages/core/src/state/times.ts.

use crate::wire_tmp::Message;

/// The time the relay vouches for, when it stamped one.
pub fn trusted_at(m: &Message) -> Option<i64> {
    m.rts
}

pub fn held_before(evidence: Option<i64>, shipped: Option<i64>) -> bool {
    match (evidence, shipped) {
        (Some(e), Some(s)) => e <= s,
        _ => false,
    }
}

/// Items in the order they happened; those with no time go last, each group in the order
/// they arrived.
pub fn in_order_of_happening<T>(items: &[T], happened: impl Fn(&T) -> Option<i64>) -> Vec<&T> {
    let mut keyed: Vec<(Option<i64>, usize, &T)> = items
        .iter()
        .enumerate()
        .map(|(arrived, item)| (happened(item), arrived, item))
        .collect();
    // `a.at - b.at || a.arrived - b.arrived`, with no time as +Infinity (and
    // Infinity - Infinity is NaN, so two untimed items keep their arrival order).
    keyed.sort_by(|a, b| match (a.0, b.0) {
        (Some(x), Some(y)) => x.cmp(&y).then(a.1.cmp(&b.1)),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => a.1.cmp(&b.1),
    });
    keyed.into_iter().map(|(_, _, item)| item).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    // github-event-times.test.ts: held before means both times known and in order
    #[test]
    fn held_before_needs_both_times() {
        assert!(held_before(Some(1), Some(1)));
        assert!(!held_before(Some(2), Some(1)));
        assert!(!held_before(None, Some(1)));
        assert!(!held_before(Some(1), None));
    }

    #[test]
    fn orders_by_happening_then_arrival() {
        let items = [
            (1, Some(5)),
            (2, None),
            (3, Some(1)),
            (4, Some(5)),
            (5, None),
        ];
        let got: Vec<i32> = in_order_of_happening(&items, |i| i.1)
            .into_iter()
            .map(|i| i.0)
            .collect();
        assert_eq!(got, [3, 1, 4, 2, 5]);
    }
}
