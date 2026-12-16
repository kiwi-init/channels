//! Port of src/hooks/persona-line.ts (the text and the mark): what an agent is told when
//! the owner changes its personality. The told-mark file (`personaTold`,
//! `notePersonaTold`) is the caller's: `personaTold` reads it trimmed, `None` when empty.

use serde_json::{Value, json};

use crate::js;
use crate::personality::persona_lines;
use crate::state::Persona;

/// `personaMark`: `"none"` without a persona, else the first 32 hex digits of the SHA-256
/// of `JSON.stringify([name, role, capabilities, areas, instructions, askPeople?])`.
pub fn persona_mark(p: Option<&Persona>) -> String {
    let Some(p) = p else {
        return "none".to_owned();
    };
    let mut parts: Vec<Value> = vec![
        json!(p.name),
        json!(p.role),
        json!(p.capabilities),
        json!(p.areas),
        json!(p.instructions),
    ];
    if let Some(ask) = p.ask_people {
        parts.push(json!(ask));
    }
    let text = serde_json::to_string(&parts).unwrap_or_default();
    let digest = sha256(text.as_bytes());
    let mut hex = String::with_capacity(64);
    for b in digest {
        hex.push_str(&format!("{b:02x}"));
    }
    hex.truncate(32);
    hex
}

/// `personaChange`: what to tell the agent when its personality differs from the one it
/// was told (`told`, a `persona_mark`, or `None` when it was told none); `None` when
/// nothing changed or it doesn't fit even cut.
pub fn persona_change(
    told: Option<&str>,
    now: Option<&Persona>,
    mc: &str,
    max: i64,
) -> Option<String> {
    if told == Some(persona_mark(now).as_str()) || (told.is_none() && now.is_none()) {
        return None;
    }
    let text = match now {
        Some(p) => {
            let mut lines = vec!["The owner changed your personality:".to_owned()];
            lines.extend(persona_lines(p, true));
            lines.join("\n")
        }
        None => "The owner took your personality away: its role and instructions no longer apply."
            .to_owned(),
    };
    if js::len(&text) as i64 <= max {
        return Some(text);
    }
    let tail = format!("(`{mc} prompt` has all of it)");
    let room = max - js::len(&tail) as i64 - 3;
    if room > 0 {
        Some(format!("{} …\n{tail}", js::slice_to(&text, room as usize)))
    } else {
        None
    }
}

/// SHA-256 (FIPS 180-4), for `persona_mark`: kiwi-core takes no hashing crate.
fn sha256(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let mut msg = data.to_vec();
    let bits = (data.len() as u64).wrapping_mul(8);
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bits.to_be_bytes());
    for block in msg.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (i, word) in block.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ (!e & g);
            let t1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        for (x, y) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *x = x.wrapping_add(y);
        }
    }
    let mut out = [0u8; 32];
    for (i, x) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&x.to_be_bytes());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{Capability, Role};

    fn reviewer() -> Persona {
        Persona {
            name: "Reviewer".into(),
            role: Role::Reviewer,
            capabilities: vec![Capability::Write, Capability::Review],
            ask_people: None,
            areas: vec![],
            instructions: "Use a sub agent for each review.".into(),
        }
    }

    #[test]
    fn sha256_known_answers() {
        let hex = |d: &[u8]| {
            sha256(d)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>()
        };
        assert_eq!(
            hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
    }

    // persona-line.test.ts: "a personality is told when it changes, and only then"
    #[test]
    fn told_when_it_changes() {
        let r = reviewer();
        let told = persona_change(Some(&persona_mark(None)), Some(&r), "kiwi", 2_000);
        assert_eq!(
            told.as_deref(),
            Some(
                "The owner changed your personality:\nYou are now Reviewer. You may write and ask, review others' rounds.\nYour instructions: Use a sub agent for each review."
            )
        );
        assert_eq!(persona_change(None, Some(&r), "kiwi", 2_000), told);
        assert_eq!(
            persona_change(Some(&persona_mark(Some(&r))), Some(&r), "kiwi", 2_000),
            None
        );
        assert_eq!(persona_change(None, None, "kiwi", 2_000), None);
        assert_eq!(
            persona_change(Some(&persona_mark(None)), None, "kiwi", 2_000),
            None
        );
        let other = Persona {
            instructions: "Review alone.".into(),
            ..reviewer()
        };
        assert!(
            persona_change(Some(&persona_mark(Some(&r))), Some(&other), "kiwi", 2_000)
                .unwrap()
                .contains("Your instructions: Review alone.")
        );
        assert_eq!(
            persona_change(Some(&persona_mark(Some(&r))), None, "kiwi", 2_000).as_deref(),
            Some(
                "The owner took your personality away: its role and instructions no longer apply."
            )
        );
    }

    // "an agent is told when the owner changes whether it may ask people ..."
    #[test]
    fn ask_people_changes_the_mark() {
        let r = reviewer();
        let before = persona_mark(Some(&r));
        let asks = Persona {
            ask_people: Some(true),
            ..reviewer()
        };
        assert!(
            persona_change(Some(&before), Some(&asks), "kiwi", 2_000)
                .unwrap()
                .contains("You may write and ask, ask people, review others' rounds.")
        );
        let not = Persona {
            ask_people: Some(false),
            ..reviewer()
        };
        assert!(
            persona_change(Some(&persona_mark(Some(&asks))), Some(&not), "kiwi", 2_000)
                .unwrap()
                .contains("You may write and ask, review others' rounds.")
        );
    }

    // "a personality too long for the hook is cut, with where to read all of it"
    #[test]
    fn too_long_is_cut() {
        let long = Persona {
            instructions: "x".repeat(1_900),
            ..reviewer()
        };
        let cut = persona_change(None, Some(&long), "kiwi", 300).unwrap();
        assert!(js::len(&cut) <= 300);
        assert!(cut.starts_with("The owner changed your personality:\nYou are now Reviewer."));
        assert!(cut.ends_with(" …\n(`kiwi prompt` has all of it)"));
        assert_eq!(persona_change(None, Some(&long), "kiwi", 20), None);
    }
}
