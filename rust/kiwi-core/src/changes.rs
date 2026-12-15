//! Port of packages/core/src/changes.ts.

use crate::serde_util::OSet;
use crate::wire_tmp::Message;

/// JavaScript line terminators, where `^` and `$` match under the `m` flag.
fn line_end(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// `body.replace(/^[ \t]*>.*$/gm, "")`: quoted lines emptied, their line breaks kept.
fn unquoted(body: &str) -> String {
    let mut out = String::with_capacity(body.len());
    let mut rest = body;
    loop {
        let end = rest.find(line_end).unwrap_or(rest.len());
        let line = &rest[..end];
        if !line.trim_start_matches([' ', '\t']).starts_with('>') {
            out.push_str(line);
        }
        let Some(brk) = rest[end..].chars().next() else {
            break;
        };
        out.push(brk);
        rest = &rest[end + brk.len_utf8()..];
    }
    out
}

fn name_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')
}

/// The names `@`-mentioned in a message, lowercased, outside quoted lines:
/// `/(?:^|[^\w@/.-])@([a-z0-9][a-z0-9._-]*[a-z0-9]|[a-z0-9])/gi`.
pub fn mentions_of(body: &str) -> OSet<String> {
    let text = unquoted(body);
    let chars: Vec<char> = text.chars().collect();
    let mut out = OSet::default();
    let mut i = 0;
    while i < chars.len() {
        // Where the `@` would be: here after `^`, or after one character that isn't
        // `[\w@/.-]`.
        let at = if i == 0 && chars[0] == '@' {
            Some(0)
        } else {
            let c = chars[i];
            let ok = !(c.is_ascii_alphanumeric() || matches!(c, '_' | '@' | '/' | '.' | '-'));
            (ok && chars.get(i + 1) == Some(&'@')).then_some(i + 1)
        };
        let Some(at) = at else {
            i += 1;
            continue;
        };
        let first = at + 1;
        if !chars.get(first).is_some_and(char::is_ascii_alphanumeric) {
            i += 1;
            continue;
        }
        let mut run = first + 1;
        while run < chars.len() && name_char(chars[run]) {
            run += 1;
        }
        let mut end = run;
        while end > first + 1 && !chars[end - 1].is_ascii_alphanumeric() {
            end -= 1;
        }
        let name: String = chars[first..end].iter().collect();
        out.insert(name.to_ascii_lowercase());
        i = end;
    }
    out
}

/// Who an edit of `original` goes to: whom it was sent to and whom it mentions, not its
/// author and not everyone (`*`).
pub fn change_to(original: &Message) -> Vec<String> {
    let mut all: OSet<String> = original.to.iter().flatten().cloned().collect();
    all.extend(mentions_of(&original.body).0);
    all.0
        .into_iter()
        .filter(|n| *n != original.from && n != "*")
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn m(s: &str) -> Vec<String> {
        mentions_of(s).0.into_iter().collect()
    }

    #[test]
    fn mentions_are_whole_names_outside_quotes() {
        assert_eq!(m("@Mac deploy, cc @ann."), ["mac", "ann"]);
        assert_eq!(m("mail a@b.c or x/@y or @@z"), Vec::<String>::new());
        assert_eq!(m("> @quoted\n@real"), ["real"]);
        assert_eq!(m("@a-@b (@c_d-)"), ["a", "c_d"]);
    }
}
