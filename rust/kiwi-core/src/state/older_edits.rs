//! Port of packages/core/src/state/older-edits.ts.

use std::collections::BTreeMap;

use serde_json::Value;

use crate::checks::safe_integer;
use crate::serde_util::OMap;
use crate::state::people::same_author;
use crate::state::types::{ChannelState, Edit};
use crate::wire::Message;

pub const MISSED_EDIT: &str = "edited since, but the new words can't be read here";

pub fn pack_edits(of: &OMap<i64, i64>) -> Vec<i64> {
    let mut pairs: Vec<(i64, i64)> = of.iter().map(|(seq, edit)| (*seq, *edit)).collect();
    pairs.sort_unstable();
    let mut last = 0;
    let mut packed = Vec::with_capacity(pairs.len() * 2);
    for (seq, edit) in pairs {
        packed.extend([seq - last, edit - seq]);
        last = seq;
    }
    packed
}

pub fn unpack_edits(packed: Option<&Value>) -> Option<OMap<i64, i64>> {
    let list = packed?.as_array()?;
    if list.len() % 2 != 0 {
        return None;
    }
    let steps = list
        .iter()
        .map(|x| safe_integer(Some(x)).filter(|x| *x > 0));
    let steps: Vec<i64> = steps.collect::<Option<_>>()?;
    let mut of = OMap::new();
    let mut seq: i64 = 0;
    for pair in steps.chunks_exact(2) {
        seq = seq.saturating_add(pair[0]);
        of.insert(seq, seq.saturating_add(pair[1]));
    }
    Some(of)
}

pub fn edits_end_by(packed: Option<&Value>, n: i64) -> bool {
    unpack_edits(packed).is_none_or(|of| of.values().all(|edit| *edit <= n))
}

pub fn edits_among(state: &ChannelState, messages: &[Message]) -> OMap<i64, Edit> {
    let mut all = state.edits.clone();
    if state.older_edits.is_empty() {
        return all;
    }
    let writers: BTreeMap<i64, &str> = messages
        .iter()
        .filter(|m| state.older_edits.contains_key(&m.seq))
        .map(|m| (m.seq, m.from.as_str()))
        .collect();
    for m in messages.iter().filter(|m| m.sig_ok) {
        let Some(ev) = m.ev.as_ref() else { continue };
        let op = ev.get("op").and_then(Value::as_str);
        let (Some("msg.edit"), Some(line), Some(body)) = (
            op,
            safe_integer(ev.get("seq")),
            ev.get("body").and_then(Value::as_str),
        ) else {
            continue;
        };
        let accepted = state.older_edits.get(&line) == Some(&m.seq);
        let theirs = writers.get(&line).is_some_and(|writer| {
            same_author(state.members.get(*writer), state.members.get(&m.from))
        });
        if accepted && theirs {
            all.insert(
                line,
                Edit {
                    body: body.to_owned(),
                    at: m.rts.unwrap_or(m.ts),
                    seq: m.seq,
                },
            );
        }
    }
    all
}

pub fn missed_edit(state: &ChannelState, seq: i64) -> Option<i64> {
    if state.edits.contains_key(&seq) || state.deleted.contains_key(&seq) {
        return None;
    }
    state.older_edits.get(&seq).copied()
}
