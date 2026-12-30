//! JSON text exactly as JavaScript writes it.
//!
//! [`stringify`] matches `JSON.stringify` (keys in insertion order, numbers in
//! JavaScript's shortest form such as `1e+21`), and [`canonical`] matches
//! `canonical()` in identity.ts (keys sorted by UTF-16 code units), which is
//! what every signature covers. Numbers go through `f64` first, as they do
//! after `JSON.parse`.

use serde_json::{Map, Number, Value};
use std::cmp::Ordering;
use std::fmt::Write;

/// `Number.prototype.toString()` for a finite number.
pub fn number(x: f64) -> String {
    if x == 0.0 {
        return "0".into();
    }
    if !x.is_finite() {
        return if x.is_nan() {
            "NaN".into()
        } else if x > 0.0 {
            "Infinity".into()
        } else {
            "-Infinity".into()
        };
    }
    // Rust's `{:e}` gives the shortest digits that round-trip, like ECMAScript's Number::toString.
    let sci = format!("{:e}", x.abs());
    let (mant, exp) = sci.split_once('e').expect("{:e} has an exponent");
    let digits: String = mant.chars().filter(|c| *c != '.').collect();
    let k = digits.len() as i32;
    let n = exp.parse::<i32>().expect("exponent is a number") + 1;
    let mut s = String::new();
    if x < 0.0 {
        s.push('-');
    }
    if k <= n && n <= 21 {
        s.push_str(&digits);
        s.extend(std::iter::repeat_n('0', (n - k) as usize));
    } else if 0 < n && n <= 21 {
        s.push_str(&digits[..n as usize]);
        s.push('.');
        s.push_str(&digits[n as usize..]);
    } else if -6 < n && n <= 0 {
        s.push_str("0.");
        s.extend(std::iter::repeat_n('0', (-n) as usize));
        s.push_str(&digits);
    } else {
        s.push_str(&digits[..1]);
        if k > 1 {
            s.push('.');
            s.push_str(&digits[1..]);
        }
        let e = n - 1;
        let _ = write!(s, "e{}{}", if e >= 0 { "+" } else { "-" }, e.abs());
    }
    s
}

fn num(n: &Number) -> String {
    number(n.as_f64().unwrap_or(f64::NAN))
}

/// A JSON string literal as `JSON.stringify` writes it.
pub fn string(s: &str, out: &mut String) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn scalar(v: &Value, out: &mut String) -> bool {
    match v {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => {
            let x = n.as_f64().unwrap_or(f64::NAN);
            // JSON.stringify writes NaN and Infinity as null.
            if x.is_finite() {
                out.push_str(&num(n))
            } else {
                out.push_str("null")
            }
        }
        Value::String(s) => string(s, out),
        _ => return false,
    }
    true
}

type Order<'a> = &'a dyn Fn(&str, &str) -> Ordering;

fn write(v: &Value, out: &mut String, order: Option<Order>) {
    if scalar(v, out) {
        return;
    }
    match v {
        Value::Array(a) => {
            out.push('[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write(x, out, order);
            }
            out.push(']');
        }
        Value::Object(m) => {
            out.push('{');
            let mut entries: Vec<(&String, &Value)> = m.iter().collect();
            if let Some(order) = order {
                entries.sort_by(|a, b| order(a.0, b.0));
            }
            for (i, (k, x)) in entries.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                string(k, out);
                out.push(':');
                write(x, out, order);
            }
            out.push('}');
        }
        _ => unreachable!(),
    }
}

/// JavaScript's `<` on strings: UTF-16 code units, not code points.
pub fn utf16_cmp(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// `JSON.stringify(value)`.
pub fn stringify(v: &Value) -> String {
    let mut out = String::new();
    write(v, &mut out, None);
    out
}

/// `canonical(value)` from identity.ts: object keys sorted, so signer and verifier hash the same bytes.
pub fn canonical(v: &Value) -> String {
    canonical_by(v, &utf16_cmp)
}

pub(crate) fn canonical_by(v: &Value, order: Order) -> String {
    let mut out = String::new();
    write(v, &mut out, Some(order));
    out
}

/// `JSON.parse(new TextDecoder().decode(bytes))`: bad UTF-8 becomes U+FFFD and a leading BOM is dropped.
pub fn parse_bytes(bytes: &[u8]) -> Option<Value> {
    crate::halves::Sent::from_bytes(bytes).map(|s| s.value)
}

/// `Number(x)` for a string, as the doc code reads numeric attributes.
pub fn number_of(s: &str) -> f64 {
    let t = s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    if t.is_empty() {
        return 0.0;
    }
    let radix = |p: &str, r: u32| {
        u64::from_str_radix(p, r)
            .map(|v| v as f64)
            .unwrap_or(f64::NAN)
    };
    if let Some(h) = t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) {
        return radix(h, 16);
    }
    if let Some(o) = t.strip_prefix("0o").or_else(|| t.strip_prefix("0O")) {
        return radix(o, 8);
    }
    if let Some(b) = t.strip_prefix("0b").or_else(|| t.strip_prefix("0B")) {
        return radix(b, 2);
    }
    let body = t.strip_prefix(['+', '-']).unwrap_or(t);
    if body == "Infinity" {
        return if t.starts_with('-') {
            f64::NEG_INFINITY
        } else {
            f64::INFINITY
        };
    }
    if !body
        .bytes()
        .all(|c| c.is_ascii_digit() || matches!(c, b'.' | b'e' | b'E' | b'+' | b'-'))
        || !body.starts_with(|c: char| c.is_ascii_digit() || c == '.')
    {
        return f64::NAN;
    }
    t.parse::<f64>().unwrap_or(f64::NAN)
}

/// A JavaScript number as a JSON value: whole numbers as integers, so `1700000000000` stays
/// `1700000000000` and not `1700000000000.0`.
pub fn num_value(x: f64) -> Value {
    if x.fract() == 0.0 && x.abs() <= 9_007_199_254_740_991.0 {
        Value::from(x as i64)
    } else {
        Number::from_f64(x).map_or(Value::Null, Value::Number)
    }
}

/// `serialize_with` for an `f64` field that holds a JavaScript number.
pub fn serialize_num<S: serde::Serializer>(x: &f64, s: S) -> Result<S::Ok, S::Error> {
    serde::Serialize::serialize(&num_value(*x), s)
}

/// An object as a JSON value, for building payloads by hand.
pub fn object(entries: impl IntoIterator<Item = (&'static str, Value)>) -> Value {
    Value::Object(
        entries
            .into_iter()
            .map(|(k, v)| (k.to_string(), v))
            .collect::<Map<_, _>>(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_like_javascript() {
        for (x, s) in [
            (1e21, "1e+21"),
            (1e20, "100000000000000000000"),
            (1e-7, "1e-7"),
            (0.000001, "0.000001"),
            (0.1, "0.1"),
            (-0.0, "0"),
            (5e-324, "5e-324"),
            (1.5, "1.5"),
            (-12.5, "-12.5"),
            (123456.0, "123456"),
            (1.7976931348623157e308, "1.7976931348623157e+308"),
        ] {
            assert_eq!(number(x), s);
        }
    }

    #[test]
    fn number_of_strings() {
        assert_eq!(number_of(" 12 "), 12.0);
        assert_eq!(number_of(""), 0.0);
        assert_eq!(number_of("0x10"), 16.0);
        assert!(number_of("12px").is_nan());
        assert!(number_of("inf").is_nan());
        assert_eq!(number_of("1e3"), 1000.0);
    }
}
