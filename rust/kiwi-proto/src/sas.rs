//! The 6-digit code a joiner and the channel owner compare before the owner
//! lets them in (sas.ts). See there for why it mixes two secrets.

use crate::b64::b64url;
use crate::crypto::hmac;
use crate::identity::Identity;
use crate::sha256;

fn b64url_len(s: &str, n: usize) -> bool {
    s.len() == n
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

/// A join nonce: 43 base64url characters (32 bytes).
pub fn nonce_ok(s: &str) -> bool {
    b64url_len(s, 43)
}

fn room_ok(s: &str) -> bool {
    s.len() == 32
        && s.bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

fn sig_ok(s: &str) -> bool {
    b64url_len(s, 86)
}

/// Every input is fixed-length and checked, so newline-joined fields can't run into each other.
/// A value and the check it must pass.
type Checked<'a> = (&'a str, fn(&str) -> bool);

fn fields(room: &str, pk: &str, rest: &[Checked<'_>]) -> Option<String> {
    if !room_ok(room) || !b64url_len(pk, 43) || rest.iter().any(|(v, ok)| !ok(v)) {
        return None;
    }
    let mut out = format!("{room}\n{pk}");
    for (v, _) in rest {
        out.push('\n');
        out.push_str(v);
    }
    Some(out)
}

/// `joinNonce`: the joiner's secret until it reveals it, the same after a restart.
pub fn join_nonce(id: &Identity, room: &str) -> String {
    let key = sha256(format!("kiwi-join-nonce-key\n{}", id.sk).as_bytes());
    b64url(&hmac(&key, format!("kiwi-join-nonce\n{room}").as_bytes()))
}

/// `signedJoinNonce`: the older nonce, from a signature.
pub fn signed_join_nonce(id: &Identity, room: &str) -> Option<String> {
    let sig = id.sign_text(&format!("kiwi-join-nonce\n{room}"))?;
    Some(b64url(&sha256(
        format!("kiwi-join-nonce\n{sig}").as_bytes(),
    )))
}

/// `commitTo`: what a joiner puts in its signed request.
pub fn commit_to(room: &str, pk: &str, nonce: &str) -> Option<String> {
    let f = fields(room, pk, &[(nonce, nonce_ok)])?;
    Some(b64url(&sha256(format!("kiwi-commit\n{f}").as_bytes())))
}

/// `ownerNonceStatement`: what the owner signs; the signature is the owner's half of the code.
pub fn owner_nonce_statement(room: &str, pk: &str, commit: &str) -> Option<String> {
    Some(format!(
        "kiwi-owner-nonce\n{}",
        fields(room, pk, &[(commit, nonce_ok)])?
    ))
}

/// `joinCheckCode`: the code both sides show, `123-456`.
pub fn join_check_code(room: &str, pk: &str, owner_nonce: &str, nonce: &str) -> Option<String> {
    let f = fields(room, pk, &[(owner_nonce, sig_ok), (nonce, nonce_ok)])?;
    let d = sha256(format!("kiwi-sas\n{f}").as_bytes());
    let n = ((d[0] as u32) << 16 | (d[1] as u32) << 8 | d[2] as u32) % 1_000_000;
    let s = format!("{n:06}");
    Some(format!("{}-{}", &s[..3], &s[3..]))
}

/// How many owner nonces one device signs on its own, per channel per day.
pub const AUTO_SIGN_PER_DAY: usize = 10;
