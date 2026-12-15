//! Small helpers that match JavaScript string semantics, so ported code
//! trims, splits and measures text exactly the way the TypeScript did.

/// JavaScript's `\s` (and what `String.prototype.trim` strips).
pub fn is_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

/// `s.trim()`.
pub fn trim(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// `s.trimStart()`.
pub fn trim_start(s: &str) -> &str {
    s.trim_start_matches(is_space)
}

/// `s.trimEnd()`.
pub fn trim_end(s: &str) -> &str {
    s.trim_end_matches(is_space)
}

/// `s.split(/\s+/)` after a trim, with empty words dropped.
pub fn words(s: &str) -> impl Iterator<Item = &str> {
    s.split(is_space).filter(|w| !w.is_empty())
}

/// `s.length`: UTF-16 code units.
pub fn len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `s.slice(0, n)` in UTF-16 code units. A cut through a surrogate pair
/// keeps the lone high half in JavaScript; here the whole character is dropped
/// since Rust strings can't hold half a pair.
pub fn slice_to(s: &str, n: usize) -> &str {
    let mut units = 0;
    for (i, c) in s.char_indices() {
        let w = c.len_utf16();
        if units + w > n {
            return &s[..i];
        }
        units += w;
    }
    s
}

/// `s.toLowerCase()`.
pub fn lower(s: &str) -> String {
    s.to_lowercase()
}

/// The order `localeCompare` (ICU root collation) gives printable ASCII, punctuation first.
const ICU_ASCII: &str = " _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$0123456789aAbBcCdDeEfFgGhHiIjJkKlLmMnNoOpPqQrRsStTuUvVwWxXyYzZ";

/// A character's primary weight (case folded) and whether it is upper case.
fn collation_key(c: char) -> (u32, bool) {
    // Letters share their lower case's place; case only breaks ties.
    match ICU_ASCII.find(c.to_ascii_lowercase()) {
        Some(i) => (i as u32 + 1, c.is_ascii_uppercase()),
        // Control characters are ignorable; anything else sorts after ASCII by code point.
        None if c.is_ascii_control() => (0, false),
        None => (1000 + c as u32, false),
    }
}

/// `a.localeCompare(b)` for the ids and paths kiwi compares: ICU root order on ASCII
/// (punctuation, then digits, then letters case-blind, lower case first on a tie);
/// other characters by code point after ASCII.
pub fn locale_compare(a: &str, b: &str) -> std::cmp::Ordering {
    let keys = |s: &str| -> Vec<(u32, bool)> {
        s.chars()
            .map(collation_key)
            .filter(|k| k.0 != 0 || k.1)
            .collect()
    };
    let (ka, kb) = (keys(a), keys(b));
    let primary = ka.iter().map(|k| k.0).cmp(kb.iter().map(|k| k.0));
    primary.then_with(|| ka.iter().map(|k| k.1).cmp(kb.iter().map(|k| k.1)))
}

/// `Number(digits)` for a run of ASCII digits: past i64 it saturates, as a JS number
/// would have lost precision anyway.
pub fn digits_number(digits: &str) -> i64 {
    digits
        .parse::<i64>()
        .unwrap_or_else(|_| digits.parse::<f64>().map_or(0, |f| f as i64))
}

/// `s.replace(/\s+/g, " ")`
pub fn collapse_space(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_space = false;
    for c in s.chars() {
        if is_space(c) {
            if !in_space {
                out.push(' ');
            }
            in_space = true;
        } else {
            out.push(c);
            in_space = false;
        }
    }
    out
}

/// `s.split(/[\s,]+/)`, keeping the empty ends JavaScript keeps.
pub fn split_space_comma(s: &str) -> Vec<&str> {
    let sep = |c: char| is_space(c) || c == ',';
    let mut out = Vec::new();
    let mut start = 0;
    let mut in_sep = false;
    let mut sep_start = 0;
    for (i, c) in s.char_indices() {
        if sep(c) {
            if !in_sep {
                sep_start = i;
                in_sep = true;
            }
        } else if in_sep {
            out.push(&s[start..sep_start]);
            start = i;
            in_sep = false;
        }
    }
    if in_sep {
        out.push(&s[start..sep_start]);
        out.push("");
    } else {
        out.push(&s[start..]);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trims_like_javascript() {
        assert_eq!(trim("\u{FEFF} a \u{3000}"), "a");
        assert_eq!(trim("\u{85}a"), "\u{85}a");
        assert_eq!(len("a😀"), 3);
        assert_eq!(slice_to("ab😀c", 3), "ab");
        assert_eq!(slice_to("ab😀c", 4), "ab😀");
    }

    #[test]
    fn locale_compare_sorts_like_icu() {
        let mut v = vec![
            "a-b", "ab", "a_b", "a.b", "a/b", "A", "a", "B", "b", "aB", "Ab", "a1", "a-",
        ];
        v.sort_by(|x, y| locale_compare(x, y));
        assert_eq!(
            v,
            [
                "a", "A", "a_b", "a-", "a-b", "a.b", "a/b", "a1", "ab", "aB", "Ab", "b", "B"
            ]
        );
    }
}
