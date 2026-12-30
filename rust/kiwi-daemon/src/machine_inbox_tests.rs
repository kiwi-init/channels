use super::*;
use kiwi_proto::crypto::seal_to;

const NOW: i64 = 1_800_000_000_000;

fn signed(by: &Identity, v: &Value) -> Value {
    Value::Object(by.sign(v.as_object().unwrap()).unwrap())
}

fn world() -> (Identity, Identity, Machine) {
    let (person, me) = (Identity::generate("Ada"), Identity::generate("machine"));
    let cert = signed(
        &person,
        &json!({
            "kind": "kiwi-machine-cert", "v": 1, "name": "Ada", "machine": me.pk,
            "mxpk": me.xpk, "label": "box", "at": NOW,
        }),
    );
    let m = json!({
        "identity": me, "label": "box", "relay": "https://relay.example/", "cert": cert,
        "person": { "pk": person.pk, "xpk": person.xpk, "name": "Ada" },
    });
    (person, me, serde_json::from_value(m).unwrap())
}

fn sealed(by: &Identity, to: &Identity, extra: &[(&str, Value)]) -> String {
    let mut v = json!({
        "kind": "kiwi-machine-ask", "v": 1, "machine": to.pk, "verb": "places", "args": {},
        "id": "ask-0001", "at": NOW, "reply": "r".repeat(43),
    });
    for (k, x) in extra {
        v[*k] = x.clone();
    }
    let xpk = to.xpk.as_deref().unwrap();
    seal_to(xpk, &signed(by, &v).to_string(), ASK_INFO).unwrap()
}

#[test]
fn an_ask_opens_only_when_your_device_signed_it_for_this_computer_just_now() {
    let (person, me, m) = world();
    let read = |s: &str| read_ask(&m, &me, s, NOW).map(|a| a.verb);
    assert_eq!(read(&sealed(&person, &me, &[])), Ok("places".into()));
    let eve = Identity::generate("Eve");
    assert_eq!(read(&sealed(&eve, &me, &[])), Err(Refused::NotYours));
    assert_eq!(read(&sealed(&person, &eve, &[])), Err(Refused::Unsealed));
    for (key, v, why) in [
        ("machine", json!(eve.pk), Refused::NotYours),
        ("at", json!(NOW - ASK_FRESH_MS - 1), Refused::Stale),
        ("at", json!(NOW + ASK_FRESH_MS + 1), Refused::Stale),
        ("id", json!("../../x/y"), Refused::Malformed),
        ("reply", json!("short"), Refused::Malformed),
        ("more", json!(1), Refused::Malformed),
        (
            "args",
            json!({ "a": "b".repeat(ASK_MAX_BYTES) }),
            Refused::TooBig,
        ),
    ] {
        assert_eq!(read(&sealed(&person, &me, &[(key, v)])), Err(why), "{key}");
    }
}

#[test]
fn only_a_paired_computer_opens_an_inbox() {
    let (_, _, m) = world();
    let p = paired(&m).unwrap();
    assert_eq!(p.relay, "https://relay.example");
    let mut alone = m.clone();
    alone.shift_remove("cert");
    alone.shift_remove("person");
    assert!(paired(&alone).is_none());
}

#[test]
fn an_answer_is_sealed_as_the_app_opens_it() {
    let secret = kiwi_proto::b64url(&[7; 32]);
    let (id, sealed) = seal_answer(&secret, &json!({ "ok": true })).unwrap();
    assert_eq!(id, mailbox_id(&secret));
    let key = hkdf(&[7; 32], "kiwi-mailbox\nb");
    let ad = format!("kiwi-mailbox\n{id}\nb");
    let opened = kiwi_proto::crypto::open_with(&kiwi_proto::b64url(&key), &sealed, &ad);
    assert_eq!(opened.as_deref(), Some("{\"ok\":true}"));
}
