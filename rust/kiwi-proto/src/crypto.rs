//! Encryption for membership channels (crypto.ts).
//!
//! A channel has a random 256-bit key per epoch, wrapped by the owner to each
//! member's X25519 key ([`seal_to`]). Messages are AES-GCM with the room id as
//! additional data, so a relay can't replay ciphertext across channels.

use crate::b64::{b64url, from_b64url};
use crate::halves::Sent;
use crate::{hex, json, random, sha256};
use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes128Gcm, Aes256Gcm};
use hmac::{Hmac, Mac};
use serde_json::Value;
use x25519_dalek::{PublicKey, StaticSecret};

/// First byte of a plaintext that was deflated before sealing.
const PACKED: u8 = 0x00;
/// Payloads this long or longer are deflated when the sender asks for it.
pub const PACK_FROM: usize = 512;
/// The most a packed payload may inflate to.
pub const MAX_UNPACKED: usize = 4 * 1024 * 1024;

/// A sealed message: base64url IV and ciphertext (tag appended).
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Sealed {
    pub iv: String,
    pub ct: String,
}

enum Gcm {
    A128(Box<Aes128Gcm>),
    A256(Box<Aes256Gcm>),
}

impl Gcm {
    /// WebCrypto's `importKey("raw", …, "AES-GCM")`. 192-bit keys are left out: kiwi never makes them.
    fn new(key: &[u8]) -> Option<Gcm> {
        match key.len() {
            16 => Aes128Gcm::new_from_slice(key)
                .ok()
                .map(|c| Gcm::A128(Box::new(c))),
            32 => Aes256Gcm::new_from_slice(key)
                .ok()
                .map(|c| Gcm::A256(Box::new(c))),
            _ => None,
        }
    }

    fn encrypt(&self, iv: &[u8; 12], msg: &[u8], aad: &[u8]) -> Vec<u8> {
        let nonce = (*iv).into();
        let p = Payload { msg, aad };
        match self {
            Gcm::A128(c) => c.encrypt(&nonce, p),
            Gcm::A256(c) => c.encrypt(&nonce, p),
        }
        .expect("AES-GCM takes any length kiwi sends")
    }

    /// Only 12-byte IVs: every kiwi client makes those.
    fn decrypt(&self, iv: &[u8], ct: &[u8], aad: &[u8]) -> Option<Vec<u8>> {
        let iv: [u8; 12] = iv.try_into().ok()?;
        let nonce = iv.into();
        let p = Payload { msg: ct, aad };
        match self {
            Gcm::A128(c) => c.decrypt(&nonce, p),
            Gcm::A256(c) => c.decrypt(&nonce, p),
        }
        .ok()
    }
}

fn key_of(key: &str) -> Option<Gcm> {
    Gcm::new(&from_b64url(key)?)
}

/// AES-GCM encrypt with a base64url key and a given IV.
pub fn encrypt(key: &str, iv: &[u8; 12], plain: &[u8], ad: &[u8]) -> Option<Vec<u8>> {
    Some(key_of(key)?.encrypt(iv, plain, ad))
}

/// AES-GCM decrypt with a base64url key; `None` for a wrong key, AD or a tampered box.
pub fn decrypt(key: &str, iv: &[u8], ct: &[u8], ad: &[u8]) -> Option<Vec<u8>> {
    key_of(key)?.decrypt(iv, ct, ad)
}

fn deflate(bytes: &[u8]) -> Vec<u8> {
    miniz_oxide::deflate::compress_to_vec(bytes, 6)
}

fn inflate(bytes: &[u8]) -> Option<Vec<u8>> {
    miniz_oxide::inflate::decompress_to_vec_with_limit(bytes, MAX_UNPACKED).ok()
}

fn pack(plain: Vec<u8>) -> Vec<u8> {
    if plain.len() < PACK_FROM || plain.len() > MAX_UNPACKED {
        return plain;
    }
    let packed = deflate(&plain);
    if packed.len() + 1 >= plain.len() {
        return plain;
    }
    let mut out = Vec::with_capacity(packed.len() + 1);
    out.push(PACKED);
    out.extend_from_slice(&packed);
    out
}

/// `seal`: a JSON payload for a room. `pack` deflates large payloads first.
///
/// Rust's deflate isn't zlib's, so a packed box differs in bytes from what
/// TypeScript would make; both sides open both.
pub fn seal(key: &str, room_id: &str, payload: &Value, pack: bool) -> Option<Sealed> {
    seal_iv(key, room_id, payload, pack, &random())
}

/// [`seal`] with a chosen IV (tests and vectors).
pub fn seal_iv(
    key: &str,
    room_id: &str,
    payload: &Value,
    packed: bool,
    iv: &[u8; 12],
) -> Option<Sealed> {
    let plain = json::stringify(payload).into_bytes();
    let plain = if packed { pack(plain) } else { plain };
    let ct = encrypt(key, iv, &plain, room_id.as_bytes())?;
    Some(Sealed {
        iv: b64url(iv),
        ct: b64url(&ct),
    })
}

/// `open`: the JSON payload of a room's envelope, or `None` if it isn't valid for this room.
pub fn open(key: &str, room_id: &str, iv: &str, ct: &str) -> Option<Value> {
    open_sent(key, room_id, iv, ct).map(|s| s.value)
}

pub fn open_sent(key: &str, room_id: &str, iv: &str, ct: &str) -> Option<Sent> {
    Sent::parse(&open_text(key, room_id, iv, ct)?)
}

pub fn open_text(key: &str, room_id: &str, iv: &str, ct: &str) -> Option<String> {
    let bytes = decrypt(
        key,
        &from_b64url(iv)?,
        &from_b64url(ct)?,
        room_id.as_bytes(),
    )?;
    if bytes.first() != Some(&PACKED) {
        return Some(text(&bytes));
    }
    Some(text(&inflate(&bytes[1..])?))
}

/// `sealBytes`: raw bytes under a channel key with the given AD.
pub fn seal_bytes(key: &str, data: &[u8], ad: &str) -> Option<Sealed> {
    seal_bytes_iv(key, data, ad, &random())
}

pub fn seal_bytes_iv(key: &str, data: &[u8], ad: &str, iv: &[u8; 12]) -> Option<Sealed> {
    let ct = encrypt(key, iv, data, ad.as_bytes())?;
    Some(Sealed {
        iv: b64url(iv),
        ct: b64url(&ct),
    })
}

pub fn open_bytes(key: &str, iv: &str, ct: &str, ad: &str) -> Option<Vec<u8>> {
    decrypt(key, &from_b64url(iv)?, &from_b64url(ct)?, ad.as_bytes())
}

/// `sealWith`: text under a raw channel key, as one `iv.ct` string.
pub fn seal_with(key: &str, data: &str, ad: &str) -> Option<String> {
    seal_with_iv(key, data, ad, &random())
}

pub fn seal_with_iv(key: &str, data: &str, ad: &str, iv: &[u8; 12]) -> Option<String> {
    let s = seal_bytes_iv(key, data.as_bytes(), ad, iv)?;
    Some(format!("{}.{}", s.iv, s.ct))
}

/// `openWith`: the text in a `sealWith` box.
pub fn open_with(key: &str, sealed: &str, ad: &str) -> Option<String> {
    let mut parts = sealed.split('.');
    let (iv, ct) = (parts.next()?, parts.next()?);
    let plain = open_bytes(key, iv, ct, ad)?;
    Some(text(&plain))
}

/// `TextDecoder.decode`: lossy UTF-8 with a leading BOM dropped.
fn text(bytes: &[u8]) -> String {
    let s = String::from_utf8_lossy(bytes);
    s.strip_prefix('\u{feff}')
        .map(str::to_owned)
        .unwrap_or_else(|| s.into_owned())
}

fn hmac_sha256(key: &[u8], msg: &[u8]) -> [u8; 32] {
    let mut mac =
        <Hmac<sha2::Sha256> as KeyInit>::new_from_slice(key).expect("HMAC takes any key length");
    mac.update(msg);
    mac.finalize().into_bytes().into()
}

/// HMAC-SHA256 (`crypto.subtle.sign("HMAC", …)`).
pub fn hmac(key: &[u8], msg: &[u8]) -> [u8; 32] {
    hmac_sha256(key, msg)
}

/// `slotId`: the relay's name for a slot, which only members can compute.
pub fn slot_id(key: &str, room_id: &str, name: &str) -> Option<String> {
    let k = from_b64url(key)?;
    if k.is_empty() {
        return None;
    }
    Some(b64url(&hmac_sha256(
        &k,
        format!("kiwi-slot:{room_id}:{name}").as_bytes(),
    )))
}

/// HKDF-SHA256 with an empty salt, as WebCrypto's HKDF derives a 256-bit key.
pub fn hkdf(ikm: &[u8], info: &str) -> [u8; 32] {
    let mut okm = [0u8; 32];
    hkdf::Hkdf::<sha2::Sha256>::new(Some(&[]), ikm)
        .expand(info.as_bytes(), &mut okm)
        .expect("32 bytes is a valid HKDF length");
    okm
}

// ---------- membership channels (mc2) ----------

/// An mc2 join code: a room and the fingerprint of the owner who must approve.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct JoinCode {
    pub room_id: String,
    /// First 12 bytes of SHA-256(owner public key), base64url.
    pub owner_fp: String,
}

/// `mc2-<room>-<owner fp>`. `None` if the room id isn't 32 hex digits.
pub fn encode_join_code(j: &JoinCode) -> Option<String> {
    let room = unhex(&j.room_id)?;
    Some(format!("mc2-{}-{}", b64url(&room), j.owner_fp))
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    if s.len() % 2 != 0 {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok())
        .collect()
}

fn b64url_chars(s: &str, n: usize) -> bool {
    s.len() == n
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}

/// Read an mc2 join code; `None` if it isn't one.
pub fn decode_join_code(code: &str) -> Option<JoinCode> {
    let code = code.trim();
    let rest = code.strip_prefix("mc2-")?;
    let (room, fp) = (rest.get(..22)?, rest.get(22..)?);
    let fp = fp.strip_prefix('-')?;
    if !b64url_chars(room, 22) || !b64url_chars(fp, 16) {
        return None;
    }
    Some(JoinCode {
        room_id: hex(&from_b64url(room)?),
        owner_fp: fp.to_string(),
    })
}

/// A fresh room id: 16 random bytes in hex.
pub fn new_room_id() -> String {
    hex(&random::<16>())
}

/// `ownerFingerprint`: first 12 bytes of SHA-256 of the owner's raw public key.
pub fn owner_fingerprint(owner_pk: &str) -> Option<String> {
    Some(b64url(&sha256(&from_b64url(owner_pk)?)[..12]))
}

/// A fresh 256-bit channel key, base64url.
pub fn new_channel_key() -> String {
    b64url(&random::<32>())
}

/// `info` for a channel key wrapped to a member (client/keys.ts).
pub fn key_info(room_id: &str, epoch: u64) -> String {
    format!("mc/key\n{room_id}\n{epoch}")
}

/// `info` for a join request sealed to the owner (client/keys.ts).
pub fn request_info(room_id: &str) -> String {
    format!("mc/request\n{room_id}")
}

/// `info` for a private room's key box (private-room.ts).
pub fn room_box_info(channel: &str, id: &str, n: u64) -> String {
    format!("mc/room/{channel}/{id}/{n}")
}

/// The default `info` of [`seal_to`].
pub const BOX_INFO: &str = "mc/box";

/// `sealTo`: encrypt `data` so only the holder of the X25519 secret for `xpk` can read it.
pub fn seal_to(xpk: &str, data: &str, info: &str) -> Option<String> {
    // WebCrypto refuses a shared secret of all zeros; a fresh ephemeral key never hits it
    // with a real public key, so retry like freshKeyPair does and give up on a bad key.
    for _ in 0..5 {
        if let Some(b) = seal_to_with(xpk, data, info, random(), &random()) {
            return Some(b);
        }
    }
    None
}

/// [`seal_to`] with a chosen ephemeral secret and IV (tests and vectors).
pub fn seal_to_with(
    xpk: &str,
    data: &str,
    info: &str,
    eph: [u8; 32],
    iv: &[u8; 12],
) -> Option<String> {
    let their: [u8; 32] = from_b64url(xpk)?.try_into().ok()?;
    let eph = StaticSecret::from(eph);
    let epk = PublicKey::from(&eph);
    let shared = eph.diffie_hellman(&PublicKey::from(their));
    if !shared.was_contributory() {
        return None;
    }
    let wrap = b64url(&hkdf(shared.as_bytes(), info));
    let ct = encrypt(&wrap, iv, data.as_bytes(), epk.as_bytes())?;
    Some(format!(
        "{}.{}.{}",
        b64url(epk.as_bytes()),
        b64url(iv),
        b64url(&ct)
    ))
}

/// `openFrom`: open a [`seal_to`] box with our X25519 secret (PKCS#8, base64url).
pub fn open_from(xsk: &str, sealed: &str, info: &str) -> Option<String> {
    let mut parts = sealed.split('.');
    let (epk, iv, ct) = (parts.next()?, parts.next()?, parts.next()?);
    let secret = StaticSecret::from(crate::identity::x25519_secret(xsk)?);
    let epk_raw = from_b64url(epk)?;
    let their: [u8; 32] = epk_raw.as_slice().try_into().ok()?;
    let shared = secret.diffie_hellman(&PublicKey::from(their));
    if !shared.was_contributory() {
        return None;
    }
    let wrap = hkdf(shared.as_bytes(), info);
    let plain = Gcm::new(&wrap)?.decrypt(&from_b64url(iv)?, &from_b64url(ct)?, &epk_raw)?;
    Some(text(&plain))
}

/// Standard base64 (`toBase64`) and its reader, for images inlined in messages.
pub use crate::b64::{from_base64, to_base64};

/// `blobId`: SHA-256 of a sealed blob, hex.
pub fn blob_id(bytes: &[u8]) -> String {
    hex(&sha256(bytes))
}

const BLOB_AD: &[u8] = b"kiwi-image";

/// A sealed blob and how to open it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SealedBlob {
    pub id: String,
    pub key: String,
    /// IV (12 bytes) then ciphertext.
    pub blob: Vec<u8>,
}

/// `sealBlob`: a file or image under its own fresh key.
pub fn seal_blob(raw: &[u8]) -> SealedBlob {
    seal_blob_with(raw, random(), &random())
}

pub fn seal_blob_with(raw: &[u8], key: [u8; 32], iv: &[u8; 12]) -> SealedBlob {
    let ct = Gcm::new(&key)
        .expect("32-byte key")
        .encrypt(iv, raw, BLOB_AD);
    let mut blob = Vec::with_capacity(12 + ct.len());
    blob.extend_from_slice(iv);
    blob.extend_from_slice(&ct);
    SealedBlob {
        id: blob_id(&blob),
        key: b64url(&key),
        blob,
    }
}

/// `openBlob`: the bytes, if `blob` hashes to `id` and opens with `key`.
pub fn open_blob(id: &str, key: &str, blob: &[u8]) -> Option<Vec<u8>> {
    if blob.len() < 28 || blob_id(blob) != id {
        return None;
    }
    decrypt(key, &blob[..12], &blob[12..], BLOB_AD)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packs_round_trip() {
        let key = new_channel_key();
        let big = json::object([("body", Value::String("x".repeat(5000)))]);
        let s = seal(&key, "room", &big, true).unwrap();
        assert!(s.ct.len() < 1000);
        assert_eq!(open(&key, "room", &s.iv, &s.ct).unwrap(), big);
        assert!(open(&key, "other", &s.iv, &s.ct).is_none());
    }

    #[test]
    fn join_codes_round_trip() {
        let j = JoinCode {
            room_id: new_room_id(),
            owner_fp: "abcdefghijklmnop".into(),
        };
        let code = encode_join_code(&j).unwrap();
        assert_eq!(decode_join_code(&format!(" {code} ")).unwrap(), j);
        assert!(decode_join_code("mc2-short-abcdefghijklmnop").is_none());
    }
}
