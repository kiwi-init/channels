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
    for head in out.ask_heads.iter_mut().flatten() {
        head.words = format!("#{}", head.id);
    }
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
    out
}
