use std::collections::{HashMap, HashSet};

use serde_json::{Value, json};

use crate::room_rules::Shut;
use crate::serde_util::OMap;
use crate::state::asks::{pack_asks, unpack_asks};
use crate::state::authors::{pack_authors, unpack_authors};
use crate::state::older_edits::{pack_edits, unpack_edits};
use crate::state::places::{MAIN, RoomThen, Whereabouts, pack_places, place_key, unpack_places};
use crate::state::types::{DutyNote, FoldBase, Place};
use crate::wire::{Message, Trust};

const LETTER_ROOM_RULES: i64 = 40;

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

fn inside_numbers(base: &FoldBase, places: &OMap<i64, Whereabouts>) -> HashSet<i64> {
    let sealed: HashSet<&String> = base.secret.iter().flatten().map(|(id, _)| id).collect();
    let older = places.iter().filter_map(|(seq, at)| match &at.room {
        RoomThen::Known(room) => Some((*seq, room)),
        _ => None,
    });
    let rooms = base.room_of.iter().map(|(seq, room)| (*seq, room));
    let inside = rooms.chain(older).filter(|(_, room)| sealed.contains(room));
    inside.map(|(seq, _)| seq).collect()
}

fn closed_numbers(
    base: &FoldBase,
    places: &OMap<i64, Whereabouts>,
    inside: &HashSet<i64>,
) -> HashSet<i64> {
    let rooms: HashMap<i64, &String> = base.room_of.iter().map(|(seq, r)| (*seq, r)).collect();
    let mut closed = inside.clone();
    closed.extend(base.room_unknown.iter().flatten());
    let lost = places
        .iter()
        .filter(|(_, at)| matches!(at.room, RoomThen::Unknown));
    closed.extend(lost.map(|(seq, _)| *seq));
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

fn counted_outside(
    before: &[(Place, i64, i64)],
    places: &OMap<i64, Whereabouts>,
    inside: &HashSet<i64>,
) -> Vec<(Place, i64, i64)> {
    let mut counts: OMap<String, (Place, i64, i64)> = before
        .iter()
        .map(|c| (place_key(&c.0), c.clone()))
        .collect();
    let mut main = counts
        .get(&place_key(&MAIN))
        .cloned()
        .unwrap_or((MAIN, 0, 0));
    let mut last_shown: HashMap<String, i64> = HashMap::new();
    for (seq, at) in places.iter().filter(|(seq, _)| !inside.contains(seq)) {
        let last = last_shown.entry(place_key(&at.place)).or_default();
        *last = (*last).max(*seq);
    }
    let hidden = places.iter().filter(|(seq, _)| inside.contains(seq));
    for (seq, at) in hidden.filter(|(_, at)| at.place != MAIN) {
        let key = place_key(&at.place);
        let Some((_, count, last)) = counts.get_mut(&key) else {
            continue;
        };
        *count -= 1;
        if last == seq {
            *last = last_shown.get(&key).copied().unwrap_or(0);
        }
        main.1 += 1;
        main.2 = main.2.max(*seq);
    }
    counts.insert(place_key(&MAIN), main);
    counts.values().filter(|c| c.1 > 0).cloned().collect()
}

fn names_one(why: &str, shut: impl Fn(i64) -> bool) -> bool {
    why.split('#').skip(1).any(|rest| {
        let end = rest.find(|c: char| !c.is_ascii_digit());
        let digits = &rest[..end.unwrap_or(rest.len())];
        digits.parse().is_ok_and(&shut)
    })
}

pub fn public_board(base: &FoldBase) -> FoldBase {
    let mut out = base.clone();
    out.public_only = None;
    let mut places = base
        .older_places
        .as_ref()
        .map(unpack_places)
        .unwrap_or_default();
    let inside = inside_numbers(base, &places);
    let closed = closed_numbers(base, &places, &inside);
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
    out.asked_by = told_by(&base.asked_by, &closed)
        .filter(|packed| unpack_authors(packed).is_some_and(|by| !by.is_empty()));
    out.room_of.retain(|(seq, _)| told(seq));
    out.thread_of.retain(|(seq, _)| told(seq));
    let (within, open): (Vec<_>, Vec<_>) =
        (base.thread_of.iter()).partition(|(seq, _)| inside.contains(seq));
    let open_roots: HashSet<i64> = open.iter().map(|(_, root)| *root).collect();
    let inside_roots: HashSet<i64> = within.iter().map(|(_, root)| *root).collect();
    let rooms_kept = base.rules.unwrap_or(0) >= LETTER_ROOM_RULES;
    let recent = || base.trust.iter().filter(|_| rooms_kept);
    let refused = recent().filter(|(_, t)| *t == Trust::Refused);
    let refused: HashSet<i64> = refused.map(|(seq, _)| *seq).collect();
    out.thread_people.retain(|(root, _)| {
        (told(root) || refused.contains(root))
            && (open_roots.contains(root) || !inside_roots.contains(root))
    });
    out.reactions.retain(|(seq, _)| told(seq));
    out.react_seqs.retain(told);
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
    let rooms = base.room_of.iter().map(|(seq, _)| *seq);
    let known: HashSet<i64> = rooms
        .chain(places.keys().copied())
        .chain(base.tasks.iter().map(|t| t.task.id))
        .chain(recent().map(|(seq, _)| *seq))
        .collect();
    out.rejected.retain(|(seq, why)| {
        let copied = covers_sealed(base) && why.starts_with("a copy of #");
        let shut = |n: i64| closed.contains(&n) || (copied && !known.contains(&n));
        told(seq) && !names_one(why, shut)
    });
    if let Some(before) = &base.places_before {
        out.places_before = Some(counted_outside(before, &places, &inside));
    }
    places.retain(|seq, _| told(seq));
    out.older_places = match places.is_empty() {
        true => None,
        false => serde_json::to_value(pack_places(&places)).ok(),
    };
    out.edits = Vec::new();
    out.older_edits = unpack_edits(base.older_edits.as_ref()).map(|mut of| {
        of.retain(|seq, _| told(seq));
        json!(pack_edits(&of))
    });
    out.deleted.retain(|(seq, _)| told(seq));
    out.trust.retain(|(seq, _)| told(seq));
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
