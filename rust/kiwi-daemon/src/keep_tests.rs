use super::*;

const ROOM: &str = "0123456789abcdef0123456789abcdef";
const PAUSED: usize = 41;
const REVOKED: usize = 8;

struct Here {
    home: tempfile::TempDir,
    now: i64,
}

fn vectors() -> Value {
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("vectors/pairing.json");
    serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap()
}

fn here(machine: Option<&Value>) -> Here {
    let home = tempfile::tempdir().unwrap();
    if let Some(m) = machine {
        std::fs::write(home.path().join("machine.json"), m.to_string()).unwrap();
    }
    let now = vectors()["at"].as_i64().unwrap();
    Here { home, now }
}

fn listed() -> Here {
    here(Some(&vectors()["takes"][PAUSED]["start"]))
}

impl Here {
    fn seat(&self, dir: &str, name: &str) -> String {
        let id = Identity::generate(name);
        self.write(dir, name, &json!(id));
        id.pk
    }

    fn write(&self, dir: &str, name: &str, id: &Value) {
        let dir = self.home.path().join("identities").join(dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(format!("{name}.json")), id.to_string()).unwrap();
    }

    fn keep(&self, agents: &[(&str, &str)]) -> Result<Option<Value>, String> {
        self.keep_at(agents, self.now)
    }

    fn keep_at(&self, agents: &[(&str, &str)], now: i64) -> Result<Option<Value>, String> {
        let agents: Vec<Value> = agents
            .iter()
            .map(|(pk, from)| json!({ "pk": pk, "from": from }))
            .collect();
        let ask = read_ask(&json!({ "room": ROOM, "agents": agents })).unwrap();
        proof(self.home.path(), &ask, now)
    }
}

fn key(name: &str) -> String {
    Identity::generate(name).pk
}

#[test]
fn a_listed_computer_signs_for_each_agent_whose_key_it_holds() {
    let h = listed();
    let (a, b, old) = (h.seat(ROOM, "a"), h.seat("", "b"), key("old"));
    let got = h.keep(&[(&a, &old), (&b, &old)]).unwrap().unwrap();
    let machine = &vectors()["takes"][PAUSED]["start"];
    assert_eq!(got["links"], machine["device"]["links"]);
    let me = machine["identity"]["pk"].as_str().unwrap();
    assert_eq!(got["keep"]["device"], me);
    let agents = got["keep"]["agents"].as_array().unwrap();
    assert_eq!(agents.len(), 2);
    let signed = |i: usize, room: &str, pk: &str, from: &str, what: &str| {
        let vouch = agents[i]["vouch"].as_str().unwrap();
        verify_text(me, vouch, &format!("{what}\n{room}\n{pk}\n{from}"))
    };
    assert!(signed(0, ROOM, &a, &old, "kiwi-keep"));
    assert!(signed(1, ROOM, &b, &old, "kiwi-keep"));
    assert!(!signed(0, ROOM, &b, &old, "kiwi-keep"));
    assert!(!signed(0, ROOM, &a, me, "kiwi-keep"));
    assert!(!signed(0, &"0".repeat(32), &a, &old, "kiwi-keep"));
}

#[test]
fn an_agent_that_lives_elsewhere_is_left_out_and_none_at_all_is_said() {
    let h = listed();
    let (mine, old) = (h.seat(ROOM, "mine"), key("old"));
    let other_room = h.seat("ffffffffffffffffffffffffffffffff", "other");
    let got = h
        .keep(&[(&mine, &old), (&other_room, &old), (&key("away"), &old)])
        .unwrap()
        .unwrap();
    let agents = got["keep"]["agents"].as_array().unwrap();
    assert_eq!(agents.len(), 1);
    assert_eq!(agents[0]["pk"], mine.as_str());
    assert_eq!(h.keep(&[(&other_room, &old)]), Err(NOT_HERE.into()));
}

#[test]
fn an_agent_that_left_isnt_kept_although_its_key_is_still_here() {
    let h = listed();
    let (stays, gone, old) = (h.seat(ROOM, "stays"), h.seat(ROOM, "gone"), key("old"));
    let cfg = json!({ "left": { ROOM: [gone] } });
    std::fs::write(h.home.path().join("config.json"), cfg.to_string()).unwrap();
    let got = h.keep(&[(&stays, &old), (&gone, &old)]).unwrap().unwrap();
    let agents = got["keep"]["agents"].as_array().unwrap();
    assert_eq!(agents.len(), 1);
    assert_eq!(agents[0]["pk"], stays.as_str());
    assert_eq!(h.keep(&[(&gone, &old)]), Err(NOT_HERE.into()));
}

#[test]
fn only_a_key_the_daemon_would_use_counts() {
    let h = listed();
    let old = key("old");
    let shared = h.seat("", "fox");
    let own = h.seat(ROOM, "fox");
    assert_eq!(h.keep(&[(&shared, &old)]), Err(NOT_HERE.into()));
    assert!(h.keep(&[(&own, &old)]).unwrap().is_some());

    let id = json!(Identity::generate("owl"));
    let pk = id["pk"].as_str().unwrap();
    let mut no_secret = id.clone();
    no_secret.as_object_mut().unwrap().remove("sk");
    let mut empty_secret = id.clone();
    empty_secret["sk"] = json!("");
    let mut another_secret = id.clone();
    another_secret["sk"] = json!(Identity::generate("owl").sk);
    let mut another_name = id.clone();
    another_name["name"] = json!("hawk");
    [no_secret, empty_secret, another_secret, another_name]
        .iter()
        .enumerate()
        .for_each(|(i, bad)| {
            h.write(ROOM, "owl", bad);
            assert_eq!(h.keep(&[(pk, &old)]), Err(NOT_HERE.into()), "{i}");
        });
    h.write(ROOM, "owl", &id);
    assert!(h.keep(&[(pk, &old)]).unwrap().is_some());
}

#[test]
fn a_dispute_about_another_device_doesnt_stop_it() {
    let v = vectors();
    let disputed: Vec<Here> = v["takes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| here(Some(&t["after"])))
        .filter(|h| crate::pairing::list_split(h.home.path()))
        .collect();
    let signs = |h: &Here| {
        let a = h.seat(ROOM, "a");
        h.keep(&[(&a, &key("old"))]).unwrap().is_some()
    };
    assert!(disputed.iter().any(signs));
    assert!(!disputed.iter().all(signs));
}

#[test]
fn a_computer_that_isnt_on_the_list_signs_nothing() {
    let v = vectors();
    let start = &v["takes"][PAUSED]["start"];
    let mut certified_only = start.clone();
    certified_only.as_object_mut().unwrap().remove("device");
    let mut unlisted = start.clone();
    unlisted["device"]["links"] = json!([start["device"]["links"][0]]);
    let mut forged = start.clone();
    forged["device"]["links"][1]["label"] = json!("another name");
    let revoked = &v["takes"][REVOKED]["after"];
    let paused = &v["takes"][PAUSED]["after"];
    let nothing = [
        ("never paired", None),
        ("no device list", Some(&certified_only)),
        ("not on the list", Some(&unlisted)),
        ("a forged list", Some(&forged)),
        ("removed", Some(revoked)),
        ("paused", Some(paused)),
    ];
    nothing.iter().for_each(|(what, machine)| {
        let h = here(*machine);
        let a = h.seat(ROOM, "a");
        assert_eq!(h.keep(&[(&a, &key("old"))]), Ok(None), "{what}");
    });
}

#[test]
fn an_entry_that_ran_out_signs_nothing() {
    let h = listed();
    let (a, old) = (h.seat(ROOM, "a"), key("old"));
    assert!(h.keep(&[(&a, &old)]).unwrap().is_some());
    let m = &vectors()["takes"][PAUSED]["start"];
    let list = read_device_list(m["device"]["links"].as_array().unwrap()).unwrap();
    let me = m["identity"]["pk"].as_str().unwrap();
    let until = listed_computer(&list, me, h.now).unwrap().until;
    assert!(h.keep_at(&[(&a, &old)], until - 1).unwrap().is_some());
    assert_eq!(h.keep_at(&[(&a, &old)], until), Ok(None));
}

#[test]
fn an_ask_is_a_room_and_1_to_64_agents_each_with_two_keys() {
    let k = "k".repeat(43);
    let agent = json!({ "pk": k, "from": k });
    let ok = |room: &str, agents: Value| read_ask(&json!({ "room": room, "agents": agents }));
    assert!(ok(ROOM, json!([agent])).is_some());
    assert!(ok(ROOM, json!(vec![agent.clone(); 64])).is_some());
    [
        ok(ROOM, json!([])),
        ok(ROOM, json!(vec![agent.clone(); 65])),
        ok(ROOM, json!(null)),
        ok("x", json!([agent])),
        ok(&"A".repeat(32), json!([agent])),
        ok(ROOM, json!([{ "pk": k }])),
        ok(ROOM, json!([agent, { "pk": "short", "from": k }])),
        read_ask(&json!({ "room": ROOM })),
    ]
    .iter()
    .enumerate()
    .for_each(|(i, bad)| assert!(bad.is_none(), "{i}"));
}
