use super::rows::Row;

const UNSAVED_KEPT: usize = 1_600;

pub(super) struct Part {
    pub after: i64,
    pub to: i64,
    pub rows: Vec<Row>,
}

#[derive(Default)]
pub(super) struct Unsaved {
    parts: Vec<Part>,
}

impl Unsaved {
    pub(super) fn keep(&mut self, mut part: Part) {
        let kept_to = self.parts.last().map_or(part.after, |last| last.to);
        part.after = part.after.max(kept_to);
        part.rows.retain(|m| m.seq > part.after);
        self.parts.push(part);
        while self.parts.len() > 1 && self.len() > UNSAVED_KEPT {
            self.parts.remove(0);
        }
    }

    pub(super) fn read_to(&mut self, seq: i64) {
        self.parts.retain(|part| part.to > seq);
        for part in &mut self.parts {
            part.rows.retain(|m| m.seq > seq);
        }
    }

    pub(super) fn after(&self, seq: i64) -> Option<&Part> {
        let mut parts = self.parts.iter();
        parts.find(|part| part.after <= seq && seq < part.to)
    }

    pub(super) fn next_from(&self, seq: i64) -> Option<i64> {
        let mut starts = self.parts.iter().map(|part| part.after);
        starts.find(|after| *after > seq)
    }

    pub(super) fn len(&self) -> usize {
        self.parts.iter().map(|part| part.rows.len()).sum()
    }
}

#[cfg(test)]
mod tests {
    use super::super::rows::rows;
    use super::*;
    use serde_json::json;

    fn part(after: i64, to: i64) -> Part {
        let said = |seq| {
            serde_json::from_value(json!({
                "v": 1, "id": format!("u{seq}"), "from": "ash", "kind": "msg", "body": "hi",
                "ts": 1, "seq": seq, "sigOk": true
            }))
            .unwrap()
        };
        let rows = rows((after + 1..=to).map(said));
        Part { after, to, rows }
    }

    #[test]
    fn each_number_is_found_in_the_part_that_has_what_follows() {
        let mut unsaved = Unsaved::default();
        unsaved.keep(part(10, 20));
        unsaved.keep(part(15, 30));
        unsaved.keep(part(40, 50));
        let ends = |seq| unsaved.after(seq).map(|p| (p.after, p.to, p.rows.len()));
        assert_eq!([ends(9), ends(30), ends(50)], [None; 3]);
        assert_eq!([ends(10), ends(19)], [Some((10, 20, 10)); 2]);
        assert_eq!(ends(20), Some((20, 30, 10)));
        assert_eq!(ends(40), Some((40, 50, 10)));
        assert_eq!(
            [0, 10, 30, 40].map(|seq| unsaved.next_from(seq)),
            [Some(10), Some(20), Some(40), None]
        );
    }

    #[test]
    fn what_was_read_goes_and_the_oldest_part_goes_first() {
        let mut unsaved = Unsaved::default();
        unsaved.keep(part(0, 1_000));
        unsaved.keep(part(2_000, 2_600));
        assert_eq!(unsaved.len(), 1_600);
        unsaved.keep(part(3_000, 3_001));
        assert_eq!((unsaved.len(), unsaved.next_from(0)), (601, Some(2_000)));
        unsaved.read_to(2_599);
        assert_eq!(unsaved.after(2_599).map(|p| p.rows.len()), Some(1));
        unsaved.read_to(2_600);
        assert_eq!((unsaved.len(), unsaved.next_from(0)), (1, Some(3_000)));
    }
}
