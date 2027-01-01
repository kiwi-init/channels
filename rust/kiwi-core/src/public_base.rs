use crate::state::asks::{pack_asks, unpack_asks};
use crate::state::types::{DutyNote, FoldBase};
use crate::wire::Message;

pub fn covers_sealed(base: &FoldBase) -> bool {
    base.secret.as_ref().is_some_and(|s| !s.is_empty())
}

fn numbered(m: &Message) -> Message {
    let mut out = m.clone();
    out.body = format!("#{}", m.seq);
    out.choices = None;
    out.decision = None;
    out.area = None;
    out.opened = None;
    out.proven = None;
    out.rest = Default::default();
    out
}

pub fn public_board(base: &FoldBase) -> FoldBase {
    let mut out = base.clone();
    out.public_only = None;
    out.asks = base.asks.iter().map(numbered).collect();
    out.edits = Vec::new();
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
    let unknown = |id: i64| base.room_unknown.iter().flatten().any(|seq| *seq == id);
    if let Some(heads) = &mut out.ask_heads {
        heads.retain(|h| !unknown(h.id) && h.room.as_ref().is_none_or(|r| !sealed.contains(&r)));
        for head in heads {
            head.words = Some(format!("#{}", head.id));
        }
    }
    let mut older = base
        .older_asks
        .as_ref()
        .map(unpack_asks)
        .unwrap_or_default();
    older.retain(|h| h.room.as_ref().is_some_and(|r| !sealed.contains(&r)));
    out.older_asks = match older.is_empty() {
        true => None,
        false => serde_json::to_value(pack_asks(older.iter())).ok(),
    };
    out
}
