//! Port of packages/core/src/state/compact.ts.
//!
//! A compaction summary, or a lead's handover checkpoint, must name every open task
//! (`T7`) and every open question (`#123`).

use crate::state::types::Task;
use crate::wire_tmp::TaskState;

const OPEN: &[TaskState] = &[TaskState::Todo, TaskState::Doing, TaskState::Review];
pub const HANDOVER_OPEN: &[TaskState] = &[
    TaskState::Todo,
    TaskState::Doing,
    TaskState::Review,
    TaskState::Landing,
];

/// `\w` without the `u` flag: ASCII letters, digits and `_`.
pub(crate) fn word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// The numbers matched by `/<lead>(\d+)\b/g`, where `boundary` adds a `\b` before the lead
/// character. As `Number(m[1])`: a long run of digits is a float that matches no id.
fn named_numbers(summary: &str, lead: u8, boundary: bool) -> Vec<f64> {
    let b = summary.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        if b[i] != lead || (boundary && i > 0 && word_byte(b[i - 1])) {
            i += 1;
            continue;
        }
        let start = i + 1;
        let mut end = start;
        while end < b.len() && b[end].is_ascii_digit() {
            end += 1;
        }
        // `\d+\b`: digits are word characters, so only the whole run can end at a boundary.
        if end > start && (end == b.len() || !word_byte(b[end])) {
            out.push(summary[start..end].parse::<f64>().unwrap_or(f64::NAN));
            i = end;
        } else {
            i += 1;
        }
    }
    out
}

pub fn unnamed_tasks<'a>(
    summary: &str,
    tasks: impl IntoIterator<Item = &'a Task>,
    open: Option<&[TaskState]>,
) -> Vec<i64> {
    let open = open.unwrap_or(OPEN);
    let named = named_numbers(summary, b'T', true);
    tasks
        .into_iter()
        .filter(|t| {
            open.contains(&t.state) && t.archived != Some(true) && !named.contains(&(t.id as f64))
        })
        .map(|t| t.id)
        .collect()
}

pub fn unnamed_asks(summary: &str, asks: impl IntoIterator<Item = i64>) -> Vec<i64> {
    let named = named_numbers(summary, b'#', false);
    asks.into_iter()
        .filter(|&seq| !named.contains(&(seq as f64)))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_count_only_whole_words() {
        assert_eq!(
            named_numbers("T1, xT2 T3a T4_ (T5) T66", b'T', true),
            [1.0, 5.0, 66.0]
        );
        assert_eq!(
            named_numbers("#1 a#2 #3x #4.", b'#', false),
            [1.0, 2.0, 4.0]
        );
    }
}
