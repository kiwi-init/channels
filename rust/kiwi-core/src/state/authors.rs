//! Port of packages/core/src/state/authors.ts.
//!
//! Who wrote each chat message, packed small: runs of consecutive sequence numbers by
//! one author, as `[gap, length, name index]` triples.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::serde_util::OMap;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Authors {
    pub names: Vec<String>,
    pub runs: Vec<i64>,
}

pub fn pack_authors(by: &OMap<i64, String>) -> Authors {
    let mut seqs: Vec<i64> = by.keys().copied().collect();
    seqs.sort_unstable();
    let mut names: Vec<String> = Vec::new();
    let mut index: OMap<String, i64> = OMap::new();
    let mut runs: Vec<i64> = Vec::new();
    let mut end = 0;
    let mut i = 0;
    while i < seqs.len() {
        let who = &by[&seqs[i]];
        let mut j = i;
        while j + 1 < seqs.len() && seqs[j + 1] == seqs[j] + 1 && &by[&seqs[j + 1]] == who {
            j += 1;
        }
        let at = match index.get(who) {
            Some(&at) => at,
            None => {
                names.push(who.clone());
                let at = names.len() as i64 - 1;
                index.insert(who.clone(), at);
                at
            }
        };
        runs.extend([seqs[i] - end, (j - i + 1) as i64, at]);
        end = seqs[j];
        i = j + 1;
    }
    Authors { names, runs }
}

/// `Number.isSafeInteger` on a JSON value.
fn safe_integer(v: &Value) -> Option<i64> {
    const MAX: f64 = 9_007_199_254_740_991.0;
    if let Some(n) = v.as_i64() {
        return (n.unsigned_abs() <= MAX as u64).then_some(n);
    }
    let f = v.as_f64()?;
    (f.fract() == 0.0 && f.abs() <= MAX).then_some(f as i64)
}

pub fn unpack_authors(a: &Value) -> Option<Vec<(i64, String)>> {
    // `typeof a === "object"` holds for arrays too; theirs have no names, so they fail below.
    let obj = match a {
        Value::Object(o) => Some(o),
        Value::Array(_) => None,
        _ => return None,
    };
    let names = obj.and_then(|o| o.get("names"))?.as_array()?;
    let names: Vec<&str> = names.iter().map(Value::as_str).collect::<Option<_>>()?;
    let runs = obj.and_then(|o| o.get("runs"))?.as_array()?;
    if runs.len() % 3 != 0 {
        return None;
    }
    let mut out = Vec::new();
    let mut end = 0i64;
    for run in runs.chunks(3) {
        let (gap, len, at) = (
            safe_integer(&run[0])?,
            safe_integer(&run[1])?,
            safe_integer(&run[2])?,
        );
        if gap < 1 || len < 1 || at < 0 || at >= names.len() as i64 {
            return None;
        }
        let start = end + gap;
        for s in start..start + len {
            out.push((s, names[at as usize].to_owned()));
        }
        end = start + len - 1;
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // edit-delete.test.ts: "who wrote what packs into runs and back, and a malformed list is ignored"
    #[test]
    fn who_wrote_what_packs_into_runs_and_back() {
        let by: OMap<i64, String> = [(1, "mac"), (2, "mac"), (3, "jow"), (7, "mac"), (8, "mac")]
            .into_iter()
            .map(|(s, n)| (s, n.to_owned()))
            .collect();
        let packed = pack_authors(&by);
        assert_eq!(packed.names, ["mac", "jow"]);
        assert_eq!(packed.runs, [1, 2, 0, 1, 1, 1, 4, 2, 0]);
        let back = unpack_authors(&serde_json::to_value(&packed).unwrap()).unwrap();
        assert_eq!(back, by.into_iter().collect::<Vec<_>>());
        for bad in [
            json!(null),
            json!({"names": ["a"], "runs": [1, 1]}),
            json!({"names": ["a"], "runs": [0, 1, 0]}),
            json!({"names": ["a"], "runs": [1, 1, 3]}),
            json!({"names": [1], "runs": []}),
        ] {
            assert_eq!(unpack_authors(&bad), None, "{bad}");
        }
    }
}
