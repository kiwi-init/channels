//! Request authentication for membership channels (auth.ts): every HTTP
//! request and WebSocket upgrade is signed by a member's Ed25519 key.

use crate::identity::{Identity, verify_text};
use crate::{hex, json, sha256};

/// How far a signed request's timestamp may drift from the relay's clock.
pub const AUTH_SKEW_MS: f64 = 5.0 * 60_000.0;

fn auth_text(room_id: &str, method: &str, path: &str, ts: &str, body: &str) -> String {
    format!(
        "mc-auth\n{room_id}\n{}\n{path}\n{ts}\n{}",
        js_upper(method),
        hex(&sha256(body.as_bytes()))
    )
}

/// `String.prototype.toUpperCase` for the method (ASCII is all a method ever is; others pass through Rust's mapping).
fn js_upper(s: &str) -> String {
    s.to_uppercase()
}

/// `s1.<pk>.<ts>.<sig>`, usable as a Bearer token or a WebSocket subprotocol. `now_ms` is the caller's clock.
pub fn sign_request(
    id: &Identity,
    room_id: &str,
    method: &str,
    path: &str,
    body: &str,
    now_ms: u64,
) -> Option<String> {
    let ts = json::number(now_ms as f64);
    let sig = id.sign_text(&auth_text(room_id, method, path, &ts, body))?;
    Some(format!("s1.{}.{ts}.{sig}", id.pk))
}

fn b64url_word(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

/// The signing key's public key if `token` is a fresh, valid signature for this request.
pub fn verify_request(
    token: &str,
    room_id: &str,
    method: &str,
    path: &str,
    body: &str,
    now_ms: f64,
) -> Option<String> {
    let rest = token.strip_prefix("s1.")?;
    let mut parts = rest.split('.');
    let (pk, ts_raw, sig) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some()
        || !b64url_word(pk)
        || !b64url_word(sig)
        || ts_raw.is_empty()
        || !ts_raw.bytes().all(|c| c.is_ascii_digit())
    {
        return None;
    }
    let ts: f64 = ts_raw.parse().ok()?;
    if (now_ms - ts).abs() > AUTH_SKEW_MS {
        return None;
    }
    verify_text(
        pk,
        sig,
        &auth_text(room_id, method, path, &json::number(ts), body),
    )
    .then(|| pk.to_string())
}
