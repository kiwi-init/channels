use super::folds::Folds;
use super::turns::Turns;
use kiwi_core::wire::Message;
use std::borrow::Borrow;
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, MutexGuard, Weak};

pub(super) type Row = Arc<Message>;

#[derive(Default)]
struct Held {
    by_seq: BTreeMap<i64, Vec<Weak<Message>>>,
    tidy_at: usize,
}

#[derive(Clone, Copy)]
pub(super) struct Beginning {
    pub relay: i64,
    pub usable: i64,
}

#[derive(Default)]
pub(super) struct Pool {
    held: Mutex<Held>,
    beginning: Mutex<Option<Beginning>>,
    pub(super) folds: Folds,
    pub(super) turns: Turns,
}

const TIDY_FROM: usize = 4_096;

static POOLS: Mutex<BTreeMap<String, Weak<Pool>>> = Mutex::new(BTreeMap::new());

impl Held {
    fn same(&self, m: &Message) -> Option<Row> {
        let same_seq = self.by_seq.get(&m.seq)?;
        same_seq
            .iter()
            .filter_map(Weak::upgrade)
            .find(|r| **r == *m)
    }

    fn add(&mut self, row: &Row) -> Row {
        if let Some(same) = self.same(row) {
            return same;
        }
        let same_seq = self.by_seq.entry(row.seq).or_default();
        same_seq.retain(|r| r.strong_count() > 0);
        same_seq.push(Arc::downgrade(row));
        row.clone()
    }

    fn tidy(&mut self) {
        self.by_seq.retain(|_, same_seq| {
            same_seq.retain(|r| r.strong_count() > 0);
            !same_seq.is_empty()
        });
        self.tidy_at = TIDY_FROM.max(self.by_seq.len() * 2);
    }
}

impl Pool {
    pub(super) fn of(room: &str) -> Arc<Pool> {
        #[cfg(test)]
        let room = &format!("{room} {:?}", std::thread::current().id());
        let mut pools = POOLS.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(pool) = pools.get(room).and_then(Weak::upgrade) {
            return pool;
        }
        pools.retain(|_, pool| pool.strong_count() > 0);
        let pool = Arc::new(Pool::default());
        pools.insert(room.to_string(), Arc::downgrade(&pool));
        pool
    }

    fn held(&self) -> MutexGuard<'_, Held> {
        self.held.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(super) fn begins(&self, at: Beginning) {
        *self.beginning.lock().unwrap_or_else(|e| e.into_inner()) = Some(at);
    }

    pub(super) fn beginning(&self) -> Option<Beginning> {
        *self.beginning.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(super) fn rows(&self, messages: Vec<Message>) -> Vec<Row> {
        self.share(messages, |m| m)
    }

    pub(super) fn rows_of(&self, messages: &[Message]) -> Vec<Row> {
        self.share(messages.iter().collect(), Message::clone)
    }

    fn share<M: Borrow<Message>>(&self, messages: Vec<M>, own: impl Fn(M) -> Message) -> Vec<Row> {
        let same: Vec<Option<Row>> = {
            let held = self.held();
            messages.iter().map(|m| held.same(m.borrow())).collect()
        };
        let mine: Vec<(bool, Row)> = messages
            .into_iter()
            .zip(same)
            .map(|(m, same)| match same {
                Some(row) => (false, row),
                None => (true, Arc::new(own(m))),
            })
            .collect();
        let mut held = self.held();
        let rows = mine
            .iter()
            .map(|(new, row)| match new {
                true => held.add(row),
                false => row.clone(),
            })
            .collect();
        if held.by_seq.len() > held.tidy_at.max(TIDY_FROM) {
            held.tidy();
        }
        drop(held);
        rows
    }

    pub(super) fn tidy(&self) {
        self.held().tidy();
    }
}

pub(super) fn messages(rows: &[Row]) -> Vec<Message> {
    rows.iter().map(|r| Message::clone(r)).collect()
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

    #[test]
    fn only_messages_equal_as_a_whole_are_held_once() {
        let pool = Pool::of("equal");
        let private = Message {
            room: Some("r1".into()),
            ..said(1, "hi")
        };
        let mine = pool.rows(vec![said(1, "hi"), said(1, "hi")]);
        let all = [said(1, "hi"), private, said(1, "other")];
        let theirs = Pool::of("equal").rows_of(&all);
        assert!(Arc::ptr_eq(&mine[0], &mine[1]) && Arc::ptr_eq(&mine[0], &theirs[0]));
        assert!(!Arc::ptr_eq(&mine[0], &theirs[1]) && !Arc::ptr_eq(&mine[0], &theirs[2]));
        assert_eq!(messages(&theirs), all);
        assert_eq!(messages(&mine), [said(1, "hi"), said(1, "hi")]);
    }

    #[test]
    fn channels_share_nothing_and_a_pool_goes_with_its_last_agent() {
        let (one, other) = (Pool::of("one"), Pool::of("other"));
        let a = one.rows(vec![said(1, "hi")]);
        let b = other.rows(vec![said(1, "hi")]);
        assert!(!Arc::ptr_eq(&a[0], &b[0]));
        let gone = Arc::downgrade(&one);
        drop(one);
        assert!(gone.upgrade().is_none());
        assert_eq!(Pool::of("one").held().by_seq.len(), 0);
    }

    #[test]
    fn a_message_goes_with_the_last_agent_that_holds_it() {
        let pool = Pool::of("last");
        let mine = pool.rows(vec![said(1, "hi")]);
        let theirs = pool.rows(vec![said(1, "hi")]);
        drop(mine);
        pool.tidy();
        assert_eq!(pool.held().by_seq.len(), 1);
        drop(theirs);
        pool.tidy();
        assert_eq!(pool.held().by_seq.len(), 0);
    }
}
