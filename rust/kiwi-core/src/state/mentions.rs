//! Port of packages/core/src/state/mentions.ts.

/// A name with `.`, `_` or `-` written under another label reads as a handle.
pub fn reads_as_handle(name: &str, label: &str) -> bool {
    label != name && name.contains(['.', '_', '-'])
}

/// Whether `@name` at UTF-16 offsets `start..end` of `text` stands alone: not inside a
/// URL query or anchor, and not followed (past trailing `._-`) by another `@` or a `/`.
pub fn bare_at(text: &str, start: usize, end: usize) -> bool {
    let units: Vec<u16> = text.encode_utf16().collect();
    let before = start
        .checked_sub(1)
        .and_then(|i| units.get(i).copied())
        .unwrap_or(b' ' as u16);
    if "=?&#:".encode_utf16().any(|c| c == before) {
        return false;
    }
    let after = units
        .get(end.min(units.len())..)
        .unwrap_or(&[])
        .iter()
        .copied()
        .find(|&c| !matches!(c, 0x2e | 0x5f | 0x2d))
        .unwrap_or(b' ' as u16);
    !"@/".encode_utf16().any(|c| c == after)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Named {
    pub name: String,
    pub label: String,
}

/// The member a raw `@name` means, dropping trailing `._-` one at a time (punctuation
/// after a mention). JavaScript drops the last UTF-16 unit; this drops the last character,
/// which differs only past a character outside the BMP, where the lookup stops anyway.
pub fn member_named(raw: &str, label_of: impl Fn(&str) -> Option<String>) -> Option<Named> {
    let mut name = raw;
    while !name.is_empty() {
        if let Some(label) = label_of(name) {
            return Some(Named {
                name: name.to_owned(),
                label,
            });
        }
        if !name.ends_with(['.', '_', '-']) {
            return None;
        }
        name = &name[..name.len() - 1];
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_mention_stands_alone() {
        assert!(bare_at("hi @ann", 3, 7));
        assert!(!bare_at("x?=@ann", 3, 7));
        assert!(!bare_at("@ann@b", 0, 4));
        assert!(!bare_at("@ann._/x", 0, 4));
        assert!(bare_at("@ann.", 0, 4));
        assert!(reads_as_handle("ann.b", "Ann"));
        assert!(!reads_as_handle("ann", "Ann"));
        let named = member_named("ann..", |n| (n == "ann").then(|| "Ann".to_owned()));
        assert_eq!(named.map(|n| n.name).as_deref(), Some("ann"));
        assert_eq!(member_named("annx", |_| None), None);
    }
}
