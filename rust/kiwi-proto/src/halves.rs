use crate::identity::verify_over;
use crate::json;
use serde_json::Value;

pub const MAX_DEPTH: usize = 127;

#[derive(Clone, Debug, PartialEq)]
pub struct Sent {
    pub value: Value,
    marked: Option<Marked>,
}

#[derive(Clone, Debug, PartialEq)]
struct Marked {
    value: Value,
    mark: char,
}

impl Sent {
    pub fn parse(text: &str) -> Option<Sent> {
        if let Ok(value) = serde_json::from_str(text) {
            return Some(Sent {
                value,
                marked: None,
            });
        }
        if !may_hold_half(text) {
            return None;
        }
        let mark = unused_mark(text)?;
        let marked = with_halves(text, |unit| format!("{mark}{unit:04x}"));
        Some(Sent {
            value: serde_json::from_str(&mended(text)).ok()?,
            marked: Some(Marked {
                value: serde_json::from_str(&marked).ok()?,
                mark,
            }),
        })
    }

    pub fn from_bytes(bytes: &[u8]) -> Option<Sent> {
        let text = String::from_utf8_lossy(bytes);
        Sent::parse(text.strip_prefix('\u{feff}').unwrap_or(&text))
    }

    pub fn without(mut self, field: &str) -> Sent {
        let kept = self.marked.as_mut().map(|m| &mut m.value);
        for value in std::iter::once(&mut self.value).chain(kept) {
            if let Some(o) = value.as_object_mut() {
                o.shift_remove(field);
            }
        }
        self
    }

    pub fn verify(&self) -> bool {
        match &self.marked {
            None => crate::identity::verify(&self.value),
            Some(m) => verify_over(&m.value, |rest| {
                let order = |a: &str, b: &str| units(a, m.mark).cmp(&units(b, m.mark));
                json::canonical_by(rest, &order).replace(m.mark, "\\u")
            }),
        }
    }
}

pub fn parse(text: &str) -> Option<Value> {
    Sent::parse(text).map(|s| s.value)
}

pub fn mended(text: &str) -> String {
    with_halves(text, |_| "\\ufffd".into())
}

pub fn too_deep(text: &str) -> bool {
    let (mut depth, mut deepest) = (0usize, 0usize);
    let (mut in_string, mut escaped) = (false, false);
    for b in text.bytes() {
        match b {
            _ if escaped => escaped = false,
            b'\\' if in_string => escaped = true,
            b'"' => in_string = !in_string,
            b'[' | b'{' if !in_string => {
                depth += 1;
                deepest = deepest.max(depth);
            }
            b']' | b'}' if !in_string => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    deepest > MAX_DEPTH && serde_json::from_str::<serde::de::IgnoredAny>(text).is_ok()
}

fn may_hold_half(text: &str) -> bool {
    text.contains("\\ud") || text.contains("\\uD")
}

fn unused_mark(text: &str) -> Option<char> {
    let lower = text.to_ascii_lowercase();
    ('\u{e000}'..='\u{f8ff}')
        .find(|c| !text.contains(*c) && !lower.contains(&format!("\\u{:04x}", *c as u32)))
}

fn units(s: &str, mark: char) -> Vec<u16> {
    let mut out = Vec::new();
    let mut rest = s.chars();
    while let Some(c) = rest.next() {
        if c == mark {
            let digits: String = rest.by_ref().take(4).collect();
            out.extend(u16::from_str_radix(&digits, 16));
        } else {
            out.extend(c.encode_utf16(&mut [0; 2]).iter());
        }
    }
    out
}

fn with_halves(text: &str, put: impl Fn(u32) -> String) -> String {
    let b = text.as_bytes();
    let unit = |at: usize| -> Option<u32> {
        if b.get(at..at + 2) != Some(b"\\u") {
            return None;
        }
        u32::from_str_radix(std::str::from_utf8(b.get(at + 2..at + 6)?).ok()?, 16).ok()
    };
    let mut out = String::with_capacity(text.len());
    let mut in_string = false;
    let mut i = 0;
    let mut copied = 0;
    while i < b.len() {
        match b[i] {
            b'"' => {
                in_string = !in_string;
                i += 1;
            }
            b'\\' if in_string => {
                let Some(u) = unit(i) else {
                    i += 2;
                    continue;
                };
                let paired = (0xD800..0xDC00).contains(&u)
                    && unit(i + 6).is_some_and(|l| (0xDC00..0xE000).contains(&l));
                if paired {
                    i += 12;
                } else if (0xD800..0xE000).contains(&u) {
                    out.push_str(&text[copied..i]);
                    out.push_str(&put(u));
                    i += 6;
                    copied = i;
                } else {
                    i += 6;
                }
            }
            _ => i += 1,
        }
    }
    out.push_str(&text[copied.min(text.len())..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::Identity;

    fn signed(body: &str) -> String {
        let id = Identity::generate("wren");
        let text = format!(r#"{{"body":"{body}","pk":"{}"}}"#, id.pk);
        let sig = id.sign_text(&text).unwrap();
        format!(r#"{},"sig":"{sig}"}}"#, &text[..text.len() - 1])
    }

    #[test]
    fn a_half_is_checked_as_it_was_sent_and_read_as_a_replacement() {
        for (sent, read) in [
            (r"a\ud83d", "a\u{fffd}"),
            (r"\ude00b", "\u{fffd}b"),
            (r"\ude00\ud83d", "\u{fffd}\u{fffd}"),
            ("\\ud83d😀", "\u{fffd}😀"),
            ("\u{e000}\\ud83d", "\u{e000}\u{fffd}"),
            (r"whole", "whole"),
        ] {
            let text = signed(sent);
            let got = Sent::parse(&text).unwrap();
            assert_eq!(got.value["body"], read);
            assert!(got.verify(), "{sent}");
        }
    }

    #[test]
    fn a_changed_half_fails_the_check() {
        let text = signed(r"a\ud83d");
        for other in [r"a\ud83e", r"a\ude00", r"a\ufffd", "a", "a\u{e000}d83d"] {
            let changed = text.replace(r"a\ud83d", other);
            assert!(!Sent::parse(&changed).unwrap().verify(), "{other}");
        }
        let whole = signed("a\u{fffd}");
        assert!(Sent::parse(&whole).unwrap().verify());
        let changed = whole.replace("a\u{fffd}", r"a\ud83d");
        assert!(!Sent::parse(&changed).unwrap().verify());
    }

    #[test]
    fn only_whole_json_past_the_limit_is_too_deep() {
        let nested = |n: usize| format!("{}{}", "[".repeat(n), "]".repeat(n));
        assert!(Sent::parse(&nested(MAX_DEPTH)).is_some());
        assert!(!too_deep(&nested(MAX_DEPTH)));
        for n in [MAX_DEPTH + 1, 1_000, 100_000] {
            assert_eq!(Sent::parse(&nested(n)), None, "{n}");
            assert!(too_deep(&nested(n)), "{n}");
        }
        assert!(too_deep(&nested(200).replacen("[]", r#"["\ud83d"]"#, 1)));
        for text in [
            "[".repeat(200),
            format!("\"{}\"", "[".repeat(200)),
            format!("{}x", nested(200)),
        ] {
            assert!(!too_deep(&text));
        }
    }

    #[test]
    fn text_that_is_no_json_stays_refused() {
        for text in ["{", r#"{"a":"\ud83d""#, r#"{"a":"\ud8"}"#, r#"{"a":1e400}"#] {
            assert_eq!(Sent::parse(text), None, "{text}");
        }
    }
}
