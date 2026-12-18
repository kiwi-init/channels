//! `new URL(s)` from the WHATWG URL standard, for the `http:` and `https:` URLs a ported rule
//! shows: the parsed URL's `href` and whether it carries a user name or password.
//!
//! What it leaves out, by design: every other scheme (a URL with one reads as `None`, as one
//! that doesn't parse does), and hosts that need IDNA: a host with a non-ASCII character
//! (after percent-decoding) or a label that starts `xn--` reads as `None`, where JavaScript
//! would map it through UTS #46 and Punycode. A `None` keeps a permission prompt in the
//! terminal, so this only ever shows less than TypeScript, never more.

use std::fmt::Write as _;

/// A parsed `http:` or `https:` URL.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HttpUrl {
    /// `url.href`
    pub href: String,
    /// `url.username || url.password`
    pub credentials: bool,
}

const fn hex_digit(c: char) -> Option<u32> {
    c.to_digit(16)
}

/// The C0 control percent-encode set and the extra characters of each set.
fn encode_into(out: &mut String, c: char, extra: &str) {
    let code = c as u32;
    if !(0x20..=0x7e).contains(&code) || extra.contains(c) {
        let mut buf = [0u8; 4];
        for b in c.encode_utf8(&mut buf).bytes() {
            let _ = write!(out, "%{b:02X}");
        }
    } else {
        out.push(c);
    }
}

const FRAGMENT_SET: &str = " \"<>`";
const SPECIAL_QUERY_SET: &str = " \"#<>'";
const PATH_SET: &str = " \"#<>?^`{}";

/// `percent-decode` then UTF-8 decode without BOM (lossy).
fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = |x: u8| (x as char).to_digit(16);
            if let (Some(h), Some(l)) = (
                b.get(i + 1).copied().and_then(hex),
                b.get(i + 2).copied().and_then(hex),
            ) {
                out.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// The IPv4 number parser; `Some(None)` is a number too big to hold.
fn ipv4_number(s: &str) -> Option<Option<u64>> {
    if s.is_empty() {
        return None;
    }
    let (digits, radix) = if s.len() >= 2 && (s.starts_with("0x") || s.starts_with("0X")) {
        (&s[2..], 16)
    } else if s.len() >= 2 && s.starts_with('0') {
        (&s[1..], 8)
    } else {
        (s, 10)
    };
    if digits.is_empty() {
        return Some(Some(0));
    }
    let mut n: Option<u64> = Some(0);
    for c in digits.chars() {
        let d = c.to_digit(radix)?;
        n = n
            .and_then(|n| n.checked_mul(u64::from(radix)))
            .and_then(|n| n.checked_add(u64::from(d)));
    }
    Some(n)
}

fn ends_in_number(host: &str) -> bool {
    let mut labels: Vec<&str> = host.split('.').collect();
    if labels.last() == Some(&"") {
        if labels.len() == 1 {
            return false;
        }
        labels.pop();
    }
    let last = labels.last().copied().unwrap_or("");
    if !last.is_empty() && last.bytes().all(|b| b.is_ascii_digit()) {
        return true;
    }
    ipv4_number(last).is_some()
}

fn ipv4(host: &str) -> Option<String> {
    let mut parts: Vec<&str> = host.split('.').collect();
    if parts.last() == Some(&"") && parts.len() > 1 {
        parts.pop();
    }
    if parts.len() > 4 {
        return None;
    }
    let numbers: Vec<Option<u64>> = parts
        .iter()
        .map(|p| ipv4_number(p))
        .collect::<Option<_>>()?;
    let n = numbers.len();
    for x in &numbers[..n - 1] {
        if x.is_none_or(|x| x > 255) {
            return None;
        }
    }
    let last = numbers[n - 1]?;
    if u128::from(last) >= 256u128.pow(5 - n as u32) {
        return None;
    }
    let mut v = u128::from(last);
    for (i, x) in numbers[..n - 1].iter().enumerate() {
        v += u128::from(x.unwrap_or(0)) * 256u128.pow(3 - i as u32);
    }
    Some(format!(
        "{}.{}.{}.{}",
        (v >> 24) & 255,
        (v >> 16) & 255,
        (v >> 8) & 255,
        v & 255
    ))
}

fn ipv6(input: &str) -> Option<String> {
    let c: Vec<char> = input.chars().collect();
    let at = |p: usize| c.get(p).copied();
    let mut address = [0u16; 8];
    let mut piece = 0usize;
    let mut compress: Option<usize> = None;
    let mut p = 0usize;
    if at(p) == Some(':') {
        if at(p + 1) != Some(':') {
            return None;
        }
        p += 2;
        piece += 1;
        compress = Some(piece);
    }
    while at(p).is_some() {
        if piece == 8 {
            return None;
        }
        if at(p) == Some(':') {
            if compress.is_some() {
                return None;
            }
            p += 1;
            piece += 1;
            compress = Some(piece);
            continue;
        }
        let mut value: u32 = 0;
        let mut length = 0;
        while length < 4 {
            let Some(d) = at(p).and_then(hex_digit) else {
                break;
            };
            value = value * 16 + d;
            p += 1;
            length += 1;
        }
        if at(p) == Some('.') {
            if length == 0 {
                return None;
            }
            p -= length;
            if piece > 6 {
                return None;
            }
            let mut seen = 0;
            while at(p).is_some() {
                let mut v4: Option<u32> = None;
                if seen > 0 {
                    if at(p) == Some('.') && seen < 4 {
                        p += 1;
                    } else {
                        return None;
                    }
                }
                at(p).filter(char::is_ascii_digit)?;
                while let Some(d) = at(p).filter(char::is_ascii_digit) {
                    let n = d.to_digit(10).unwrap_or(0);
                    v4 = match v4 {
                        None => Some(n),
                        Some(0) => return None,
                        Some(x) => Some(x * 10 + n),
                    };
                    if v4.is_some_and(|x| x > 255) {
                        return None;
                    }
                    p += 1;
                }
                address[piece] = address[piece]
                    .wrapping_mul(0x100)
                    .wrapping_add(v4.unwrap_or(0) as u16);
                seen += 1;
                if seen == 2 || seen == 4 {
                    piece += 1;
                }
            }
            if seen != 4 {
                return None;
            }
            break;
        } else if at(p) == Some(':') {
            p += 1;
            at(p)?;
        } else if at(p).is_some() {
            return None;
        }
        address[piece] = value as u16;
        piece += 1;
    }
    if let Some(comp) = compress {
        let mut swaps = piece - comp;
        piece = 7;
        while piece != 0 && swaps > 0 {
            address.swap(piece, comp + swaps - 1);
            piece -= 1;
            swaps -= 1;
        }
    } else if piece != 8 {
        return None;
    }
    // The first longest run of two or more zero pieces is written `::`.
    let mut best: Option<(usize, usize)> = None;
    let mut i = 0;
    while i < 8 {
        if address[i] == 0 {
            let start = i;
            while i < 8 && address[i] == 0 {
                i += 1;
            }
            let len = i - start;
            if len >= 2 && best.is_none_or(|(_, l)| len > l) {
                best = Some((start, len));
            }
        } else {
            i += 1;
        }
    }
    let mut out = String::from("[");
    let mut ignore0 = false;
    for (i, &x) in address.iter().enumerate() {
        if ignore0 && x == 0 {
            continue;
        }
        ignore0 = false;
        if best.map(|b| b.0) == Some(i) {
            out.push_str(if i == 0 { "::" } else { ":" });
            ignore0 = true;
            continue;
        }
        let _ = write!(out, "{x:x}");
        if i != 7 {
            out.push(':');
        }
    }
    out.push(']');
    Some(out)
}

/// The host parser for a special URL; `None` on failure or a host that needs IDNA.
fn host(input: &str) -> Option<String> {
    if let Some(inner) = input.strip_prefix('[') {
        return ipv6(inner.strip_suffix(']')?);
    }
    let domain = percent_decode(input);
    if !domain.is_ascii() {
        return None;
    }
    let ascii = domain.to_ascii_lowercase();
    if ascii.is_empty() || ascii.split('.').any(|l| l.starts_with("xn--")) {
        return None;
    }
    let forbidden = |c: char| (c as u32) <= 0x20 || c == '\u{7f}' || "#%/:<>?@[\\]^|".contains(c);
    if ascii.chars().any(forbidden) {
        return None;
    }
    if ends_in_number(&ascii) {
        return ipv4(&ascii);
    }
    Some(ascii)
}

/// `new URL(input)` when it is an `http:` or `https:` URL; `None` when it throws, has another
/// scheme, or has a host this port doesn't map (see the module docs).
pub fn parse_http(input: &str) -> Option<HttpUrl> {
    let trimmed = input.trim_matches(|c: char| (c as u32) <= 0x20);
    let c: Vec<char> = trimmed
        .chars()
        .filter(|c| !matches!(c, '\t' | '\n' | '\r'))
        .collect();
    // Scheme.
    if !c.first().is_some_and(char::is_ascii_alphabetic) {
        return None;
    }
    let mut p = 0;
    let mut scheme = String::new();
    loop {
        match c.get(p) {
            Some(&ch) if ch.is_ascii_alphanumeric() || "+-.".contains(ch) => {
                scheme.push(ch.to_ascii_lowercase());
                p += 1;
            }
            Some(':') => break,
            _ => return None,
        }
    }
    p += 1;
    let default_port = match scheme.as_str() {
        "http" => 80,
        "https" => 443,
        _ => return None,
    };
    // Special authority slashes, then any more slashes.
    while matches!(c.get(p), Some('/' | '\\')) {
        p += 1;
    }
    // Authority: up to the first of / ? # \ ; the host follows the last @.
    let end = (p..c.len())
        .find(|&i| matches!(c[i], '/' | '?' | '#' | '\\'))
        .unwrap_or(c.len());
    let authority = &c[p..end];
    let ats = authority.iter().filter(|&&x| x == '@').count();
    let host_from = authority
        .iter()
        .rposition(|&x| x == '@')
        .map_or(0, |i| i + 1);
    let userinfo: String = authority[..host_from.saturating_sub(1)].iter().collect();
    let credentials = ats >= 2 || (ats == 1 && !userinfo.is_empty() && userinfo != ":");
    let hostport = &authority[host_from..];
    if ats > 0 && hostport.is_empty() {
        return None;
    }
    // Host state: a `:` outside brackets starts the port.
    let mut brackets = false;
    let mut colon = None;
    for (i, &x) in hostport.iter().enumerate() {
        match x {
            ':' if !brackets => {
                colon = Some(i);
                break;
            }
            '[' => brackets = true,
            ']' => brackets = false,
            _ => {}
        }
    }
    let host_chars = &hostport[..colon.unwrap_or(hostport.len())];
    if host_chars.is_empty() {
        return None;
    }
    let host = host(&host_chars.iter().collect::<String>())?;
    let mut port = None;
    if let Some(i) = colon {
        let digits = &hostport[i + 1..];
        if !digits.iter().all(char::is_ascii_digit) {
            return None;
        }
        if !digits.is_empty() {
            let mut n: u32 = 0;
            for d in digits {
                n = n * 10 + d.to_digit(10).unwrap_or(0);
                if n > 65_535 {
                    return None;
                }
            }
            if n != default_port {
                port = Some(n);
            }
        }
    }
    // Path start and path.
    let mut p = end;
    if matches!(c.get(p), Some('/' | '\\')) {
        p += 1;
    }
    let mut path: Vec<String> = Vec::new();
    let mut buffer = String::new();
    let mut query: Option<String> = None;
    let mut fragment: Option<String> = None;
    loop {
        let ch = c.get(p).copied();
        if matches!(ch, None | Some('/' | '\\' | '?' | '#')) {
            let lower = buffer.to_ascii_lowercase();
            let slash = matches!(ch, Some('/' | '\\'));
            let single = lower == "." || lower == "%2e";
            if matches!(lower.as_str(), ".." | ".%2e" | "%2e." | "%2e%2e") {
                path.pop();
                if !slash {
                    path.push(String::new());
                }
            } else if single && !slash {
                path.push(String::new());
            } else if !single {
                path.push(std::mem::take(&mut buffer));
            }
            buffer.clear();
            match ch {
                Some('?') => {
                    let mut q = String::new();
                    p += 1;
                    while let Some(&x) = c.get(p).filter(|&&x| x != '#') {
                        encode_into(&mut q, x, SPECIAL_QUERY_SET);
                        p += 1;
                    }
                    query = Some(q);
                    if c.get(p).is_some() {
                        let mut f = String::new();
                        for &x in &c[p + 1..] {
                            encode_into(&mut f, x, FRAGMENT_SET);
                        }
                        fragment = Some(f);
                    }
                    break;
                }
                Some('#') => {
                    let mut f = String::new();
                    for &x in &c[p + 1..] {
                        encode_into(&mut f, x, FRAGMENT_SET);
                    }
                    fragment = Some(f);
                    break;
                }
                None => break,
                _ => {}
            }
        } else if let Some(x) = ch {
            encode_into(&mut buffer, x, PATH_SET);
        }
        p += 1;
    }
    let mut href = format!("{scheme}://{host}");
    if let Some(port) = port {
        let _ = write!(href, ":{port}");
    }
    for seg in &path {
        href.push('/');
        href.push_str(seg);
    }
    if let Some(q) = query {
        href.push('?');
        href.push_str(&q);
    }
    if let Some(f) = fragment {
        href.push('#');
        href.push_str(&f);
    }
    Some(HttpUrl { href, credentials })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn href(s: &str) -> Option<String> {
        parse_http(s).map(|u| u.href)
    }

    #[test]
    fn hrefs_as_javascript_writes_them() {
        for (given, want) in [
            ("http://h/a^b|c{d}`e", "http://h/a%5Eb|c%7Bd%7D%60e"),
            ("http://h/?a^b`c{}'", "http://h/?a^b`c{}%27"),
            ("http://h/#a^b`c{}<>' ", "http://h/#a^b%60c{}%3C%3E'"),
            ("http://h/%2e%2E/x", "http://h/x"),
            ("http://EXAMPLE.com:80/", "http://example.com/"),
            ("http://0x7f.1/", "http://127.0.0.1/"),
            ("http://[::ffff:1.2.3.4]/", "http://[::ffff:102:304]/"),
            ("http://@h/", "http://h/"),
            ("http://:@h/", "http://h/"),
            ("HTTP:\\\\h\\x", "http://h/x"),
            ("http://h:065535/", "http://h:65535/"),
            ("http://h:/", "http://h/"),
            ("http://h/a/./b/../c/.", "http://h/a/c/"),
            ("http://1.2.3/", "http://1.2.0.3/"),
        ] {
            assert_eq!(href(given).as_deref(), Some(want), "{given}");
        }
        for bad in [
            "http://a.0x/",
            "http://foo.09/",
            "http://",
            "ftp://x/",
            "x",
            "http://h:99999/",
        ] {
            assert_eq!(href(bad), None, "{bad}");
        }
        assert!(parse_http("http://a@b@h/").unwrap().credentials);
        assert!(!parse_http("http://:@h/").unwrap().credentials);
    }
}
