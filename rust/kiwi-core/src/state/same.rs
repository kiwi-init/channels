//! Port of packages/core/src/state/same.ts.
//!
//! `same` is JavaScript structural equality over the values the fold keeps: `Map`s and
//! `Set`s compare in insertion order, plain objects by their own keys in any order, arrays
//! element by element, and `NaN` equals itself. Rust values reach it through serde: an
//! `OMap` writes its entries as an array, so order counts there exactly as for a `Map`,
//! and a struct writes an object, whose key order doesn't count.
//!
//! What JavaScript compares by identity (`a === b` on two objects) has no Rust meaning;
//! two distinct non-plain objects (`JsValue::Other`) are never the same.

use indexmap::IndexMap;
use serde::Serialize;
use serde_json::Value;

use crate::state::tracked::TrackedMap;

/// A JavaScript value, as far as `same` looks into it.
#[derive(Clone, Debug, PartialEq)]
pub enum JsValue {
    Undefined,
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<JsValue>),
    Object(IndexMap<String, JsValue>),
    Map(Vec<(JsValue, JsValue)>),
    Set(Vec<JsValue>),
    /// An object that isn't plain (a class instance, a `Date`, …).
    Other(String),
}

impl From<&Value> for JsValue {
    fn from(v: &Value) -> Self {
        match v {
            Value::Null => JsValue::Null,
            Value::Bool(b) => JsValue::Bool(*b),
            Value::Number(n) => JsValue::Number(n.as_f64().unwrap_or(f64::NAN)),
            Value::String(s) => JsValue::String(s.clone()),
            Value::Array(a) => JsValue::Array(a.iter().map(JsValue::from).collect()),
            Value::Object(o) => {
                JsValue::Object(o.iter().map(|(k, v)| (k.clone(), v.into())).collect())
            }
        }
    }
}

impl JsValue {
    fn is_object(&self) -> bool {
        matches!(
            self,
            JsValue::Array(_)
                | JsValue::Object(_)
                | JsValue::Map(_)
                | JsValue::Set(_)
                | JsValue::Other(_)
        )
    }

    fn is_nan(&self) -> bool {
        matches!(self, JsValue::Number(n) if n.is_nan())
    }

    /// `a === b` where neither is an object.
    fn strictly_equal(&self, b: &JsValue) -> bool {
        match (self, b) {
            (JsValue::Undefined, JsValue::Undefined) | (JsValue::Null, JsValue::Null) => true,
            (JsValue::Bool(x), JsValue::Bool(y)) => x == y,
            (JsValue::Number(x), JsValue::Number(y)) => x == y,
            (JsValue::String(x), JsValue::String(y)) => x == y,
            _ => false,
        }
    }
}

/// Told about a pair of objects first: `Some` decides, `None` looks inside.
pub type Leaf<'a> = &'a dyn Fn(&JsValue, &JsValue) -> Option<bool>;

pub fn same(a: &JsValue, b: &JsValue, leaf: Option<Leaf>) -> bool {
    if !a.is_object() || !b.is_object() {
        return a.strictly_equal(b) || (a.is_nan() && b.is_nan());
    }
    if let Some(told) = leaf.and_then(|f| f(a, b)) {
        return told;
    }
    match (a, b) {
        (JsValue::Map(x), JsValue::Map(y)) => {
            x.len() == y.len()
                && x.iter()
                    .zip(y)
                    .all(|((ka, va), (kb, vb))| same(ka, kb, leaf) && same(va, vb, leaf))
        }
        (JsValue::Map(_), _) => false,
        (JsValue::Set(x), JsValue::Set(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(p, q)| same(p, q, leaf))
        }
        (JsValue::Set(_), _) => false,
        (JsValue::Other(_), _) | (_, JsValue::Other(_) | JsValue::Map(_) | JsValue::Set(_)) => {
            false
        }
        (JsValue::Array(x), JsValue::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(p, q)| same(p, q, leaf))
        }
        (JsValue::Object(x), JsValue::Object(y)) => {
            x.iter()
                .all(|(k, v)| y.get(k).is_some_and(|w| same(v, w, leaf)))
                && y.keys().all(|k| x.contains_key(k))
        }
        _ => false,
    }
}

/// `same` over two Rust values, through their JSON shape.
pub fn same_as<T: Serialize + ?Sized>(a: &T, b: &T) -> bool {
    match (serde_json::to_value(a), serde_json::to_value(b)) {
        (Ok(x), Ok(y)) => same(&JsValue::from(&x), &JsValue::from(&y), None),
        _ => false,
    }
}

/// `same(a, b)` where either side may be missing (`undefined`).
pub fn same_opt<T: Serialize>(a: Option<&T>, b: Option<&T>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(x), Some(y)) => same_as(x, y),
        _ => false,
    }
}

/// The values of a tracked map, without marking it read whole.
pub fn quiet_values<K: std::hash::Hash + Eq + Clone, V>(
    map: &TrackedMap<K, V>,
) -> impl Iterator<Item = &V> {
    map.untracked().values()
}

/// The entries of a tracked map, without marking it read whole.
pub fn quiet_entries<K: std::hash::Hash + Eq + Clone, V>(
    map: &TrackedMap<K, V>,
) -> impl Iterator<Item = (&K, &V)> {
    map.untracked().iter()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn v(x: Value) -> JsValue {
        (&x).into()
    }

    #[test]
    fn plain_values_compare_by_content() {
        assert!(same(
            &v(json!({"a": 1, "b": [1, 2]})),
            &v(json!({"b": [1, 2], "a": 1})),
            None
        ));
        assert!(!same(
            &v(json!({"a": 1})),
            &v(json!({"a": 1, "b": null})),
            None
        ));
        assert!(!same(&v(json!([1, 2])), &v(json!([2, 1])), None));
        let m = |e: Vec<(i32, i32)>| {
            JsValue::Map(
                e.into_iter()
                    .map(|(k, v)| (JsValue::Number(k.into()), JsValue::Number(v.into())))
                    .collect(),
            )
        };
        assert!(same(
            &m(vec![(1, 2), (3, 4)]),
            &m(vec![(1, 2), (3, 4)]),
            None
        ));
        assert!(!same(
            &m(vec![(1, 2), (3, 4)]),
            &m(vec![(3, 4), (1, 2)]),
            None
        ));
        assert!(same(
            &JsValue::Number(f64::NAN),
            &JsValue::Number(f64::NAN),
            None
        ));
        assert!(!same(
            &JsValue::Other("Date".into()),
            &JsValue::Other("Date".into()),
            None
        ));
        let never: Leaf = &|_, _| Some(false);
        assert!(!same(&v(json!({})), &v(json!({})), Some(never)));
        assert!(same(&v(json!(1)), &v(json!(1)), Some(never)));
    }
}
