//! The fold must build exactly the state TypeScript builds. Vectors come from
//! `vectors/fold.ts` over real fold() inputs recorded from the TS test suite.

use std::io::Read;

use kiwi_core::ChannelState;
use kiwi_core::wire_tmp::Message;
use serde_json::Value;

fn cases() -> Vec<Value> {
    let gz = include_bytes!("../vectors/fold.json.gz");
    let mut text = String::new();
    flate2::read::GzDecoder::new(&gz[..])
        .read_to_string(&mut text)
        .unwrap();
    serde_json::from_str(&text).unwrap()
}

/// Every state TypeScript folds reads into ChannelState and writes back the same JSON,
/// and every message reads as a Message: the types hold everything the fold keeps.
#[test]
fn state_and_message_types_round_trip() {
    let cases = cases();
    assert!(cases.len() > 1000);
    let mut bad = Vec::new();
    for c in &cases {
        let test = c["test"].as_str().unwrap_or("?");
        for m in c["messages"].as_array().unwrap() {
            match serde_json::from_value::<Message>(m.clone()) {
                Ok(read) => {
                    // A `re` that isn't an array reads as none on purpose (hardening tests send one).
                    let odd_re = m.get("re").is_some_and(|r| !r.is_array());
                    if !odd_re && serde_json::to_value(&read).unwrap() != *m {
                        bad.push(format!(
                            "{test}: message {} changes on a round trip",
                            m["seq"]
                        ));
                    }
                }
                Err(e) => bad.push(format!("{test}: message {}: {e}", m["seq"])),
            }
        }
        match serde_json::from_value::<ChannelState>(c["state"].clone()) {
            Ok(s) => {
                let back = serde_json::to_value(&s).unwrap();
                if back != c["state"] {
                    let keys = c["state"].as_object().unwrap();
                    let diff: Vec<&String> = keys
                        .keys()
                        .filter(|k| back.get(k.as_str()) != keys.get(k.as_str()))
                        .collect();
                    bad.push(format!("{test}: state changes on a round trip in {diff:?}"));
                }
            }
            Err(e) => bad.push(format!("{test}: state: {e}")),
        }
    }
    bad.dedup();
    assert!(
        bad.is_empty(),
        "{} problems, first: {:#?}",
        bad.len(),
        &bad[..bad.len().min(15)]
    );
}
