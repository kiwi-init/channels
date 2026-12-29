use super::*;
use crate::devices::{DeviceKind, DeviceList};

fn vectors() -> Value {
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("vectors/pairing.json");
    serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap()
}

fn at(v: &Value) -> i64 {
    v["at"].as_i64().unwrap()
}

fn clock(t: i64) -> impl Fn() -> i64 {
    move || t
}

fn redacted(v: &Value) -> Value {
    match v {
        Value::Object(o) => Value::Object(
            o.iter()
                .map(|(k, x)| match k.as_str() {
                    "sk" | "xsk" => (k.clone(), json!("<secret>")),
                    _ => (k.clone(), redacted(x)),
                })
                .collect(),
        ),
        Value::Array(a) => Value::Array(a.iter().map(redacted).collect()),
        other => other.clone(),
    }
}

fn same(got: &Value, want: &Value, what: &str) {
    assert!(
        got == want,
        "{what}: {} != {}",
        redacted(got),
        redacted(want)
    );
}

fn put(home: &Path, m: &Value) {
    std::fs::write(
        home.join("machine.json"),
        serde_json::to_string_pretty(m).unwrap() + "\n",
    )
    .unwrap();
}

fn file(home: &Path) -> Value {
    serde_json::from_str(&std::fs::read_to_string(home.join("machine.json")).unwrap()).unwrap()
}

fn list_json(l: &DeviceList) -> Value {
    let kind = |k: DeviceKind| match k {
        DeviceKind::Desktop => "desktop",
        DeviceKind::Phone => "phone",
        DeviceKind::Computer => "computer",
    };
    json!({
        "person": l.person,
        "version": l.version,
        "head": l.head,
        "devices": l.devices.iter().map(|d| json!({
            "device": d.device, "dxpk": d.dxpk, "label": d.label, "os": d.os,
            "as": kind(d.kind), "approve": d.approve, "until": d.until, "seq": d.seq,
        })).collect::<Vec<_>>(),
        "revoked": l.revoked,
    })
}

#[test]
fn reads_every_device_list_as_typescript_does() {
    let v = vectors();
    let reads = v["reads"].as_array().unwrap();
    assert_eq!(reads.len(), 47);
    reads.iter().enumerate().for_each(|(i, r)| {
        let got = read_device_list(r["links"].as_array().unwrap());
        let want = &r["read"];
        match got {
            Ok(l) => {
                assert_eq!(want["ok"], json!(true), "list {i}: {}", want["why"]);
                let mut w = want["list"].clone();
                w.as_object_mut().unwrap().remove("revokes");
                assert_eq!(list_json(&l), w, "list {i}");
            }
            Err(why) => assert_eq!(json!(why), want["why"], "list {i}"),
        }
    });
}

#[test]
fn adopt_stores_and_refuses_exactly_what_typescript_does() {
    let v = vectors();
    let relay = v["relay"].as_str().unwrap();
    let adopts = v["adopts"].as_array().unwrap();
    assert_eq!(adopts.len(), 33);
    adopts.iter().enumerate().for_each(|(i, a)| {
        let home = tempfile::tempdir().unwrap();
        put(home.path(), &a["start"]);
        let got = adopt(home.path(), relay, &a["params"], &clock(at(&v)));
        let want = &a["result"];
        match got {
            Ok(()) => assert_eq!(want["ok"], json!(true), "adopt {i}: {}", want["error"]),
            Err(e) => assert_eq!(json!(e), want["error"], "adopt {i}"),
        }
        same(
            &file(home.path()),
            &a["after"],
            &format!("adopt {i}: machine.json"),
        );
    });
}

fn without_split_time(v: &Value) -> Value {
    let mut out = v.clone();
    if let Some(s) = out
        .pointer_mut("/device/split")
        .and_then(Value::as_object_mut)
    {
        s.shift_remove("at");
    }
    out
}

#[test]
fn a_heard_device_list_changes_what_typescript_changes() {
    let v = vectors();
    let takes = v["takes"].as_array().unwrap();
    assert_eq!(takes.len(), 66);
    takes.iter().enumerate().for_each(|(i, t)| {
        let home = tempfile::tempdir().unwrap();
        put(home.path(), &t["start"]);
        let got = t["links"].as_array().map_or(Taken::Nothing, |links| {
            take_device_list(home.path(), links, at(&v)).unwrap()
        });
        let want = match t["result"].as_str() {
            Some("longer") => Taken::Longer,
            Some("revoked") => Taken::Revoked,
            Some("split") => Taken::Split,
            Some("heard") => Taken::Heard,
            _ => Taken::Nothing,
        };
        assert_eq!(got, want, "take {i}");
        same(
            &without_split_time(&file(home.path())),
            &without_split_time(&t["after"]),
            &format!("take {i}: machine.json"),
        );
    });
}

#[test]
fn unpair_leaves_what_typescript_leaves() {
    let v = vectors();
    let unpairs = v["unpairs"].as_array().unwrap();
    assert_eq!(unpairs.len(), 5);
    unpairs.iter().enumerate().for_each(|(i, u)| {
        let home = tempfile::tempdir().unwrap();
        put(home.path(), &u["start"]);
        let was = unpair(home.path()).unwrap();
        assert_eq!(was.is_some(), u["start"] != u["stored"], "unpair {i}");
        same(&file(home.path()), &u["stored"], &format!("unpair {i}"));
    });
}

#[test]
fn a_device_list_past_its_expiry_no_longer_lists_this_computer() {
    let v = vectors();
    let a = &v["adopts"][1];
    assert!(a["params"]["links"].is_array());
    let until = v["reads"][0]["read"]["list"]["devices"][1]["until"]
        .as_i64()
        .unwrap();
    let home = tempfile::tempdir().unwrap();
    put(home.path(), &a["start"]);
    let late = adopt(
        home.path(),
        v["relay"].as_str().unwrap(),
        &a["params"],
        &clock(until),
    );
    assert_eq!(
        late,
        Err("that device list doesn't list this computer".into())
    );
    same(
        &file(home.path()),
        &a["start"],
        "machine.json after a late list",
    );
}

#[test]
fn adopted_files_are_private_and_backed_up() {
    let v = vectors();
    let a = &v["adopts"][0];
    let home = tempfile::tempdir().unwrap();
    put(home.path(), &a["start"]);
    adopt(
        home.path(),
        v["relay"].as_str().unwrap(),
        &a["params"],
        &clock(at(&v)),
    )
    .unwrap();
    let bak: Value = serde_json::from_str(
        &std::fs::read_to_string(home.path().join("machine.json.bak")).unwrap(),
    )
    .unwrap();
    same(&bak, &a["after"], "machine.json.bak");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        ["machine.json", "machine.json.bak"].iter().for_each(|f| {
            let mode = std::fs::metadata(home.path().join(f))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600, "{f}");
        });
    }
    std::fs::remove_file(home.path().join("machine.json")).unwrap();
    let restored = load_machine(home.path()).unwrap().map(Value::Object);
    same(
        &restored.unwrap_or_default(),
        &a["after"],
        "restored machine",
    );
    same(
        &file(home.path()),
        &a["after"],
        "machine.json after restore",
    );
}

#[test]
fn a_fresh_home_gets_a_key_and_keeps_it() {
    let home = tempfile::tempdir().unwrap();
    let m = ensure_machine(home.path(), "http://r").unwrap();
    let id = &m["identity"];
    assert_eq!(id["name"], "machine");
    ["pk", "sk", "xpk", "xsk"].iter().for_each(|k| {
        assert!(id[*k].as_str().is_some_and(|s| !s.is_empty()), "{k}");
    });
    assert_eq!(m["relay"], "http://r");
    assert!(m["label"].as_str().is_some_and(|l| !l.is_empty()));
    let again = ensure_machine(home.path(), "http://other").unwrap();
    same(&again["identity"], &m["identity"], "identity");
    assert_eq!(again["relay"], "http://other");
    same(&file(home.path()), &Value::Object(again), "machine.json");
}

#[test]
fn a_key_without_an_exchange_key_gets_one_and_keeps_its_signing_key() {
    let home = tempfile::tempdir().unwrap();
    let id = Identity::generate("machine");
    put(
        home.path(),
        &json!({"identity": {"name": "machine", "pk": id.pk, "sk": id.sk}, "label": "box", "relay": "http://r"}),
    );
    let m = ensure_machine(home.path(), "http://r").unwrap();
    assert_eq!(m["identity"]["pk"], json!(id.pk));
    assert!(
        m["identity"]["sk"] == json!(id.sk),
        "the signing key changed"
    );
    assert!(m["identity"]["xpk"].as_str().is_some_and(|s| s.len() == 43));
    assert!(m["identity"]["xsk"].is_string());
}

#[test]
fn an_unreadable_key_file_without_a_backup_is_refused_and_left_alone() {
    let v = vectors();
    let home = tempfile::tempdir().unwrap();
    std::fs::write(home.path().join("machine.json"), "{not json").unwrap();
    let e = adopt(
        home.path(),
        "http://r",
        &v["adopts"][0]["params"],
        &clock(at(&v)),
    )
    .unwrap_err();
    assert!(
        e.ends_with("is unreadable and there is no backup of it: move it aside to make this computer a new key, and pair it again"),
        "{e}"
    );
    assert!(unpair(home.path()).is_err());
    assert_eq!(
        std::fs::read_to_string(home.path().join("machine.json")).unwrap(),
        "{not json"
    );
}

#[test]
fn a_cert_counts_its_name_in_utf16_units_and_wants_an_integer_time() {
    let person = Identity::generate("person");
    let machine = Identity::generate("machine");
    let cert = |name: &str, at: Value| {
        let o = json!({"kind": "kiwi-machine-cert", "v": 1, "name": name, "machine": machine.pk,
            "mxpk": machine.xpk, "label": "box", "at": at});
        Value::Object(person.sign(o.as_object().unwrap()).unwrap())
    };
    assert!(read_machine_cert(&cert(&"🥝".repeat(40), json!(1))).is_some());
    assert!(read_machine_cert(&cert(&"🥝".repeat(41), json!(1))).is_none());
    assert!(read_machine_cert(&cert("Ada", json!(1.5))).is_none());
}

#[test]
fn two_adoptions_racing_for_different_people_leave_one_standing() {
    let v = vectors();
    let relay = v["relay"].as_str().unwrap().to_string();
    let ada = v["adopts"][0].clone();
    let mallory = v["adopts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| {
            a["params"]["person"]["name"] == "Mallory" && a["params"]["cert"]["label"] == "takeover"
        })
        .unwrap()["params"]
        .clone();
    let home = tempfile::tempdir().unwrap();
    put(home.path(), &ada["start"]);
    let now = at(&v);
    let run = |p: Value| {
        let (h, r) = (home.path().to_path_buf(), relay.clone());
        std::thread::spawn(move || adopt(&h, &r, &p, &clock(now)))
    };
    let (a, b) = (run(ada["params"].clone()), run(mallory));
    let results = [a.join().unwrap(), b.join().unwrap()];
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    let refused = results.iter().find_map(|r| r.clone().err()).unwrap();
    assert!(
        refused.starts_with("this computer is already paired with "),
        "{refused}"
    );
}

#[test]
fn an_adopted_computer_vouches_for_its_agents_in_join_requests() {
    let v = vectors();
    let relay = v["relay"].as_str().unwrap();
    let room = "0123456789abcdef0123456789abcdef";
    let agent = Identity::generate("agent");
    [(0, "computer", "kiwi-vouch"), (1, "device", "kiwi-device")]
        .iter()
        .for_each(|(i, want, statement)| {
            let a = &v["adopts"][*i];
            let home = tempfile::tempdir().unwrap();
            put(home.path(), &a["start"]);
            let (before, _) = crate::session::join::computer_claims(home.path(), room, &agent.pk);
            assert!(before.is_empty());
            adopt(home.path(), relay, &a["params"], &clock(at(&v))).unwrap();
            let (claims, reach) =
                crate::session::join::computer_claims(home.path(), room, &agent.pk);
            let machine = a["start"]["identity"]["pk"].as_str().unwrap();
            assert_eq!(reach.map(|r| r.0).as_deref(), Some(machine));
            assert!(kiwi_proto::identity::verify_text(
                machine,
                claims[*want]["vouch"].as_str().unwrap(),
                &format!("{statement}\n{room}\n{}", agent.pk)
            ));
            unpair(home.path()).unwrap();
            let (after, _) = crate::session::join::computer_claims(home.path(), room, &agent.pk);
            assert!(after.is_empty());
        });
}

#[test]
fn a_paused_computer_makes_no_device_claim_and_says_its_lists_disagree() {
    let v = vectors();
    let takes = v["takes"].as_array().unwrap();
    let claimed = |m: &Value| {
        let home = tempfile::tempdir().unwrap();
        put(home.path(), m);
        let room = "0123456789abcdef0123456789abcdef";
        let (claims, _) = crate::session::join::computer_claims(home.path(), room, "agent");
        (claims.contains_key("device"), list_split(home.path()))
    };
    assert_eq!(claimed(&takes[PAUSED]["start"]), (true, false));
    assert_eq!(claimed(&takes[PAUSED]["after"]), (false, true));
}

const PAUSED: usize = 41;

#[test]
fn a_removed_or_paused_device_gains_nothing_by_renewing_its_own_entry() {
    let v = vectors();
    [REMOVED_RENEWS, PAUSED_RENEWS].iter().for_each(|&i| {
        let take = &v["takes"][i];
        let renewal = take["links"].as_array().unwrap().last().unwrap();
        assert_eq!(renewal["op"], "renew");
        assert_eq!(renewal["pk"], renewal["device"]);
        assert_eq!(take["result"], "longer");
        let device = take["after"]["device"].as_object().unwrap();
        assert!(paused_or_removed(
            device,
            renewal["device"].as_str().unwrap()
        ));
    });
}

#[test]
fn a_device_added_by_a_removed_one_is_held_until_another_device_removes_its_adder() {
    let v = vectors();
    let claims = |m: &Value| {
        let home = tempfile::tempdir().unwrap();
        put(home.path(), m);
        let room = "0123456789abcdef0123456789abcdef";
        let (claims, _) = crate::session::join::computer_claims(home.path(), room, "agent");
        (claims.contains_key("device"), list_split(home.path()))
    };
    let of = |i: usize, k: &str| claims(&v["takes"][i][k]);
    assert_eq!(of(HELD_ADDER_LEAVES, "start"), (false, true));
    assert_eq!(of(HELD_ADDER_LEAVES, "after"), (false, true));
    assert!(of(HELD_ADDER_REMOVED, "after").0);
}

const HELD_ADDER_LEAVES: usize = 64;
const HELD_ADDER_REMOVED: usize = 65;

#[test]
fn branching_lists_are_judged_exactly_as_typescript_judges_them() {
    use crate::devices::{Standing, add_branch, held_in, standings_in};
    let v = vectors();
    let judged = v["judged"].as_array().unwrap();
    assert_eq!(judged.len(), 80);
    for (n, j) in judged.iter().enumerate() {
        let kept = j["kept"].as_array().unwrap().as_slice();
        let given: Vec<&[Value]> = j["given"]
            .as_array()
            .unwrap()
            .iter()
            .map(|g| g.as_array().unwrap().as_slice())
            .collect();
        let lists: Vec<&[Value]> = [kept].into_iter().chain(given.iter().copied()).collect();
        let standings: std::collections::HashMap<&str, &str> = standings_in(&lists)
            .into_iter()
            .map(|(pk, s)| {
                (
                    pk,
                    if s == Standing::Removed {
                        "removed"
                    } else {
                        "paused"
                    },
                )
            })
            .collect();
        assert_eq!(json!(standings), j["standings"], "standings {n}");
        let held = held_in(kept, &given);
        assert_eq!(json!(held.devices), j["devices"], "devices {n}");
        assert_eq!(json!(held.approvals), j["approvals"], "approvals {n}");
        let mut branches: Vec<&[Value]> = Vec::new();
        for (g, step) in given.iter().zip(j["steps"].as_array().unwrap()) {
            let next = add_branch(kept, &branches, g, "a");
            let places: Option<Vec<usize>> = next.as_ref().map(|next| {
                next.iter()
                    .map(|b| given.iter().position(|g| std::ptr::eq(*g, *b)).unwrap())
                    .collect()
            });
            assert_eq!(json!(places), *step, "steps {n}");
            branches = next.unwrap_or(branches);
        }
    }
}

const REMOVED_RENEWS: usize = 47;
const PAUSED_RENEWS: usize = 49;

fn lone_surrogate_main(label: &str, extra: &str) -> String {
    let id = Identity::generate("machine");
    format!(
        "{{\"identity\":{},\"label\":\"{label}\",\"relay\":\"http://r\"{extra}}}\n",
        serde_json::to_string(&id).unwrap()
    )
}

fn backup_of_another_pairing(home: &Path) -> Vec<u8> {
    let v = vectors();
    let older = serde_json::to_string_pretty(&v["adopts"][0]["after"]).unwrap() + "\n";
    std::fs::write(home.join("machine.json.bak"), &older).unwrap();
    older.into_bytes()
}

#[test]
fn a_main_file_typescript_reads_but_rust_cannot_hold_is_never_replaced_or_rewritten() {
    let v = vectors();
    let mains = [
        lone_surrogate_main("\\ud800", ""),
        lone_surrogate_main("box", ",\"note\":\"a\\udc00b\""),
        lone_surrogate_main("box", ",\"size\":1e400"),
    ];
    mains.iter().enumerate().for_each(|(i, main)| {
        [false, true].iter().for_each(|with_backup| {
            let home = tempfile::tempdir().unwrap();
            let h = home.path();
            std::fs::write(h.join("machine.json"), main).unwrap();
            let bak = with_backup.then(|| backup_of_another_pairing(h));
            let refusals = [
                load_machine(h).err(),
                read_only(h).err(),
                ensure_machine(h, "http://other").err(),
                adopt(h, "http://r", &v["adopts"][0]["params"], &clock(at(&v))).err(),
                unpair(h).err(),
            ];
            refusals.iter().for_each(|e| {
                assert!(
                    e.as_deref().is_some_and(|e| e.contains("can't hold")),
                    "main {i}, backup {with_backup}: {e:?}"
                );
            });
            assert_eq!(
                std::fs::read(h.join("machine.json")).unwrap(),
                main.as_bytes(),
                "main {i}, backup {with_backup}: machine.json bytes"
            );
            assert_eq!(
                std::fs::read(h.join("machine.json.bak")).ok(),
                bak,
                "main {i}, backup {with_backup}: machine.json.bak bytes"
            );
            let (claims, _) = crate::session::join::computer_claims(
                h,
                "0123456789abcdef0123456789abcdef",
                "agent",
            );
            assert!(claims.is_empty(), "main {i}: no vouch from the backup");
            assert!(crate::invite::machine_identity(h).is_none());
        });
    });
}

#[test]
fn a_main_file_nobody_can_parse_still_gives_way_to_its_backup() {
    let home = tempfile::tempdir().unwrap();
    let h = home.path();
    std::fs::write(
        h.join("machine.json"),
        "{\"identity\": {\"pk\": \"x\", \"sk\"",
    )
    .unwrap();
    let older = backup_of_another_pairing(h);
    let restored = load_machine(h).unwrap().map(Value::Object);
    same(
        &restored.unwrap_or_default(),
        &vectors()["adopts"][0]["after"],
        "restored machine",
    );
    assert_eq!(std::fs::read(h.join("machine.json")).unwrap(), older);
}

#[test]
fn a_list_entry_that_expires_while_the_adoption_waits_is_refused() {
    let v = vectors();
    let a = v["adopts"][1].clone();
    assert!(a["params"]["links"].is_array());
    let until = v["reads"][0]["read"]["list"]["devices"][1]["until"]
        .as_i64()
        .unwrap();
    let home = tempfile::tempdir().unwrap();
    put(home.path(), &a["start"]);
    let now = std::sync::Arc::new(std::sync::atomic::AtomicI64::new(until - 1));
    let queued = PAIRING.lock().unwrap();
    let waiting = {
        let (h, r, p, now) = (
            home.path().to_path_buf(),
            v["relay"].as_str().unwrap().to_string(),
            a["params"].clone(),
            now.clone(),
        );
        std::thread::spawn(move || {
            adopt(&h, &r, &p, &|| {
                now.load(std::sync::atomic::Ordering::SeqCst)
            })
        })
    };
    std::thread::sleep(std::time::Duration::from_millis(50));
    now.store(until, std::sync::atomic::Ordering::SeqCst);
    drop(queued);
    assert_eq!(
        waiting.join().unwrap(),
        Err("that device list doesn't list this computer".into())
    );
    same(
        &file(home.path()),
        &a["start"],
        "machine.json after a late list",
    );
}

#[test]
fn the_json_check_takes_what_json_parse_takes_and_nothing_else() {
    let fixture =
        std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("vectors/pairing.json"))
            .unwrap();
    let taken = [
        fixture.as_str(),
        " {\"a\": [1, -0.5e-3, true, false, null, {}, []], \"b\": \"\\ud800\\u00e9\\\"\"}\r\n",
        "0",
        "\"x\"",
        "[[[[[]]]]]",
    ];
    taken
        .iter()
        .for_each(|t| assert!(js_parses(t), "{}", &t[..t.len().min(40)]));
    let refused = [
        "",
        "{\"a\":1,}",
        "[1 2]",
        "01",
        "\"\\x\"",
        "{\"a\"}",
        "{} x",
        "[1,]",
        "-",
        "1.",
        "1e",
        "\"a\nb\"",
        "tru",
        "{'a':1}",
        "\u{feff}{}",
    ];
    refused.iter().for_each(|t| assert!(!js_parses(t), "{t:?}"));
    assert_eq!(
        kiwi_proto::halves::mended("{\"a\":\"\\ud800x\\ud83e\\udd5d\\\\ud800\\udc00\"}"),
        "{\"a\":\"\\ufffdx\\ud83e\\udd5d\\\\ud800\\ufffd\"}"
    );
}
