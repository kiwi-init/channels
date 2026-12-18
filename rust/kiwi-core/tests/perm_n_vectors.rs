//! What a permission prompt shows, and the secret rules that keep one in the terminal, must
//! answer exactly as TypeScript does. Vectors come from `vectors/perm_n.ts` (run with bun from
//! the repo root): `permissionShown` over hook inputs given as raw JSON text, and
//! `looksSecret` and `revealsSecret` over a large corpus.
//!
//! One known difference: a WebFetch URL whose host needs IDNA (non-ASCII, or an `xn--`
//! label) shows in TypeScript and stays in the terminal here (see `kiwi_core::js_url`).

use std::io::Read;

use kiwi_core::permission::{PermissionShown, looks_secret, permission_shown, reveals_secret};
use serde_json::Value;

fn gunzip(gz: &[u8]) -> Value {
    let mut text = String::new();
    flate2::read::GzDecoder::new(gz)
        .read_to_string(&mut text)
        .unwrap();
    serde_json::from_str(&text).unwrap()
}

fn report(what: &str, bad: &[String], count: usize) {
    assert!(
        bad.is_empty(),
        "{what}: {} of {count} differ, first: {:#?}",
        bad.len(),
        &bad[..bad.len().min(12)]
    );
}

/// A WebFetch input whose URL host JavaScript maps through IDNA, which this port leaves out.
fn needs_idna(input: &Value) -> bool {
    input["tool_input"]["url"].as_str().is_some_and(|u| {
        let rest = u.split_once("//").map_or(u, |(_, r)| r);
        let host = rest.split(['/', '?', '#']).next().unwrap_or("");
        // A percent-escape of a byte past ASCII decodes to a non-ASCII host too.
        let escaped = host.split('%').skip(1).any(|e| {
            e.starts_with(|c: char| matches!(c.to_ascii_uppercase(), '8'..='9' | 'A'..='F'))
        });
        !host.is_ascii() || escaped || host.to_ascii_lowercase().contains("xn--")
    })
}

#[test]
fn perm_n_matches_typescript() {
    let v = gunzip(include_bytes!("../vectors/perm_n.json.gz"));

    let looks = v["looks"].as_array().unwrap();
    assert!(looks.len() > 10_000);
    let mut bad = Vec::new();
    for x in looks {
        let said = x[0].as_str().unwrap();
        let (shell, text) = (x[1].as_bool().unwrap(), x[2].as_bool().unwrap());
        let got = (looks_secret(said, true), looks_secret(said, false));
        if got != (shell, text) {
            bad.push(format!(
                "{said:?}: got (shell {}, text {}), want ({shell}, {text})",
                got.0, got.1
            ));
        }
    }
    report("looksSecret", &bad, looks.len());

    let reveals = v["reveals"].as_array().unwrap();
    assert!(reveals.len() > 1_000);
    let mut bad = Vec::new();
    for x in reveals {
        let p: PermissionShown = serde_json::from_value(x[0].clone()).unwrap();
        let want = x[1].as_bool().unwrap();
        if reveals_secret(&p) != want {
            bad.push(format!("{}: want {want}", x[0]));
        }
    }
    report("revealsSecret", &bad, reveals.len());

    let shown = v["shown"].as_array().unwrap();
    assert!(shown.len() > 5_000);
    let mut bad = Vec::new();
    let mut idna = 0;
    for x in shown {
        let raw = x["raw"].as_str().unwrap();
        let input: Value = serde_json::from_str(raw).unwrap();
        let nonce = x["nonce"].as_str().unwrap();
        let expires_at = x["expiresAt"].as_i64().unwrap();
        let got =
            permission_shown(&input, nonce, expires_at).map(|s| serde_json::to_string(&s).unwrap());
        let want = x["shown"].as_str();
        if got.is_none() && want.is_some() && needs_idna(&input) {
            idna += 1;
            continue;
        }
        if got.as_deref() != want {
            bad.push(format!(
                "{raw} ({nonce}, {expires_at})\n  got:  {got:?}\n  want: {want:?}"
            ));
        }
    }
    assert!(idna <= 8, "{idna} IDNA hosts");
    report("permissionShown", &bad, shown.len());
}
