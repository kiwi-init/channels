//! Port of packages/core/src/membership.ts: the pure parts only.
//!
//! The member list is owner-signed records binding each name to a key. Sealing,
//! opening and signing records (makeRecord, sealRecord, readRecord, openRecord,
//! verifiedComputer, verifiedDevice, verifiedPerson) are I/O and crypto and live
//! elsewhere; what's here is the text and shape rules those use.
//!
//! Not ported yet: `nameKey`, `NAME_RE`, `handleFor`, `freeAgentName` and
//! `describeMember` need Unicode normalization (NFKC/NFKD) and the Unicode
//! general categories (`\p{L}`), which take a crate this module doesn't have yet.

use serde_json::Value;

use crate::js;
pub use crate::state::types::Runs;

/// Names nobody may be admitted under: they'd read as someone or something else.
pub const RESERVED_NAMES: [&str; 9] = [
    "human", "owner", "you", "me", "all", "everyone", "system", "kiwi", "admin",
];

pub const JOIN_BOX_MAX: usize = 256 * 1024;

/// `runs` as something sent or stored says it, if it reads as one: two short non-empty lines.
pub fn read_runs(x: &Value) -> Option<Runs> {
    let r = x.as_object()?;
    let harness = inline_value(r.get("harness"), 40);
    let model = inline_value(r.get("model"), 60);
    if !harness.is_empty() && !model.is_empty() {
        Some(Runs { harness, model })
    } else {
        None
    }
}

/// "claude-code · claude-fable-5-1": what runs an agent, in one line.
pub fn runs_line(r: Option<&Runs>) -> String {
    match r {
        Some(r) => format!("{} · {}", r.harness, r.model),
        None => String::new(),
    }
}

/// The characters `inlineText` turns into spaces: control and direction characters.
fn unsafe_inline(c: char) -> bool {
    matches!(c,
        '\u{0}'..='\u{1f}'
        | '\u{7f}'..='\u{9f}'
        | '\u{200b}'..='\u{200f}'
        | '\u{2028}'..='\u{202e}'
        | '\u{2060}'..='\u{2069}'
        | '\u{feff}')
}

/// Text someone else wrote, made safe for one line of agent-facing output: no
/// control or direction characters, no line breaks (so it can't pose as another
/// message), bounded length. `max` is in UTF-16 units and may be zero or negative,
/// which JavaScript's `slice` counts from the end. (TS default: 120.)
pub fn inline_text(s: &str, max: i64) -> String {
    let swapped: String = s
        .chars()
        .map(|c| if unsafe_inline(c) { ' ' } else { c })
        .collect();
    let mut flat = String::with_capacity(swapped.len());
    let mut in_space = false;
    for c in swapped.chars() {
        if js::is_space(c) {
            if !in_space {
                flat.push(' ');
            }
            in_space = true;
        } else {
            flat.push(c);
            in_space = false;
        }
    }
    let flat = js::trim(&flat);
    let len = js::len(flat) as i64;
    if len > max {
        let end = max - 1;
        let end = if end < 0 { (len + end).max(0) } else { end };
        format!("{}…", js::slice_to(flat, end as usize))
    } else {
        flat.to_string()
    }
}

/// `inlineText` over a value that may not be text: anything else reads as "".
pub fn inline_value(v: Option<&Value>, max: i64) -> String {
    match v {
        Some(Value::String(s)) => inline_text(s, max),
        _ => String::new(),
    }
}

/// How a person's device is marked on their record.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeviceAs {
    Desktop,
    Phone,
    Computer,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeviceMark {
    pub pk: Option<String>,
    pub label: String,
    pub as_: DeviceAs,
}

/// `device` as a record carries it, if it reads as one.
pub fn read_device_mark(x: &Value) -> Option<DeviceMark> {
    let d = x.as_object()?;
    let label = d.get("label")?.as_str()?;
    if js::len(label) > 64 {
        return None;
    }
    let pk = d
        .get("pk")
        .and_then(Value::as_str)
        .filter(|pk| js::len(pk) <= 64)
        .map(String::from);
    let as_ = match d.get("as").and_then(Value::as_str) {
        Some("desktop") => DeviceAs::Desktop,
        Some("phone") => DeviceAs::Phone,
        Some("computer") => DeviceAs::Computer,
        _ => return None,
    };
    Some(DeviceMark {
        pk,
        label: label.to_string(),
        as_,
    })
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FromMark {
    pub pk: String,
    pub label: String,
}

/// `from` as a record carries it: the computer's key and the label its person gave it.
pub fn read_from(x: &Value) -> Option<FromMark> {
    let f = x.as_object()?;
    let pk = f.get("pk")?.as_str()?;
    let label = f.get("label")?.as_str()?;
    if js::len(pk) <= 64 && js::len(label) <= 64 {
        Some(FromMark {
            pk: pk.into(),
            label: label.into(),
        })
    } else {
        None
    }
}

/// A record's later role: the role (None for none), the rules likewise (outer None:
/// unchanged), and where it took effect.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LaterRole {
    pub role: Option<String>,
    pub about: Option<Option<String>>,
    pub since: i64,
}

/// `Number.isInteger(x)` for a JSON value, as the i64 it is.
fn integer(v: Option<&Value>) -> Option<i64> {
    let v = v?;
    if let Some(i) = v.as_i64() {
        return Some(i);
    }
    let f = v.as_f64()?;
    (f.is_finite() && f.trunc() == f).then_some(f as i64)
}

/// A record's later role, if it reads as one: a role string (or null for none), rules
/// likewise, and where it took effect.
pub fn read_later_role(x: &Value) -> Option<LaterRole> {
    let r = x.as_object()?;
    let ok_text = |v: Option<&Value>, max: usize| match v {
        Some(Value::Null) => true,
        Some(Value::String(s)) => js::len(s) <= max,
        _ => false,
    };
    let since = integer(r.get("since"))?;
    let about = r.get("about");
    if !ok_text(r.get("role"), 200) || (about.is_some() && !ok_text(about, 2000)) {
        return None;
    }
    let text = |v: Option<&Value>| v.and_then(Value::as_str).map(String::from);
    Some(LaterRole {
        role: text(r.get("role")),
        about: about.map(|a| text(Some(a))),
        since,
    })
}

#[cfg(test)]
mod tests {
    //! Ported from test/runs.test.ts and test/text-sanitizers.test.ts (the inlineText parts).
    use super::*;
    use serde_json::json;

    #[test]
    fn runs_reads_only_as_two_short_non_empty_lines() {
        let r = |h: &str, m: &str| {
            Some(Runs {
                harness: h.into(),
                model: m.into(),
            })
        };
        assert_eq!(
            read_runs(&json!({"harness": "codex", "model": "gpt-6.1-sol"})),
            r("codex", "gpt-6.1-sol")
        );
        assert_eq!(read_runs(&json!({"harness": "codex"})), None);
        assert_eq!(read_runs(&json!({"harness": "", "model": "x"})), None);
        assert_eq!(read_runs(&json!("codex gpt")), None);
        assert_eq!(
            read_runs(&json!({"harness": "a\nb", "model": "m".repeat(100)})),
            r("a b", &format!("{}…", "m".repeat(59)))
        );
        assert_eq!(
            runs_line(r("claude-code", "claude-fable-5-1").as_ref()),
            "claude-code · claude-fable-5-1"
        );
        assert_eq!(runs_line(None), "");
    }

    #[test]
    fn inline_text_retains_its_character_whitespace_and_ellipsis_policies() {
        assert_eq!(inline_text("a  b\u{202e}c", 120), "a b c");
        assert_eq!(inline_text("abcdef", 4), "abc…");
        assert_eq!(inline_text(" one\t\n\u{0}two ", 120), "one two");
        assert_eq!(inline_text("abc", 0), "ab…");
        assert_eq!(inline_text("abc", -1), "a…");
        assert_eq!(inline_text("", -1), "…");
        assert_eq!(inline_value(Some(&json!(42)), 120), "");
    }

    #[test]
    fn record_marks_read_only_as_their_shapes() {
        assert_eq!(
            read_from(&json!({"pk": "k", "label": "mac"})),
            Some(FromMark {
                pk: "k".into(),
                label: "mac".into()
            })
        );
        assert_eq!(read_from(&json!({"pk": "k"})), None);
        assert_eq!(
            read_device_mark(&json!({"label": "phone", "as": "phone", "pk": 3})),
            Some(DeviceMark {
                pk: None,
                label: "phone".into(),
                as_: DeviceAs::Phone
            })
        );
        assert_eq!(read_device_mark(&json!({"label": "x", "as": "tv"})), None);
        assert_eq!(
            read_later_role(&json!({"role": null, "since": 4})),
            Some(LaterRole {
                role: None,
                about: None,
                since: 4
            })
        );
        assert_eq!(
            read_later_role(&json!({"role": "r", "about": null, "since": 4.0})),
            Some(LaterRole {
                role: Some("r".into()),
                about: Some(None),
                since: 4
            })
        );
        assert_eq!(read_later_role(&json!({"since": 4})), None);
        assert_eq!(read_later_role(&json!({"role": "r", "since": 4.5})), None);
    }
}
