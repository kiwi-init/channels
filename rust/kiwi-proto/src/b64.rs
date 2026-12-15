//! Base64 the way the TypeScript does it: `b64url` without padding, and
//! decoders as lenient as `atob` (padding optional, whitespace ignored, both
//! alphabets accepted, since `fromB64url` maps `-`/`_` back before `atob`).

const STD: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const URL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

fn encode(bytes: &[u8], table: &[u8; 64], pad: bool) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = (chunk[0] as u32) << 16
            | (*chunk.get(1).unwrap_or(&0) as u32) << 8
            | *chunk.get(2).unwrap_or(&0) as u32;
        let chars = chunk.len() + 1;
        for i in 0..4 {
            if i < chars {
                out.push(table[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else if pad {
                out.push('=');
            }
        }
    }
    out
}

/// Base64url without padding (`b64url` in crypto.ts).
pub fn b64url(bytes: &[u8]) -> String {
    encode(bytes, URL, false)
}

/// Standard base64 with padding (`toBase64` in crypto.ts).
pub fn to_base64(bytes: &[u8]) -> String {
    encode(bytes, STD, true)
}

/// What `atob` accepts after `fromB64url`'s substitutions; `None` where it throws.
fn decode(s: &str, url: bool) -> Option<Vec<u8>> {
    let mut vals = Vec::with_capacity(s.len());
    for c in s.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'-' if url => 62,
            b'_' if url => 63,
            b'\t' | b'\n' | b'\x0c' | b'\r' | b' ' => continue,
            b'=' => 64,
            _ => return None,
        };
        vals.push(v);
    }
    // atob: strip one or two trailing '=' only when the length is a multiple of 4.
    if vals.len() % 4 == 0 {
        for _ in 0..2 {
            if vals.last() == Some(&64) {
                vals.pop();
            }
        }
    }
    if vals.contains(&64) || vals.len() % 4 == 1 {
        return None;
    }
    let mut out = Vec::with_capacity(vals.len() * 3 / 4);
    for chunk in vals.chunks(4) {
        let mut n = 0u32;
        for (i, v) in chunk.iter().enumerate() {
            n |= (*v as u32) << (18 - 6 * i);
        }
        for i in 0..chunk.len() - 1 {
            out.push((n >> (16 - 8 * i)) as u8);
        }
    }
    Some(out)
}

/// `fromB64url`: base64url (or standard base64), padding optional.
pub fn from_b64url(s: &str) -> Option<Vec<u8>> {
    decode(s, true)
}

/// `fromBase64`: standard base64, as `atob` reads it.
pub fn from_base64(s: &str) -> Option<Vec<u8>> {
    decode(s, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lenient_like_atob() {
        assert_eq!(from_b64url("AQID").unwrap(), [1, 2, 3]);
        assert_eq!(from_b64url("AQI=").unwrap(), [1, 2]);
        assert_eq!(from_b64url("AQI").unwrap(), [1, 2]);
        assert_eq!(from_b64url("A Q I").unwrap(), [1, 2]);
        assert_eq!(from_b64url("_-8").unwrap(), from_b64url("/+8").unwrap());
        assert!(from_b64url("A").is_none());
        assert!(from_b64url("AQ=I").is_none());
        assert!(from_b64url("A*").is_none());
        assert!(from_base64("_-8").is_none());
    }
}
