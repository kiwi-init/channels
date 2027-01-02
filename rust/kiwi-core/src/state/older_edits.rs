//! Port of packages/core/src/state/older-edits.ts.

use serde_json::Value;

use crate::checks::safe_integer;
use crate::serde_util::OMap;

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
