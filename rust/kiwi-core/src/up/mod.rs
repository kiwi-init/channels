//! `channels channel up` (old `kiwi up`): the pure parts of bringing this computer's seats back
//! after a restart. Ported from src/up/*.ts and packages/core/src/up-outcome.ts; the daemon
//! (kiwi-daemon `cmds::up`) does the reading, probing and launching.

pub mod all;
pub mod launch;
pub mod launch_record;
pub mod liveness;
pub mod outcome;
pub mod plan;
pub mod ready;
pub mod running;
pub mod select;

use serde_json::{Map, Value};

/// One seat record from config.json's bindings, kept as plain JSON.
pub type Record = Map<String, Value>;

/// A string field of a record.
pub fn s<'a>(b: &'a Record, k: &str) -> Option<&'a str> {
    b.get(k).and_then(Value::as_str)
}

/// A number field of a record, as JS reads it (fractions dropped).
pub fn n(b: &Record, k: &str) -> Option<i64> {
    b.get(k)
        .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f as i64)))
}

/// JS truthiness of a field.
pub fn truthy(b: &Record, k: &str) -> bool {
    match b.get(k) {
        None | Some(Value::Null) => false,
        Some(Value::Bool(x)) => *x,
        Some(Value::Number(x)) => x.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(x)) => !x.is_empty(),
        Some(_) => true,
    }
}

/// Every seat record in config order, with the folder it is bound to.
pub fn placed(cfg: &Map<String, Value>) -> Vec<(String, Record)> {
    let Some(bindings) = cfg.get("bindings").and_then(Value::as_object) else {
        return vec![];
    };
    bindings
        .iter()
        .flat_map(|(dir, v)| {
            let list: Vec<Record> = match v {
                Value::Array(a) => a.iter().filter_map(Value::as_object).cloned().collect(),
                Value::Object(o) => vec![o.clone()],
                _ => vec![],
            };
            list.into_iter().map(move |r| (dir.clone(), r))
        })
        .collect()
}

/// Every record of one seat (`recordsOf`).
pub fn records_of(cfg: &Map<String, Value>, alias: &str, as_: &str) -> Vec<Record> {
    placed(cfg)
        .into_iter()
        .filter(|(_, b)| s(b, "alias") == Some(alias) && s(b, "as") == Some(as_))
        .map(|(_, b)| b)
        .collect()
}

/// The channels config.json knows.
pub fn has_channel(cfg: &Map<String, Value>, alias: &str) -> bool {
    cfg.get("channels")
        .and_then(Value::as_object)
        .and_then(|c| c.get(alias))
        .is_some_and(|v| !v.is_null())
}
