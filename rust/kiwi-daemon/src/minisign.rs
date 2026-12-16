//! Verifying a release's minisign signature: port of src/cli/minisign.ts. Both the
//! legacy pure Ed25519 (`Ed`) and the prehashed BLAKE2b-512 (`ED`) signatures are
//! accepted; the trusted comment's global signature must check out too.

use base64::Engine;
use blake2::{Blake2b512, Digest};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};

const TRUSTED: &str = "trusted comment: ";

fn decoded(text: Option<&str>, bytes: usize) -> Option<Vec<u8>> {
    let t = text?.trim();
    let ok = !t.is_empty()
        && t.trim_end_matches('=')
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
        && t.len() - t.trim_end_matches('=').len() <= 2;
    if !ok {
        return None;
    }
    let raw = base64::engine::general_purpose::STANDARD.decode(t).ok()?;
    (raw.len() == bytes).then_some(raw)
}

/// (key id, key) from a minisign public key file or line.
fn read_public_key(text: &str) -> Option<([u8; 8], VerifyingKey)> {
    let line = text
        .split('\n')
        .map(str::trim)
        .rfind(|l| !l.is_empty() && !l.starts_with("untrusted comment:"));
    let raw = decoded(line, 42)?;
    if &raw[..2] != b"Ed" {
        return None;
    }
    let key = VerifyingKey::from_bytes(raw[10..].try_into().ok()?).ok()?;
    Some((raw[2..10].try_into().ok()?, key))
}

/// `minisignVerifies`: whether `signature` (a .minisig file) signs `data` with `public_key`.
pub fn minisign_verifies(data: &[u8], signature: &str, public_key: &str) -> bool {
    let Some((id, key)) = read_public_key(public_key) else {
        return false;
    };
    let text = signature.replace('\r', "");
    let mut lines = text.split('\n');
    let (untrusted, sig_line, trusted, global_line) =
        (lines.next(), lines.next(), lines.next(), lines.next());
    let Some(trusted) = trusted.and_then(|t| t.strip_prefix(TRUSTED)) else {
        return false;
    };
    if !untrusted.is_some_and(|u| u.starts_with("untrusted comment:")) {
        return false;
    }
    let (Some(sig), Some(global)) = (decoded(sig_line, 74), decoded(global_line, 64)) else {
        return false;
    };
    if sig[2..10] != id {
        return false;
    }
    let signed: Vec<u8> = match &sig[..2] {
        b"ED" => Blake2b512::digest(data).to_vec(),
        b"Ed" => data.to_vec(),
        _ => return false,
    };
    let bytes: [u8; 64] = sig[10..].try_into().expect("74 - 10");
    if key.verify(&signed, &Signature::from_bytes(&bytes)).is_err() {
        return false;
    }
    let mut both = bytes.to_vec();
    both.extend_from_slice(trusted.as_bytes());
    let global: [u8; 64] = global.try_into().expect("64");
    key.verify(&both, &Signature::from_bytes(&global)).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    fn b64(b: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(b)
    }

    /// A signature made the way `minisign -S` makes one.
    fn signed(data: &[u8], prehash: bool, comment: &str) -> (String, String) {
        let sk = SigningKey::from_bytes(&[7u8; 32]);
        let id = [1, 2, 3, 4, 5, 6, 7, 8];
        let mut pk = b"Ed".to_vec();
        pk.extend_from_slice(&id);
        pk.extend_from_slice(sk.verifying_key().as_bytes());
        let msg = if prehash {
            Blake2b512::digest(data).to_vec()
        } else {
            data.to_vec()
        };
        let s = sk.sign(&msg).to_bytes();
        let mut sig = if prehash {
            b"ED".to_vec()
        } else {
            b"Ed".to_vec()
        };
        sig.extend_from_slice(&id);
        sig.extend_from_slice(&s);
        let mut g = s.to_vec();
        g.extend_from_slice(comment.as_bytes());
        let global = sk.sign(&g).to_bytes();
        (
            format!("untrusted comment: minisign public key\n{}\n", b64(&pk)),
            format!(
                "untrusted comment: signature\n{}\ntrusted comment: {comment}\n{}\n",
                b64(&sig),
                b64(&global)
            ),
        )
    }

    #[test]
    fn checks_both_kinds_and_the_trusted_comment() {
        for prehash in [true, false] {
            let (pk, sig) = signed(b"channels 0.30.0", prehash, "timestamp:1 file:channels");
            assert!(minisign_verifies(b"channels 0.30.0", &sig, &pk));
            assert!(!minisign_verifies(b"channels 0.30.1", &sig, &pk));
            let forged = sig.replace("file:channels", "file:other");
            assert!(!minisign_verifies(b"channels 0.30.0", &forged, &pk));
        }
    }
}
