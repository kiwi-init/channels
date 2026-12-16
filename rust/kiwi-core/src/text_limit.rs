//! Port of packages/core/src/text-limit.ts.
//!
//! Text checks record what they refused (`missed`) while someone watches (`watch_misses`),
//! so a refusal can name the field and say what was wrong with it (`text_why`, `field_of`).
//! Nothing is recorded when nobody watches. TS keeps the watcher in a module variable; here
//! it is thread-local.

use std::cell::RefCell;

use serde_json::Value;

use crate::js;

/// What a check saw, enough to word the refusal and find the field it came from. A JS
/// `===` matches text, numbers, booleans and null by value and objects by identity, so an
/// object or array is kept as its address in the payload being checked.
#[derive(Debug, Clone, PartialEq)]
pub enum Seen {
    Undefined,
    Null,
    Bool(bool),
    Number(f64),
    Text(String),
    Object(usize),
}

impl Seen {
    fn of(x: Option<&Value>) -> Seen {
        match x {
            None => Seen::Undefined,
            Some(v) if std::ptr::eq(v, &crate::wire::UNDEFINED) => Seen::Undefined,
            Some(Value::Null) => Seen::Null,
            Some(Value::Bool(b)) => Seen::Bool(*b),
            Some(Value::Number(n)) => Seen::Number(n.as_f64().unwrap_or(f64::NAN)),
            Some(Value::String(s)) => Seen::Text(s.clone()),
            Some(v) => Seen::Object(std::ptr::from_ref(v) as usize),
        }
    }

    /// `v === value` for a value found in the payload.
    fn is(&self, v: &Value) -> bool {
        match (self, v) {
            (Seen::Null, Value::Null) => true,
            (Seen::Bool(a), Value::Bool(b)) => a == b,
            (Seen::Number(a), Value::Number(b)) => b.as_f64() == Some(*a),
            (Seen::Text(a), Value::String(b)) => a == b,
            (Seen::Object(a), Value::Array(_) | Value::Object(_)) => {
                *a == std::ptr::from_ref(v) as usize
            }
            _ => false,
        }
    }
}

/// `TextMiss`: a text check that failed.
#[derive(Debug, Clone, PartialEq)]
pub struct TextMiss {
    pub value: Seen,
    pub max: usize,
    pub one_line: bool,
}

thread_local! {
    static MISSES: RefCell<Option<Vec<TextMiss>>> = const { RefCell::new(None) };
}

/// `missed(miss)`: records a refused text while someone watches. Always `false`.
pub fn missed(x: Option<&Value>, max: usize, one_line: bool) -> bool {
    MISSES.with(|m| {
        if let Some(seen) = m.borrow_mut().as_mut() {
            seen.push(TextMiss {
                value: Seen::of(x),
                max,
                one_line,
            });
        }
    });
    false
}

/// Puts the outer watcher back when a watch ends.
struct Restore(Option<Vec<TextMiss>>);

impl Drop for Restore {
    fn drop(&mut self) {
        let was = self.0.take();
        MISSES.with(|m| *m.borrow_mut() = was);
    }
}

/// `watchMisses(run)`: runs `run`, returning its result and the texts it refused, in order.
pub fn watch_misses<T>(run: impl FnOnce() -> T) -> (T, Vec<TextMiss>) {
    let was = MISSES.with(|m| m.borrow_mut().replace(Vec::new()));
    let restore = Restore(was);
    let result = run();
    let seen = MISSES.with(|m| m.borrow_mut().take()).unwrap_or_default();
    drop(restore);
    (result, seen)
}

/// `textWhy(miss, field)`: what was wrong with a refused text.
pub fn text_why(miss: &TextMiss, field: &str) -> String {
    let Seen::Text(s) = &miss.value else {
        return format!("{field} must be text");
    };
    let n = js::len(s);
    if n > miss.max {
        return format!(
            "{field} is at most {} characters; this one is {n}",
            miss.max
        );
    }
    if miss.one_line && js::trim(s).is_empty() {
        return format!("{field} can't be blank");
    }
    if miss.one_line && s.contains(['\r', '\n']) {
        return format!("{field} is one line, with no line breaks");
    }
    format!("{field} is malformed")
}

/// A key JS orders as an array index (`Object.entries` lists those first, ascending).
fn array_index(k: &str) -> Option<u32> {
    if k == "0" {
        return Some(0);
    }
    if k.starts_with('0') || !k.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    k.parse::<u32>().ok().filter(|&n| n != u32::MAX)
}

/// `Object.entries(x)` order, for an object or an array.
fn entries(x: &Value) -> Vec<(String, &Value)> {
    match x {
        Value::Array(a) => a
            .iter()
            .enumerate()
            .map(|(i, v)| (i.to_string(), v))
            .collect(),
        Value::Object(o) => {
            let mut indexed: Vec<(u32, &String, &Value)> = o
                .iter()
                .filter_map(|(k, v)| array_index(k).map(|n| (n, k, v)))
                .collect();
            indexed.sort_by_key(|(n, _, _)| *n);
            indexed
                .into_iter()
                .map(|(_, k, v)| (k.clone(), v))
                .chain(
                    o.iter()
                        .filter(|(k, _)| array_index(k).is_none())
                        .map(|(k, v)| (k.clone(), v)),
                )
                .collect()
        }
        _ => Vec::new(),
    }
}

/// `fieldOf(x, value, depth)`: the dotted path, at most `depth` deep, of the first value in
/// `x` that is `value`.
pub fn field_of(x: &Value, value: &Seen, depth: usize) -> Option<String> {
    if depth == 0 || !(x.is_object() || x.is_array()) {
        return None;
    }
    for (key, v) in entries(x) {
        if value.is(v) {
            return Some(key);
        }
        if let Some(inner) = field_of(v, value, depth - 1) {
            return Some(format!("{key}.{inner}"));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn misses_are_kept_only_while_watched() {
        let v = json!("x");
        assert!(!missed(Some(&v), 0, false));
        let ((), seen) = watch_misses(|| {
            missed(Some(&v), 0, false);
            let ((), inner) = watch_misses(|| {
                missed(None, 3, true);
            });
            assert_eq!(inner.len(), 1);
        });
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].value, Seen::Text("x".into()));
    }

    #[test]
    fn why_names_the_fault() {
        let m = |v: Seen, max, one_line| TextMiss {
            value: v,
            max,
            one_line,
        };
        assert_eq!(
            text_why(&m(Seen::Number(5.0), 3, false), "a note"),
            "a note must be text"
        );
        assert_eq!(
            text_why(&m(Seen::Text("abcd".into()), 3, false), "a note"),
            "a note is at most 3 characters; this one is 4"
        );
        assert_eq!(
            text_why(&m(Seen::Text(" ".into()), 3, true), "a note"),
            "a note can't be blank"
        );
        assert_eq!(
            text_why(&m(Seen::Text("a\nb".into()), 3, true), "a note"),
            "a note is one line, with no line breaks"
        );
        assert_eq!(
            text_why(&m(Seen::Text("ab".into()), 3, false), "a note"),
            "a note is malformed"
        );
    }

    #[test]
    fn field_of_finds_by_value_or_identity() {
        let x = json!({"b": {"c": "hit"}, "2": "two", "1": [1, "hit"]});
        assert_eq!(
            field_of(&x, &Seen::Text("hit".into()), 3).as_deref(),
            Some("1.1")
        );
        assert_eq!(field_of(&x, &Seen::Text("hit".into()), 1), None);
        let inner = &x["b"];
        assert_eq!(
            field_of(&x, &Seen::of(Some(inner)), 1).as_deref(),
            Some("b")
        );
        assert_eq!(field_of(&x, &Seen::of(None), 3), None);
    }
}
