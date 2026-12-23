use kiwi_proto::Identity;
use kiwi_proto::enroll::{Mailbox, Side, Slot, commit, digits, person_fingerprint};
use serde_json::Value;

fn cases() -> Vec<Value> {
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/vectors/enroll.json");
    let v: Value = serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap();
    v["cases"].as_array().unwrap().clone()
}

fn side<'a>(keys: &'a Value, nonce: &'a Value) -> Side<'a> {
    Side {
        device: keys["device"].as_str().unwrap(),
        dxpk: keys["dxpk"].as_str().unwrap(),
        nonce: nonce.as_str().unwrap(),
    }
}

#[test]
fn a_computer_and_an_app_meet_as_typescript_has_them() {
    let cases = cases();
    assert_eq!(cases.len(), 3);
    cases.iter().for_each(|c| {
        let (asker, app) = (
            side(&c["ask"], &c["nonce"]),
            side(&c["answer"], &c["answer"]["nonce"]),
        );
        assert_eq!(commit(asker).as_deref(), c["ask"]["commit"].as_str());
        assert_eq!(digits(asker, app).as_deref(), c["digits"].as_str());
        assert_eq!(
            person_fingerprint(app.device).as_deref(),
            c["fingerprint"].as_str()
        );
        let (slot, other) = match c["slot"].as_str() {
            Some("a") => (Slot::A, Slot::B),
            _ => (Slot::B, Slot::A),
        };
        let sealed = c["box"].as_str().unwrap();
        ["asker", "app"].into_iter().for_each(|who| {
            let mine: Identity = serde_json::from_value(c[who].clone()).unwrap();
            let m = Mailbox::between(&mine, c["id"].as_str().unwrap(), asker, app).unwrap();
            assert_eq!(Some(m.id.as_str()), c["mailbox"].as_str());
            assert_eq!(m.open(slot, sealed).as_deref(), c["text"].as_str());
            assert_eq!(m.open(other, sealed), None);
            let again = m.seal(slot, "back").unwrap();
            assert_eq!(m.open(slot, &again).as_deref(), Some("back"));
        });
    });
}

#[test]
fn malformed_sides_and_empty_keys_meet_nowhere() {
    let c = &cases()[0];
    let (asker, app) = (
        side(&c["ask"], &c["nonce"]),
        side(&c["answer"], &c["answer"]["nonce"]),
    );
    let mine: Identity = serde_json::from_value(c["asker"].clone()).unwrap();
    let split = Side {
        nonce: "a\nb",
        ..app
    };
    assert_eq!(digits(asker, split), None);
    assert!(Mailbox::between(&mine, "x", asker, split).is_none());
    let zero = "A".repeat(43);
    let empty = Side { dxpk: &zero, ..app };
    assert!(Mailbox::between(&mine, "x", asker, empty).is_none());
}
