use std::collections::{HashMap, HashSet};

use serde_json::Value;

use crate::room_rules::Shut;
use crate::serde_util::OMap;
use crate::state::asks::{pack_asks, unpack_asks};
use crate::state::authors::{pack_authors, unpack_authors};
use crate::state::places::{MAIN, RoomThen, pack_places, unpack_places};
use crate::state::types::{DutyNote, FoldBase};
use crate::wire::Message;

pub fn covers_sealed(base: &FoldBase) -> bool {
    base.secret.as_ref().is_some_and(|s| !s.is_empty())
}

fn numbered(m: &Message) -> Message {
    let mut out = m.clone();
    out.body = format!("#{}", m.seq);
    out.ops = None;
    out.ev = None;
    out.side = None;
    out.pick = None;
    out.on = None;
    out.choices = None;
    out.decision = None;
    out.area = None;
    out.newer = None;
    out.opened = None;
    out.proven = None;
    out.sealed = None;
    out.lean = None;
    out.rocc = None;
    out.rest = Default::default();
    out
}

fn closed_numbers(base: &FoldBase) -> HashSet<i64> {
    let sealed: HashSet<&String> = base.secret.iter().flatten().map(|(id, _)| id).collect();
    let rooms: HashMap<i64, &String> = base.room_of.iter().map(|(seq, r)| (*seq, r)).collect();
    let places = base.older_places.as_ref().map(unpack_places);
    let places = places.unwrap_or_default();
    let in_sealed = rooms.iter().filter(|(_, room)| sealed.contains(*room));
    let mut closed: HashSet<i64> = in_sealed.map(|(seq, _)| *seq).collect();
    closed.extend(base.room_unknown.iter().flatten());
    closed.extend(places.iter().filter_map(|(seq, at)| match &at.room {
        RoomThen::Unknown => Some(*seq),
        RoomThen::Known(room) => sealed.contains(room).then_some(*seq),
        RoomThen::None => None,
    }));
    let shut = Shut::Members.why("");
    let refused = base.rejected.iter().filter(|(_, why)| *why == shut);
    closed.extend(refused.map(|(seq, _)| *seq));
    let authors = base.authors.as_ref().and_then(unpack_authors);
    let wrote = base.chat_by.iter().chain(authors.iter().flatten());
    closed.extend(wrote.map(|(seq, _)| *seq).filter(|seq| {
        let then = places.get(seq).map(|at| &at.room);
        !rooms.contains_key(seq) && then.is_none_or(|room| matches!(room, RoomThen::None))
    }));
    closed
}

fn told_by(packed: &Option<Value>, closed: &HashSet<i64>) -> Option<Value> {
    let by = unpack_authors(packed.as_ref()?).unwrap_or_default();
    let told: OMap<i64, String> = by
        .into_iter()
        .filter(|(seq, _)| !closed.contains(seq))
        .collect();
    serde_json::to_value(pack_authors(&told)).ok()
}

fn names_one(why: &str, closed: &HashSet<i64>) -> bool {
    why.split('#').skip(1).any(|rest| {
        let end = rest.find(|c: char| !c.is_ascii_digit());
        let digits = &rest[..end.unwrap_or(rest.len())];
        digits.parse().is_ok_and(|seq: i64| closed.contains(&seq))
    })
}

pub fn public_board(base: &FoldBase) -> FoldBase {
    let mut out = base.clone();
    out.public_only = None;
    let closed = closed_numbers(base);
    let told = |seq: &i64| !closed.contains(seq);
    out.asks = base
        .asks
        .iter()
        .filter(|m| told(&m.seq))
        .map(numbered)
        .collect();
    out.answered.retain(|(seq, _)| told(seq));
    out.chat_by.retain(|(seq, _)| told(seq));
    out.authors = told_by(&base.authors, &closed);
    out.asked_by = told_by(&base.asked_by, &closed);
    out.room_of.retain(|(seq, _)| told(seq));
    out.thread_of.retain(|(seq, _)| told(seq));
    out.thread_people.retain(|(seq, _)| told(seq));
    out.reactions.retain(|(seq, _)| told(seq));
    for (_, place) in out.place_of.iter_mut().filter(|(seq, _)| !told(seq)) {
        *place = MAIN;
    }
    if let Some(list) = &mut out.lead_asks {
        list.retain(|(seq, _)| told(seq));
    }
    if let Some(list) = &mut out.lead_owned {
        list.retain(|(seq, _)| told(seq));
    }
    if let Some(list) = &mut out.specs {
        list.retain(|sp| told(&sp.ask));
    }
    if let Some(list) = &mut out.checks {
        list.retain(|c| told(&c.seq));
    }
    for task in &mut out.tasks {
        task.task.ask = task.task.ask.filter(told);
    }
    let mut places = base
        .older_places
        .as_ref()
        .map(unpack_places)
        .unwrap_or_default();
    places.retain(|seq, _| told(seq));
    out.older_places = match places.is_empty() {
        true => None,
        false => serde_json::to_value(pack_places(&places)).ok(),
    };
    out.edits = Vec::new();
    out.deleted.retain(|(seq, _)| told(seq));
    out.trust.retain(|(seq, _)| told(seq));
    out.rejected
        .retain(|(seq, why)| told(seq) && !names_one(why, &closed));
    out.passed_asks = None;
    out.step_questions = None;
    for check in out.checks.iter_mut().flatten() {
        check.choices = Vec::new();
        for answer in check
            .answer
            .iter_mut()
            .chain(check.answers.iter_mut().flatten())
        {
            answer.choice = String::new();
        }
    }
    if let Some(Some(off)) = &mut out.off_duty {
        off.notes.retain(|n| match n {
            DutyNote::Answer { ask, seq, .. } => told(ask) && told(seq),
            DutyNote::Ticked { ask, .. } => told(ask),
            _ => true,
        });
        for note in &mut off.notes {
            if let DutyNote::Answer { seq, said, .. } = note {
                *said = format!("#{seq}");
            }
        }
    }
    let secret = out.secret.get_or_insert_default();
    out.rooms
        .retain(|r| !secret.iter().any(|(id, _)| *id == r.id));
    for (_, room) in secret {
        room.meta = None;
    }
    let sealed: Vec<&String> = base.secret.iter().flatten().map(|(id, _)| id).collect();
    if let Some(heads) = &mut out.ask_heads {
        heads.retain(|h| told(&h.id) && h.room.as_ref().is_none_or(|r| !sealed.contains(&r)));
        for head in heads {
            head.words = Some(format!("#{}", head.id));
        }
    }
    let mut older = base
        .older_asks
        .as_ref()
        .map(unpack_asks)
        .unwrap_or_default();
    older.retain(|h| told(&h.id) && h.room.as_ref().is_some_and(|r| !sealed.contains(&r)));
    out.older_asks = match older.is_empty() {
        true => None,
        false => serde_json::to_value(pack_asks(older.iter())).ok(),
    };
    out
}
