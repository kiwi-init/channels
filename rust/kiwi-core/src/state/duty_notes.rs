//! Port of packages/core/src/state/duty-notes.ts.

use indexmap::IndexSet;

use crate::js;
use crate::membership::inline_text;
use crate::serde_util::OMap;
use crate::state::types::{DutyNote, Edit, OffDuty};

pub const DUTY_SAID_MAX: usize = 160;
pub const DELETED: &str = "[deleted]";

/// `/^\s*- \[[xX]\]/`: the rest of the line after the box, if the line starts with one.
fn after_box(line: &str) -> Option<&str> {
    let rest = js::trim_start(line).strip_prefix("- [")?;
    let rest = rest.strip_prefix('x').or_else(|| rest.strip_prefix('X'))?;
    rest.strip_prefix(']')
}

fn ticked_boxes(text: &str) -> IndexSet<&str> {
    text.split('\n')
        .filter_map(after_box)
        // `.replace(/^\s*- \[[xX]\]\s*/, "").trim()`
        .map(js::trim)
        .collect()
}

pub fn newly_ticked(before: &str, after: &str) -> usize {
    let was = ticked_boxes(before);
    ticked_boxes(after)
        .into_iter()
        .filter(|b| !was.contains(b))
        .count()
}

fn note_seq(n: &DutyNote) -> i64 {
    match n {
        DutyNote::Answer { seq, .. }
        | DutyNote::Hold { seq, .. }
        | DutyNote::Unhold { seq, .. }
        | DutyNote::Ticked { seq, .. }
        | DutyNote::Closed { seq, .. } => *seq,
    }
}

pub fn said_in(body: &str) -> String {
    inline_text(body, DUTY_SAID_MAX as i64)
}

pub fn said_now(notes: &mut [DutyNote], deleted: &OMap<i64, i64>, edits: &OMap<i64, Edit>) {
    for note in notes {
        let DutyNote::Answer { seq, said, .. } = note else {
            continue;
        };
        if deleted.contains_key(seq) {
            *said = DELETED.to_owned();
        } else if let Some(edit) = edits.get(seq) {
            *said = said_in(&edit.body);
        }
    }
}

pub fn kept_off_duty(left: &OMap<String, i64>, notes: &[DutyNote]) -> Option<OffDuty> {
    let floor = left.values().copied().min()?;
    Some(OffDuty {
        left: left.iter().map(|(k, v)| (k.clone(), *v)).collect(),
        notes: notes
            .iter()
            .filter(|n| note_seq(n) > floor)
            .cloned()
            .collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_boxes_ticked_since() {
        let before = "- [ ] one\n- [x] two\n";
        let after = "- [x] one\n  - [X]   two  \n- [x] three\n- [x] three\n-[x] four";
        assert_eq!(newly_ticked(before, after), 2);
    }
}
