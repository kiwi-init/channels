use super::rows::{Pool, Row};
use kiwi_core::ChannelState;
use kiwi_core::state::fold::{is_question, starts_after};
use kiwi_core::state::fold_on::OpenFold;
use kiwi_core::state::types::{FoldBase, GuardFloor, RoomsFloor, Roster};
use kiwi_core::wire::Message;
use std::cmp::Reverse;
use std::sync::{Arc, Mutex, MutexGuard, Weak};

pub(super) struct Inputs<'a> {
    pub messages: &'a [Message],
    pub roster: &'a Roster,
    pub rooms_floor: Option<&'a RoomsFloor>,
    pub guard_floor: Option<&'a GuardFloor>,
    pub base: Option<&'a Arc<FoldBase>>,
}

impl<'a> Inputs<'a> {
    fn split(&self) -> (Vec<&'a Message>, &'a [Message]) {
        let floor = starts_after(self.base.map(|b| &**b));
        let at = self.messages.partition_point(|m| m.seq <= floor);
        let (below, above) = self.messages.split_at(at);
        (below.iter().filter(|m| is_question(m)).collect(), above)
    }
}

pub(super) struct Fold {
    open: OpenFold,
    asked_below: Vec<Row>,
    messages: Vec<Row>,
    roster: Roster,
    rooms_floor: Option<RoomsFloor>,
    guard_floor: Option<GuardFloor>,
    base: Option<Arc<FoldBase>>,
}

impl Fold {
    fn start(pool: &Pool, inputs: &Inputs, now: i64) -> (Fold, ChannelState) {
        let Inputs {
            messages,
            roster,
            rooms_floor,
            guard_floor,
            base,
        } = *inputs;
        let (open, state) = OpenFold::start(
            messages,
            roster,
            now,
            rooms_floor,
            guard_floor,
            base.map(|b| &**b),
        );
        let (below, above) = inputs.split();
        let fold = Fold {
            open,
            asked_below: pool.rows(below.into_iter().cloned().collect()),
            messages: pool.rows_of(above),
            roster: roster.clone(),
            rooms_floor: rooms_floor.cloned(),
            guard_floor: guard_floor.cloned(),
            base: base.cloned(),
        };
        (fold, state)
    }

    fn new_in<'a>(&self, inputs: &Inputs<'a>) -> Option<&'a [Message]> {
        let Inputs {
            messages: _,
            roster,
            rooms_floor,
            guard_floor,
            base,
        } = *inputs;
        let same_base = match (&self.base, base) {
            (Some(mine), Some(theirs)) => Arc::ptr_eq(mine, theirs),
            (mine, theirs) => mine.is_none() && theirs.is_none(),
        };
        if !same_base
            || self.roster != *roster
            || self.rooms_floor.as_ref() != rooms_floor
            || self.guard_floor.as_ref() != guard_floor
        {
            return None;
        }
        let (below, above) = inputs.split();
        let (folded, new) = above.split_at_checked(self.messages.len())?;
        let same = self.messages.last().map(|r| &**r) == folded.last()
            && self.asked_below.iter().map(|r| &**r).eq(below)
            && self.messages.iter().map(|r| &**r).eq(folded);
        same.then_some(new)
    }

    fn go_on(&mut self, pool: &Pool, inputs: &Inputs, now: i64) -> Option<ChannelState> {
        let new = self.new_in(inputs)?;
        let state = self.open.step(new, now)?;
        self.messages.extend(pool.rows_of(new));
        Some(state)
    }
}

pub(super) type Shared = Arc<Mutex<Fold>>;

#[derive(Default)]
pub(super) struct Folds {
    all: Mutex<Vec<Weak<Mutex<Fold>>>>,
}

impl Folds {
    fn all(&self) -> MutexGuard<'_, Vec<Weak<Mutex<Fold>>>> {
        self.all.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn longest_first(&self) -> Vec<Shared> {
        let live: Vec<Shared> = {
            let mut all = self.all();
            all.retain(|f| f.strong_count() > 0);
            all.iter().filter_map(Weak::upgrade).collect()
        };
        let mut by_length: Vec<(usize, Shared)> = live
            .into_iter()
            .filter_map(|f| {
                let length = f.lock().ok()?.messages.len();
                Some((length, f))
            })
            .collect();
        by_length.sort_by_key(|(length, _)| Reverse(*length));
        by_length.into_iter().map(|(_, f)| f).collect()
    }

    pub(super) fn state(&self, pool: &Pool, inputs: &Inputs, now: i64) -> (Shared, ChannelState) {
        for shared in self.longest_first() {
            let state = shared
                .lock()
                .ok()
                .and_then(|mut fold| fold.go_on(pool, inputs, now));
            if let Some(state) = state {
                return (shared, state);
            }
        }
        let (fold, state) = Fold::start(pool, inputs, now);
        let shared = Arc::new(Mutex::new(fold));
        self.all().push(Arc::downgrade(&shared));
        (shared, state)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use kiwi_core::state::fold::fold_with_base;
    use serde_json::{Value, json};

    fn message(seq: i64, more: Value) -> Message {
        let mut m = json!({
            "v": 1, "id": format!("m{seq}"), "from": "ann", "pk": "a", "kind": "msg",
            "body": format!("hi {seq}"), "ts": seq, "rts": seq, "seq": seq, "sigOk": true,
        });
        let more = more.as_object().unwrap().clone();
        m.as_object_mut().unwrap().extend(more);
        serde_json::from_value(m).unwrap()
    }

    fn log(upto: i64) -> Vec<Message> {
        (1..=upto).map(|seq| message(seq, json!({}))).collect()
    }

    fn roster(scope: &str) -> Roster {
        let ann = json!([{
            "name": "ann", "pk": "a", "owner": true, "at": 1, "active": true,
            "kind": "human", "scopes": [scope],
        }]);
        serde_json::from_value(ann).unwrap()
    }

    fn base_of(messages: &[Message]) -> Arc<FoldBase> {
        let mut base = None;
        let mut keep = |b| base = Some(b);
        fold_with_base(
            messages,
            &roster("post"),
            9,
            None,
            None,
            None,
            Some(&mut keep),
        );
        Arc::new(base.unwrap())
    }

    fn look(pool: &Pool, inputs: &Inputs) -> Shared {
        let (shared, state) = pool.folds.state(pool, inputs, 9);
        let whole = fold_with_base(
            inputs.messages,
            inputs.roster,
            9,
            inputs.rooms_floor,
            inputs.guard_floor,
            inputs.base.map(|b| &**b),
            None,
        );
        assert!(state == whole);
        shared
    }

    #[test]
    fn agents_share_a_state_only_when_everything_it_is_made_from_is_equal() {
        let pool = Pool::default();
        let (all, people) = (log(6), roster("post"));
        let plain = |messages| Inputs {
            messages,
            roster: &people,
            rooms_floor: None,
            guard_floor: None,
            base: None,
        };
        let mine = look(&pool, &plain(&all));
        assert!(Arc::ptr_eq(&mine, &look(&pool, &plain(&all))));

        let mut private = all.clone();
        private[2] = message(3, json!({ "room": "r1", "body": "for one agent only" }));
        let others = roster("ask");
        let rooms = RoomsFloor {
            list: vec![],
            since: 1,
        };
        let guard: GuardFloor =
            serde_json::from_value(json!({ "charter": null, "hold": null })).unwrap();
        let base = base_of(&all[..2]);
        let same_words = base_of(&all[..2]);
        let differs = [
            plain(&private),
            Inputs {
                roster: &others,
                ..plain(&all)
            },
            Inputs {
                rooms_floor: Some(&rooms),
                ..plain(&all)
            },
            Inputs {
                guard_floor: Some(&guard),
                ..plain(&all)
            },
            Inputs {
                base: Some(&base),
                ..plain(&all)
            },
            Inputs {
                base: Some(&same_words),
                ..plain(&all)
            },
        ];
        let mut held = vec![mine];
        for inputs in &differs {
            let theirs = look(&pool, inputs);
            assert!(held.iter().all(|f| !Arc::ptr_eq(f, &theirs)));
            held.push(theirs);
        }
        assert!(Arc::ptr_eq(&held[0], &look(&pool, &plain(&all))));
    }

    #[test]
    fn an_agent_behind_the_others_joins_them_when_it_has_caught_up() {
        let pool = Pool::default();
        let (all, people) = (log(6), roster("post"));
        let read_to = |n: usize| Inputs {
            messages: &all[..n],
            roster: &people,
            rooms_floor: None,
            guard_floor: None,
            base: None,
        };
        let ahead = look(&pool, &read_to(5));
        let behind = look(&pool, &read_to(3));
        assert!(!Arc::ptr_eq(&ahead, &behind));
        let own = Arc::downgrade(&behind);
        let behind = {
            let next = look(&pool, &read_to(6));
            drop(behind);
            next
        };
        assert!(Arc::ptr_eq(&ahead, &behind));
        assert!(own.upgrade().is_none());
        drop((ahead, behind));
        assert!(pool.folds.longest_first().is_empty());
    }

    #[test]
    fn unread_messages_below_the_base_part_agents_only_when_they_ask_something() {
        let pool = Pool::default();
        let (mut all, people) = (log(6), roster("post"));
        all[1] = message(2, json!({ "kind": "ask", "to": ["ann"] }));
        all.push(message(
            7,
            json!({ "kind": "event", "body": "", "ev": { "op": "ask.close", "ask": 2 } }),
        ));
        let base = base_of(&all[..4]);
        let with = |messages| Inputs {
            messages,
            roster: &people,
            rooms_floor: None,
            guard_floor: None,
            base: Some(&base),
        };
        let nothing_unread = look(&pool, &with(&all[4..]));
        let said_unread = look(&pool, &with(&all[2..]));
        let ask_unread = look(&pool, &with(&all[1..]));
        assert!(Arc::ptr_eq(&nothing_unread, &said_unread));
        assert!(!Arc::ptr_eq(&nothing_unread, &ask_unread));
        assert!(Arc::ptr_eq(&ask_unread, &look(&pool, &with(&all))));
    }

    #[test]
    fn without_a_base_a_damaged_row_at_zero_parts_agents_too() {
        let pool = Pool::default();
        let (all, people) = (log(3), roster("post"));
        let mut damaged = all.clone();
        damaged.insert(0, message(0, json!({})));
        let with = |messages| Inputs {
            messages,
            roster: &people,
            rooms_floor: None,
            guard_floor: None,
            base: None,
        };
        let whole = look(&pool, &with(&all));
        assert!(!Arc::ptr_eq(&whole, &look(&pool, &with(&damaged))));
    }

    #[test]
    fn a_state_whose_update_broke_off_is_used_by_nobody() {
        let pool = Pool::default();
        let (all, people) = (log(3), roster("post"));
        let inputs = Inputs {
            messages: &all,
            roster: &people,
            rooms_floor: None,
            guard_floor: None,
            base: None,
        };
        let broken = look(&pool, &inputs);
        let held = broken.clone();
        let broke_off = std::thread::spawn(move || {
            let _fold = held.lock().unwrap();
            panic!("the update breaks off");
        });
        assert!(broke_off.join().is_err());
        assert!(!Arc::ptr_eq(&broken, &look(&pool, &inputs)));
    }
}
