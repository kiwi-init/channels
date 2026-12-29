use kiwi_core::wire::Message;
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, MutexGuard, Weak};

pub(super) type Row = Arc<Message>;

struct Pool {
    by_seq: BTreeMap<i64, Vec<Weak<Message>>>,
    tidy_at: usize,
}

const TIDY_FROM: usize = 4_096;

static POOL: Mutex<Pool> = Mutex::new(Pool {
    by_seq: BTreeMap::new(),
    tidy_at: TIDY_FROM,
});

fn pool() -> MutexGuard<'static, Pool> {
    POOL.lock().unwrap_or_else(|e| e.into_inner())
}

impl Pool {
    fn row(&mut self, m: Message) -> Row {
        let same_seq = self.by_seq.entry(m.seq).or_default();
        if let Some(same) = same_seq.iter().filter_map(Weak::upgrade).find(|r| **r == m) {
            return same;
        }
        same_seq.retain(|r| r.strong_count() > 0);
        let row = Arc::new(m);
        same_seq.push(Arc::downgrade(&row));
        row
    }

    fn tidy(&mut self) {
        self.by_seq.retain(|_, same_seq| {
            same_seq.retain(|r| r.strong_count() > 0);
            !same_seq.is_empty()
        });
        self.tidy_at = TIDY_FROM.max(self.by_seq.len() * 2);
    }
}

pub(super) fn rows(messages: impl IntoIterator<Item = Message>) -> Vec<Row> {
    let mut pool = pool();
    let rows = messages.into_iter().map(|m| pool.row(m)).collect();
    if pool.by_seq.len() > pool.tidy_at {
        pool.tidy();
    }
    rows
}

pub(super) fn messages(rows: &[Row]) -> Vec<Message> {
    rows.iter().map(|r| Message::clone(r)).collect()
}

pub(super) fn tidy() {
    pool().tidy();
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn said(seq: i64, body: &str) -> Message {
        serde_json::from_value(json!({
            "v": 1, "id": "a", "from": "ash", "kind": "msg", "body": body, "ts": 1,
            "seq": seq, "sigOk": true
        }))
        .unwrap()
    }

    fn held_at(seq: i64) -> usize {
        pool().by_seq.get(&seq).map_or(0, Vec::len)
    }

    #[test]
    fn only_messages_equal_as_a_whole_are_held_once() {
        let seq = 9_000_001;
        let private = Message {
            room: Some("r1".into()),
            ..said(seq, "hi")
        };
        let mine = rows([said(seq, "hi")]);
        let theirs = rows([said(seq, "hi"), private.clone(), said(seq, "other")]);
        assert!(Arc::ptr_eq(&mine[0], &theirs[0]));
        assert!(!Arc::ptr_eq(&mine[0], &theirs[1]) && !Arc::ptr_eq(&mine[0], &theirs[2]));
        assert_eq!(
            messages(&theirs),
            [said(seq, "hi"), private, said(seq, "other")]
        );
        assert_eq!(messages(&mine), [said(seq, "hi")]);
    }

    #[test]
    fn a_message_goes_with_the_last_agent_that_holds_it() {
        let seq = 9_000_002;
        let mine = rows([said(seq, "hi")]);
        let theirs = rows([said(seq, "hi")]);
        drop(mine);
        tidy();
        assert_eq!(held_at(seq), 1);
        drop(theirs);
        tidy();
        assert_eq!(held_at(seq), 0);
    }
}
