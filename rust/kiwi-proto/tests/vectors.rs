//! kiwi-proto against the TypeScript: `vectors/vectors.json` is written by
//! `scripts/proto-vectors.ts`, and every value in it must come out of Rust the
//! same. `vectors/from-rust.json` goes the other way: Rust writes it
//! (`KIWI_WRITE_VECTORS=1 cargo test -p kiwi-proto`), this test checks it is
//! still what Rust makes, and `test/proto-vectors.test.ts` opens it in TypeScript.

use kiwi_proto::b64::{b64url, from_b64url, to_base64};
use kiwi_proto::identity::{Identity, verify, verify_text};
use kiwi_proto::wire::{ClientFrame, ServerFrame};
use kiwi_proto::{auth, crypto, json, sas};
use serde_json::{Map, Value, json};
use std::path::PathBuf;

fn dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("vectors")
}

fn vectors() -> Value {
    serde_json::from_str(&std::fs::read_to_string(dir().join("vectors.json")).unwrap()).unwrap()
}

fn s(v: &Value) -> &str {
    v.as_str().unwrap_or_else(|| panic!("not a string: {v}"))
}

fn hexed(h: &str) -> Vec<u8> {
    (0..h.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&h[i..i + 2], 16).unwrap())
        .collect()
}

fn iv_of(v: &Value) -> [u8; 12] {
    from_b64url(s(v)).unwrap().try_into().unwrap()
}

fn identity(v: &Value, name: &str) -> Identity {
    let id = v["identities"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["name"] == name)
        .unwrap();
    serde_json::from_value(id.clone()).unwrap()
}

#[test]
fn base64() {
    for c in vectors()["b64"].as_array().unwrap() {
        let bytes = hexed(s(&c["hex"]));
        assert_eq!(b64url(&bytes), s(&c["b64url"]));
        assert_eq!(to_base64(&bytes), s(&c["base64"]));
        assert_eq!(from_b64url(s(&c["b64url"])).unwrap(), bytes);
        assert_eq!(from_b64url(s(&c["base64"])).unwrap(), bytes);
    }
}

#[test]
fn json_text() {
    for c in vectors()["json"].as_array().unwrap() {
        let v: Value = serde_json::from_str(s(&c["text"])).unwrap();
        assert_eq!(json::stringify(&v), s(&c["stringify"]), "{}", c["text"]);
        assert_eq!(json::canonical(&v), s(&c["canonical"]), "{}", c["text"]);
    }
}

#[test]
fn aes_gcm() {
    let v = vectors();
    for c in v["seal"].as_array().unwrap() {
        let (key, room) = (s(&c["key"]), s(&c["room"]));
        assert_eq!(
            crypto::open(key, room, s(&c["iv"]), s(&c["ct"])).unwrap(),
            c["payload"]
        );
        assert!(crypto::open(key, "another room", s(&c["iv"]), s(&c["ct"])).is_none());
        let packed = c["pack"].as_bool().unwrap();
        let ours = crypto::seal_iv(key, room, &c["payload"], packed, &iv_of(&c["iv"])).unwrap();
        // Unpacked boxes are the same bytes. Packed ones differ (miniz is not zlib) but still open.
        let ts_packed =
            from_b64url(s(&c["ct"])).unwrap().len() < json::stringify(&c["payload"]).len();
        if !ts_packed {
            assert_eq!(ours.ct, s(&c["ct"]));
        }
        assert_eq!(
            crypto::open(key, room, &ours.iv, &ours.ct).unwrap(),
            c["payload"]
        );
    }
    for c in v["sealBytes"].as_array().unwrap() {
        let (key, ad) = (s(&c["key"]), s(&c["ad"]));
        let data = from_b64url(s(&c["data"])).unwrap();
        assert_eq!(
            crypto::open_bytes(key, s(&c["iv"]), s(&c["ct"]), ad).unwrap(),
            data
        );
        assert_eq!(
            crypto::seal_bytes_iv(key, &data, ad, &iv_of(&c["iv"]))
                .unwrap()
                .ct,
            s(&c["ct"])
        );
    }
    for c in v["sealWith"].as_array().unwrap() {
        let (key, ad, data, sealed) = (s(&c["key"]), s(&c["ad"]), s(&c["data"]), s(&c["box"]));
        assert_eq!(crypto::open_with(key, sealed, ad).unwrap(), data);
        assert!(crypto::open_with(key, sealed, "other").is_none());
        let iv = from_b64url(sealed.split('.').next().unwrap())
            .unwrap()
            .try_into()
            .unwrap();
        assert_eq!(crypto::seal_with_iv(key, data, ad, &iv).unwrap(), sealed);
    }
    for c in v["slots"].as_array().unwrap() {
        assert_eq!(
            crypto::slot_id(s(&c["key"]), s(&c["room"]), s(&c["name"])).unwrap(),
            s(&c["id"])
        );
    }
    for c in v["blobs"].as_array().unwrap() {
        let blob = from_b64url(s(&c["blob"])).unwrap();
        let raw = from_b64url(s(&c["raw"])).unwrap();
        assert_eq!(
            crypto::open_blob(s(&c["id"]), s(&c["key"]), &blob).unwrap(),
            raw
        );
        let key = from_b64url(s(&c["key"])).unwrap().try_into().unwrap();
        let again = crypto::seal_blob_with(&raw, key, &blob[..12].try_into().unwrap());
        assert_eq!(
            (again.id.as_str(), again.blob.as_slice()),
            (s(&c["id"]), blob.as_slice())
        );
        let mut torn = blob.clone();
        torn[20] ^= 1;
        assert!(crypto::open_blob(s(&c["id"]), s(&c["key"]), &torn).is_none());
    }
}

#[test]
fn key_wrapping() {
    let v = vectors();
    for c in v["boxes"].as_array().unwrap() {
        let to = identity(&v, s(&c["to"]));
        let xsk = to.xsk.as_deref().unwrap();
        assert_eq!(
            crypto::open_from(xsk, s(&c["box"]), s(&c["info"])).unwrap(),
            s(&c["data"])
        );
        assert!(crypto::open_from(xsk, s(&c["box"]), "wrong info").is_none());
        let again =
            crypto::seal_to(to.xpk.as_deref().unwrap(), s(&c["data"]), s(&c["info"])).unwrap();
        assert_eq!(
            crypto::open_from(xsk, &again, s(&c["info"])).unwrap(),
            s(&c["data"])
        );
    }
}

#[test]
fn membership() {
    for c in vectors()["joinCodes"].as_array().unwrap() {
        assert_eq!(
            crypto::owner_fingerprint(s(&c["ownerPk"])).unwrap(),
            s(&c["ownerFp"])
        );
        let j = crypto::JoinCode {
            room_id: s(&c["roomId"]).into(),
            owner_fp: s(&c["ownerFp"]).into(),
        };
        assert_eq!(crypto::encode_join_code(&j).unwrap(), s(&c["code"]));
        assert_eq!(crypto::decode_join_code(s(&c["code"])).unwrap(), j);
    }
}

#[test]
fn signatures() {
    let v = vectors();
    for id in v["identities"].as_array().unwrap() {
        let parsed: Identity = serde_json::from_value(id.clone()).unwrap();
        assert_eq!(&serde_json::to_value(&parsed).unwrap(), id);
    }
    for c in v["texts"].as_array().unwrap() {
        let id = identity(&v, s(&c["by"]));
        assert_eq!(id.sign_text(s(&c["text"])).unwrap(), s(&c["sig"]));
        assert!(verify_text(&id.pk, s(&c["sig"]), s(&c["text"])));
        assert!(!verify_text(&id.pk, s(&c["sig"]), "something else"));
    }
    for c in v["signed"].as_array().unwrap() {
        let id = identity(&v, s(&c["by"]));
        let ours = Value::Object(id.sign(c["obj"].as_object().unwrap()).unwrap());
        assert_eq!(json::stringify(&ours), s(&c["json"]));
        let mut rest = ours.as_object().unwrap().clone();
        rest.shift_remove("sig");
        assert_eq!(json::canonical(&Value::Object(rest)), s(&c["canonical"]));
        assert!(verify(&c["signed"]));
        let mut bad = c["signed"].clone();
        bad["extra"] = json!(1);
        assert!(!verify(&bad));
    }
}

#[test]
fn requests_and_join_check() {
    let v = vectors();
    for c in v["auth"].as_array().unwrap() {
        let id = identity(&v, s(&c["by"]));
        let ts = c["ts"].as_u64().unwrap();
        let (room, method, path, body) =
            (s(&c["room"]), s(&c["method"]), s(&c["path"]), s(&c["body"]));
        assert_eq!(
            auth::sign_request(&id, room, method, path, body, ts).unwrap(),
            s(&c["token"])
        );
        assert_eq!(
            auth::verify_request(s(&c["token"]), room, method, path, body, ts as f64 + 1000.0)
                .unwrap(),
            id.pk
        );
        assert!(
            auth::verify_request(s(&c["token"]), room, method, path, "tampered", ts as f64)
                .is_none()
        );
        assert!(
            auth::verify_request(
                s(&c["token"]),
                room,
                method,
                path,
                body,
                ts as f64 + 6.0 * 60_000.0
            )
            .is_none()
        );
    }
    let c = &v["sas"];
    let (joiner, owner, room) = (
        identity(&v, s(&c["joiner"])),
        identity(&v, s(&c["owner"])),
        s(&c["room"]),
    );
    assert_eq!(sas::join_nonce(&joiner, room), s(&c["nonce"]));
    assert_eq!(
        sas::signed_join_nonce(&joiner, room).unwrap(),
        s(&c["signedNonce"])
    );
    assert_eq!(
        sas::commit_to(room, &joiner.pk, s(&c["nonce"])).unwrap(),
        s(&c["commit"])
    );
    assert_eq!(
        sas::owner_nonce_statement(room, &joiner.pk, s(&c["commit"])).unwrap(),
        s(&c["statement"])
    );
    assert_eq!(
        owner.sign_text(s(&c["statement"])).unwrap(),
        s(&c["ownerNonce"])
    );
    assert_eq!(
        sas::join_check_code(room, &joiner.pk, s(&c["ownerNonce"]), s(&c["nonce"])).unwrap(),
        s(&c["code"])
    );
}

#[test]
fn frames() {
    let v = vectors();
    for f in v["frames"]["server"].as_array().unwrap() {
        let typed: ServerFrame =
            serde_json::from_value(f.clone()).unwrap_or_else(|e| panic!("{f}: {e}"));
        assert_eq!(&serde_json::to_value(&typed).unwrap(), f);
    }
    for f in v["frames"]["client"].as_array().unwrap() {
        let typed: ClientFrame =
            serde_json::from_value(f.clone()).unwrap_or_else(|e| panic!("{f}: {e}"));
        assert_eq!(&serde_json::to_value(&typed).unwrap(), f);
    }
    assert_eq!(
        serde_json::to_string(&ClientFrame::Ping).unwrap(),
        kiwi_proto::wire::PING
    );
}

#[cfg(feature = "doc")]
#[test]
fn docs() {
    use kiwi_proto::doc;
    let v = vectors();
    let c = &v["docs"];
    let (key, room, th) = (s(&c["key"]), s(&c["room"]), s(&c["th"]));
    let ann = identity(&v, s(&c["by"]));
    let opened = doc::open_update(key, room, th, s(&c["iv"]), s(&c["ct"])).unwrap();
    assert_eq!(opened.pk, ann.pk);
    assert_eq!(b64url(&opened.update), s(&c["update"]));
    assert!(
        doc::open_update(
            key,
            room,
            "AAAAAAAAAAAAAAAAAAAAAA",
            s(&c["iv"]),
            s(&c["ct"])
        )
        .is_none()
    );
    let again = doc::seal_update_iv(key, room, th, &ann, &opened.update, &iv_of(&c["iv"])).unwrap();
    assert_eq!(again.ct, s(&c["ct"]));

    let d = yrs::Doc::new();
    assert!(doc::apply_update(&d, &opened.update));
    assert_eq!(
        serde_json::to_value(doc::blocks_of(&d)).unwrap(),
        c["blocks"]
    );
    assert_eq!(
        doc::writer_floor(&d),
        c["writerFloor"].as_u64().unwrap() as u32
    );
    // Rust edits on top of the TypeScript doc, then a fresh doc reads the whole state back.
    doc::new_block(
        &d,
        "rustblockidAAAAAAAAAAA",
        doc::BlockKind::Tool,
        "carol",
        "from rust",
        1700000002000,
    );
    let fresh = yrs::Doc::new();
    assert!(doc::apply_update(&fresh, &doc::state_as_update(&d)));
    assert_eq!(doc::blocks_of(&fresh).len(), 4);

    let aware = &c["aware"];
    assert_eq!(
        b64url(&doc::open_aware(key, room, th, s(&aware["box"])).unwrap()),
        s(&aware["u"])
    );
}

/// Everything Rust writes for TypeScript to open, from fixed secrets so it never changes.
fn from_rust() -> Value {
    let v = vectors();
    let ann = identity(&v, "ann");
    let carol = Identity::from_seeds("carol", [7; 32], [9; 32]);
    let key = b64url(&[5; 32]);
    let room = "0123456789abcdef0123456789abcdef";
    let small = json!({ "v": 1, "id": "r1", "from": "carol", "kind": "msg", "body": "hi from rust é 😀", "ts": 1700000000000u64 });
    let big = json!({ "v": 1, "id": "r2", "from": "carol", "kind": "msg", "body": "rust ".repeat(300), "ts": 1e21 });
    let seal = |p: &Value, pack: bool, iv: u8| {
        let b = crypto::seal_iv(&key, room, p, pack, &[iv; 12]).unwrap();
        json!({ "payload": p, "pack": pack, "iv": b.iv, "ct": b.ct })
    };
    let mut obj = Map::new();
    obj.insert("z".into(), json!([1, { "b": 2, "a": 1 }]));
    obj.insert("a".into(), json!("x"));
    let blob = crypto::seal_blob_with(b"rust blob bytes", [3; 32], &[4; 12]);
    let ts = 1700000005000u64;
    let nonce = sas::join_nonce(&carol, room);
    let commit = sas::commit_to(room, &carol.pk, &nonce).unwrap();
    let owner_nonce = ann
        .sign_text(&sas::owner_nonce_statement(room, &carol.pk, &commit).unwrap())
        .unwrap();
    let mut out = json!({
        "note": "Written by kiwi-proto's tests (KIWI_WRITE_VECTORS=1 cargo test -p kiwi-proto). Do not edit by hand.",
        "identity": carol,
        "key": key,
        "room": room,
        "seal": [seal(&small, false, 1), seal(&big, true, 2)],
        "sealBytes": { "ad": "kiwi-doc\nroom\nth", "data": b64url(b"bytes"), "box": crypto::seal_bytes_iv(&key, b"bytes", "kiwi-doc\nroom\nth", &[6; 12]).unwrap() },
        "sealWith": { "ad": "mc/member\nroom", "data": "member record", "box": crypto::seal_with_iv(&key, "member record", "mc/member\nroom", &[8; 12]).unwrap() },
        "slot": { "name": "listen", "id": crypto::slot_id(&key, room, "listen").unwrap() },
        "box": { "to": "ann", "info": crypto::key_info(room, 2), "data": key, "box": crypto::seal_to_with(ann.xpk.as_deref().unwrap(), &key, &crypto::key_info(room, 2), [11; 32], &[12; 12]).unwrap() },
        "blob": { "raw": b64url(b"rust blob bytes"), "id": blob.id, "key": blob.key, "blob": b64url(&blob.blob) },
        "text": { "text": "signed in rust", "sig": carol.sign_text("signed in rust").unwrap() },
        "signed": Value::Object(carol.sign(&obj).unwrap()),
        "auth": { "method": "GET", "path": "/rooms/x/ws", "body": "", "ts": ts, "token": auth::sign_request(&carol, room, "GET", "/rooms/x/ws", "", ts).unwrap() },
        "sas": { "owner": "ann", "nonce": nonce, "commit": commit, "ownerNonce": owner_nonce, "code": sas::join_check_code(room, &carol.pk, &owner_nonce, &nonce).unwrap() },
        "joinCode": crypto::encode_join_code(&crypto::JoinCode { room_id: room.into(), owner_fp: crypto::owner_fingerprint(&carol.pk).unwrap() }).unwrap(),
    });
    #[cfg(feature = "doc")]
    {
        use kiwi_proto::doc;
        let d = yrs::Doc::with_client_id(777);
        doc::new_block(
            &d,
            "rustblock1AAAAAAAAAAAA",
            doc::BlockKind::Agent,
            "carol",
            "line one\nline two",
            1700000000000,
        );
        doc::append_to_block(&d, "rustblock1AAAAAAAAAAAA", " streamed\nmore");
        doc::new_block(
            &d,
            "rustblock2AAAAAAAAAAAA",
            doc::BlockKind::Text,
            "carol",
            "",
            1700000000001,
        );
        doc::append_to_block(&d, "rustblock2AAAAAAAAAAAA", "late text");
        doc::mark_posted(&d, "rustblock1AAAAAAAAAAAA");
        doc::new_block(
            &d,
            "rustblock3AAAAAAAAAAAA",
            doc::BlockKind::Comment,
            "carol",
            "back to you",
            1700000000002,
        );
        doc::mark_posted(&d, "rustblock3AAAAAAAAAAAA");
        doc::mark_back(&d, "rustblock3AAAAAAAAAAAA");
        doc::raise_writer_floor(&d, 2);
        let update = doc::state_as_update(&d);
        let th = "rustthreadAAAAAAAAAAAA";
        out["doc"] = json!({
            "th": th,
            "update": b64url(&update),
            "blocks": doc::blocks_of(&d),
            "writerFloor": doc::writer_floor(&d),
            "sealed": doc::seal_update_iv(&key, room, th, &carol, &update, &[13; 12]).unwrap(),
        });
    }
    out
}

#[test]
fn rust_vectors_are_current() {
    let ours = from_rust();
    let path = dir().join("from-rust.json");
    let text = format!("{}\n", serde_json::to_string_pretty(&ours).unwrap());
    if std::env::var_os("KIWI_WRITE_VECTORS").is_some() {
        std::fs::write(&path, &text).unwrap();
    }
    let on_disk: Value = serde_json::from_str(
        &std::fs::read_to_string(&path)
            .expect("vectors/from-rust.json: run KIWI_WRITE_VECTORS=1 cargo test -p kiwi-proto"),
    )
    .unwrap();
    assert_eq!(
        on_disk, ours,
        "vectors/from-rust.json is stale: run KIWI_WRITE_VECTORS=1 cargo test -p kiwi-proto"
    );
    // And everything in it opens in Rust too.
    let key = s(&ours["key"]);
    for c in ours["seal"].as_array().unwrap() {
        assert_eq!(
            crypto::open(key, s(&ours["room"]), s(&c["iv"]), s(&c["ct"])).unwrap(),
            c["payload"]
        );
    }
}

#[test]
fn events() {
    use kiwi_proto::event::{Event, KNOWN_OPS, known_op};
    let v = vectors();
    let ts_ops: Vec<&str> = v["knownOps"].as_array().unwrap().iter().map(s).collect();
    let mut ours: Vec<&str> = KNOWN_OPS.to_vec();
    let mut theirs = ts_ops.clone();
    ours.sort();
    theirs.sort();
    assert_eq!(
        ours, theirs,
        "KNOWN_OPS must match the ops protocol.ts's Event type lists"
    );
    let mut seen = std::collections::BTreeSet::new();
    for e in v["events"].as_array().unwrap() {
        let typed: Event =
            serde_json::from_value(e.clone()).unwrap_or_else(|err| panic!("{e}: {err}"));
        assert!(typed.is_known(), "{e}");
        assert_eq!(typed.op(), s(&e["op"]));
        seen.insert(typed.op().to_string());
        assert_eq!(&serde_json::to_value(&typed).unwrap(), e, "round trip");
    }
    for op in KNOWN_OPS {
        assert!(seen.contains(*op), "no sample event for {op}");
    }
    for e in v["newer"].as_array().unwrap() {
        let typed: Event = serde_json::from_value(e.clone()).unwrap();
        assert!(!typed.is_known() && !known_op(typed.op()));
        assert_eq!(&serde_json::to_value(&typed).unwrap(), e);
    }
    for e in v["notEvents"].as_array().unwrap() {
        let typed: Event = serde_json::from_value(e.clone()).unwrap();
        assert!(!typed.is_well_formed(), "{e} should read as malformed");
        assert_eq!(
            &serde_json::to_value(&typed).unwrap(),
            e,
            "a malformed event still keeps what was sent"
        );
    }
    assert!(serde_json::from_value::<Event>(json!("not an object")).is_err());
    // What kiwi-core's recorded fold inputs hold: fields from older clients, fields a fold writes, wrong types.
    for e in [
        json!({ "op": "hello", "role": "coder", "host": "mac", "dir": "/w" }),
        json!({ "op": "task.update", "task": 3, "after": [17], "handoff": { "branch": "b", "commit": "c", "files": 2 } }),
        json!({ "op": "task.add", "title": "t", "steps": [{ "words": "run", "by": "ann", "run": { "expected": 1, "due": 5 } }] }),
    ] {
        let typed: Event = serde_json::from_value(e.clone()).unwrap();
        assert!(typed.is_well_formed(), "{e}");
        assert_eq!(
            serde_json::to_value(&typed).unwrap(),
            e,
            "unknown fields survive"
        );
    }
    let bad = json!({ "op": "scope.set", "member": "bob", "pk": "p", "scopes": "nope" });
    let typed: Event = serde_json::from_value(bad.clone()).unwrap();
    assert!(typed.is_known() && !typed.is_well_formed());
    assert_eq!(typed.op(), "scope.set");
    assert_eq!(serde_json::to_value(&typed).unwrap(), bad);
    let card = json!({ "op": "card", "os": "linux", "runs": [1, 2], "later": { "x": true } });
    let typed: Event = serde_json::from_value(card.clone()).unwrap();
    assert_eq!(
        serde_json::to_value(&typed).unwrap(),
        card,
        "a card keeps fields this build doesn't know"
    );
    let power: Event = serde_json::from_value(
        json!({ "op": "power.set", "member": "b", "pk": "p", "managesAgents": true, "was": false }),
    )
    .unwrap();
    assert_eq!(
        power.power_change(),
        Some((kiwi_proto::event::Power::ManagesAgents, true))
    );
}

#[test]
fn messages() {
    use kiwi_proto::message::{Kind, Message, Payload};
    let v = vectors();
    for p in v["payloads"].as_array().unwrap() {
        let typed: Payload =
            serde_json::from_value(p.clone()).unwrap_or_else(|err| panic!("{p}: {err}"));
        assert_eq!(&serde_json::to_value(&typed).unwrap(), p, "round trip");
    }
    for m in v["messages"].as_array().unwrap() {
        let typed: Message =
            serde_json::from_value(m.clone()).unwrap_or_else(|err| panic!("{m}: {err}"));
        assert_eq!(&serde_json::to_value(&typed).unwrap(), m, "round trip");
    }
    // What folds tolerate: a kind no client sends, and a `re` that isn't a list.
    let odd: Payload = serde_json::from_value(
        json!({ "v": 1, "id": "x", "from": "a", "kind": "chat", "body": "", "ts": 1, "re": 5 }),
    )
    .unwrap();
    assert_eq!(odd.kind, Kind::Other("chat".into()));
    assert!(odd.re.is_none());
}
