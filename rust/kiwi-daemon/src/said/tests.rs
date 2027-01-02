use super::book::Out;
use super::*;
use crate::session::state::tests::{record, relay_with};
use crate::supervised::Supervised;
use kiwi_proto::Identity;
use std::path::{Path, PathBuf};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const MACHINE_DAY: i64 = 24 * 3_600_000;

fn obj(v: &Value) -> &Map<String, Value> {
    v.as_object().unwrap()
}

fn signed(id: &Identity, v: Value) -> Value {
    Value::Object(id.sign(obj(&v)).unwrap())
}

fn person_record(owner: &Identity, key: &str, who: &Identity) -> Value {
    let rec = json!({"room": "ROOM", "member": who.pk, "mxpk": who.xpk, "name": who.name, "kind": "human", "at": 1});
    let rec = signed(owner, rec).to_string();
    let ad = kiwi_core::member_record::record_ad("ROOM");
    let rec = kiwi_proto::crypto::seal_with(key, &rec, &ad).unwrap();
    json!({"pk": who.pk, "xpk": who.xpk, "rec": rec, "e": 0, "active": 1})
}

#[derive(Clone, Copy, PartialEq)]
enum Line {
    Open,
    Cut,
    NoAnswers,
    NoSingleReads,
    RefusesAClaim,
}

const REFUSED_CLAIM: &str = "a-claim-the-relay-refuses";

async fn wire_to(relay: &str) -> (String, Arc<Mutex<Line>>) {
    let host = relay.strip_prefix("http://").unwrap().to_string();
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    let line = Arc::new(Mutex::new(Line::Open));
    let now = line.clone();
    tokio::spawn(async move {
        while let Ok((mut near, _)) = l.accept().await {
            let how = *now.lock().unwrap();
            let host = host.clone();
            tokio::spawn(async move {
                if how == Line::Cut {
                    return;
                }
                let mut first = vec![0u8; 65_536];
                let n = near.read(&mut first).await.unwrap_or(0);
                let asks = String::from_utf8_lossy(&first[..n]).into_owned();
                if how == Line::NoSingleReads && asks.contains("limit=1&") {
                    return;
                }
                if how == Line::RefusesAClaim && asks.contains(REFUSED_CLAIM) {
                    let body = r#"{"error":"off","tag":"OffClock"}"#;
                    let n = body.len();
                    let said = format!(
                        "HTTP/1.1 412 Precondition Failed\r\ncontent-length: {n}\r\nconnection: close\r\n\r\n{body}"
                    );
                    let _ = near.write_all(said.as_bytes()).await;
                    return;
                }
                let mut far = tokio::net::TcpStream::connect(host).await.unwrap();
                far.write_all(&first[..n]).await.unwrap();
                if how == Line::NoAnswers && first.starts_with(b"POST") {
                    let mut answer = Vec::new();
                    let _ = far.read_to_end(&mut answer).await;
                    return;
                }
                let _ = tokio::io::copy_bidirectional(&mut near, &mut far).await;
            });
        }
    });
    (url, line)
}

fn fake_claude(dir: &Path) -> PathBuf {
    let bin = dir.join("claude");
    let script = r#"#!/bin/sh
while read -r line; do
  printf '%s\n' "$line" >> DIR/asked
  echo '{"type":"system","subtype":"init","session_id":"s1"}'
  echo '{"type":"assistant","message":{"content":[{"type":"text","text":"let me look"},{"type":"tool_use","id":"t","name":"Bash","input":{}}]}}'
  while [ -e DIR/slow ]; do sleep 0.05; done
  if [ -e DIR/bad ]; then
    rm DIR/bad
    echo '{"type":"result","subtype":"error","is_error":true,"errors":["broke"]}'
  else
    echo '{"type":"assistant","message":{"content":[{"type":"text","text":"the closing text"}]}}'
    echo '{"type":"result","subtype":"success","is_error":false,"result":"the closing text"}'
  fi
done
"#;
    crate::test_program::put_program(&bin, &script.replace("DIR", &dir.to_string_lossy()));
    bin
}

fn fake_kimi(dir: &Path) -> PathBuf {
    let bin = fake_claude(dir);
    let script = r#"#!/bin/sh
says() {
  echo "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"a-1\",\"update\":$1}}"
}
while read -r line; do
  id=$(printf '%s' "$line" | grep -o '"id":[^,}]*' | head -n 1)
  case "$line" in
    *'"method":"initialize"'*) echo "{$id,\"result\":{}}" ;;
    *'"method":"session/new"'*) echo "{$id,\"result\":{\"sessionId\":\"a-1\"}}" ;;
    *'"method":"session/prompt"'*)
      printf '%s\n' "$line" >> DIR/asked
      asks=no
      case "$line" in *"what's left"*) asks=yes ;; esac
      if [ $asks = yes ] && [ -e DIR/refuses ]; then
        rm DIR/refuses
        echo "{$id,\"error\":{\"message\":\"Invalid request: another turn is already in progress\"}}"
        says '{"sessionUpdate":"tool_call","toolCallId":"t","title":"make","kind":"execute"}'
        if [ -e DIR/dies ]; then rm DIR/dies; exit 3; fi
        says '{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"The build is stopped."}}'
        says '{"sessionUpdate":"usage_update","used":1,"size":2}'
        continue
      fi
      text="the closing text"
      if [ $asks = yes ] && [ -e DIR/limit ]; then rm DIR/limit; text="Usage limit reached"; fi
      says "{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{\"type\":\"text\",\"text\":\"$text\"}}"
      echo "{$id,\"result\":{\"stopReason\":\"end_turn\"}}" ;;
  esac
done
"#;
    crate::test_program::put_program(&bin, &script.replace("DIR", &dir.to_string_lossy()));
    bin
}

struct World {
    owner: Identity,
    ann: Identity,
    ant: Identity,
    lead: Identity,
    key: String,
    url: String,
    machine: String,
    line: Arc<Mutex<Line>>,
    daemon: crate::Daemon,
    home: tempfile::TempDir,
    work: tempfile::TempDir,
}

impl World {
    async fn start() -> World {
        World::start_with("claude").await
    }

    async fn start_with(harness: &str) -> World {
        let [owner, ann, lead, ant] = ["jo", "ann", "bee", "ant"].map(Identity::generate);
        let key = kiwi_proto::crypto::new_channel_key();
        let members = json!([
            record(&owner, &key, &owner),
            person_record(&owner, &key, &ann),
            record(&owner, &key, &lead),
            record(&owner, &key, &ant)
        ]);
        let (url, _) = relay_with(vec![], members).await;
        World::on([owner, ann, lead, ant], key, url, harness).await
    }

    async fn on(who: [Identity; 4], key: String, url: String, harness: &str) -> World {
        let [owner, ann, lead, ant] = who;
        let (wire, line) = wire_to(&url).await;
        let home = tempfile::tempdir().unwrap();
        let work = tempfile::tempdir().unwrap();
        let ids = home
            .path()
            .join("identities")
            .join(crate::keys::safe("ROOM"));
        std::fs::create_dir_all(&ids).unwrap();
        std::fs::write(ids.join("bee.json"), serde_json::to_string(&lead).unwrap()).unwrap();
        let config = json!({ "channels": { "ch": {
            "relay": wire, "roomId": "ROOM", "ownerPk": owner.pk, "epoch": 0, "keys": { "0": key }
        } } });
        std::fs::write(home.path().join("config.json"), config.to_string()).unwrap();
        let runners = crate::runner_live::Runners::default();
        let store = crate::store::Store::open(&crate::paths::store_path(home.path())).unwrap();
        let sup = Supervised::start_with(
            home.path().to_path_buf(),
            store,
            runners.clone(),
            200,
            kiwi_harness::Knobs::default(),
        );
        let plugins = crate::Plugins {
            harness: Arc::new(sup),
            ..Default::default()
        };
        let daemon = crate::Daemon::start(home.path(), plugins).await.unwrap();
        let _ = runners.shared.set(Arc::downgrade(&daemon.shared));
        let machine = pairing::read_only(home.path()).unwrap().unwrap()["identity"]["pk"]
            .as_str()
            .unwrap()
            .to_owned();
        let w = World {
            owner,
            ann,
            ant,
            lead,
            key,
            url,
            machine,
            line,
            daemon,
            home,
            work,
        };
        let role = json!({ "op": "role.set", "member": "bee", "role": "lead" });
        let ev = json!({ "kind": "event", "body": "", "ev": role, "id": "the-role-of-the-lead" });
        w.over_relay(&w.owner, ev).await;
        let seat = w.daemon.shared.session("ch", "bee").unwrap();
        let store = &w.daemon.shared.store;
        store.cursor_write(w.home.path(), "ch", "bee", 1).unwrap();
        let view = seat.lock().await.state(store, 5_000).await.unwrap();
        assert_eq!(view.state.lead.as_deref(), Some("bee"));
        let row: crate::store::AgentRow = serde_json::from_value(json!({
            "channel": "ch", "agent": "bee", "dir": w.work.path(), "harness": harness,
            "relay": wire, "room": "ROOM", "at": 1
        }))
        .unwrap();
        let mut spec = crate::builtin::spec_of(&row);
        spec.bin = Some(match harness {
            "kimi" => fake_kimi(w.work.path()),
            _ => fake_claude(w.work.path()),
        });
        w.daemon.shared.host_spec(&row, spec);
        w
    }

    fn shared(&self) -> &Arc<Shared> {
        &self.daemon.shared
    }

    async fn over_relay(&self, from: &Identity, mut payload: Value) {
        payload["v"] = json!(1);
        payload["from"] = json!(from.name);
        payload["ts"] = json!(1);
        let s = kiwi_proto::crypto::seal(&self.key, "ROOM", &signed(from, payload), false).unwrap();
        let body = json!({ "iv": s.iv, "ct": s.ct, "e": 0 }).to_string();
        let host = self.url.strip_prefix("http://").unwrap();
        let mut s = tokio::net::TcpStream::connect(host).await.unwrap();
        let req = format!(
            "POST /v1/rooms/ROOM/messages HTTP/1.1\r\nhost: x\r\ncontent-length: {}\r\n\r\n{body}",
            body.len()
        );
        s.write_all(req.as_bytes()).await.unwrap();
        let mut answer = Vec::new();
        s.read_to_end(&mut answer).await.unwrap();
    }

    async fn log(&self) -> Vec<Message> {
        let all = self.all().await;
        all.into_iter().filter(|m| m.kind == "msg").collect()
    }

    async fn all(&self) -> Vec<Message> {
        let access = crate::session::history::Access {
            relay: self.url.clone(),
            room: "ROOM".into(),
            owner_pk: self.owner.pk.clone(),
            epoch: 0,
            keys: json!({ "0": self.key }).as_object().cloned().unwrap(),
            id: self.ann.clone(),
        };
        let store = crate::store::Store::memory().unwrap();
        let away = tempfile::tempdir().unwrap();
        let mut s = crate::session::state::Session::new("ch", away.path().into(), access);
        s.sync(&store, 5_000).await.unwrap()
    }

    fn message(&self, by: &Identity, id: &str, body: &str) -> Value {
        let now = crate::store::now_ms();
        signed(
            by,
            json!({ "v": 1, "id": id, "from": by.name, "to": ["bee"], "kind": "msg", "body": body, "ts": now }),
        )
    }

    fn proof(&self, by: &Identity, op: &str, app: Option<&Identity>, more: Value) -> Value {
        let mut p = json!({
            "t": proof::TURN, "op": op, "machine": self.machine, "room": "ROOM", "agent": "bee",
            "agentPk": self.lead.pk, "by": app.map(|a| &a.pk), "at": crate::store::now_ms(),
        });
        for (k, v) in obj(&more) {
            p[k] = v.clone();
        }
        signed(by, p)
    }

    fn vouch(&self, app: &Identity, proof: &Value) -> Value {
        signed(
            app,
            json!({ "t": proof::PERSON, "machine": self.machine, "proof": proof["sig"] }),
        )
    }

    fn asked(&self, by: &Identity, op: &str, app: Option<&Identity>, payload: &Value) -> Value {
        let more = json!({ "id": payload["id"], "digest": proof::digest(payload) });
        let proof = self.proof(by, op, app, more);
        let mut p = json!({ "room": "ROOM", "agent": "bee", "id": payload["id"], "payload": payload, "proof": proof });
        if let Some(app) = app {
            p["person"] = self.vouch(app, &p["proof"]);
        }
        p
    }

    async fn run(&self, name: &str, p: &Value) -> Result<Value, &'static str> {
        verb(self.shared(), name, p, None)
            .await
            .map_err(|no| no.code)
    }

    async fn submit(&self, payload: &Value) -> Result<Value, &'static str> {
        let p = self.asked(&self.owner, "submit", None, payload);
        self.run("turn-submit", &p).await
    }

    fn turn(&self, id: &str) -> Value {
        let store = &self.shared().store;
        let s = [&self.owner, &self.ann]
            .iter()
            .find_map(|by| store.said_find("ROOM", &by.pk, id).unwrap())
            .unwrap();
        store.said_shown(&s).unwrap()
    }

    async fn until(&self, id: &str, what: impl Fn(&Value) -> bool) -> Value {
        for _ in 0..600 {
            let t = self.turn(id);
            if what(&t) {
                return t;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("{id} stayed {}", self.turn(id));
    }

    fn told(&self) -> String {
        std::fs::read_to_string(self.work.path().join("asked")).unwrap_or_default()
    }

    fn times_told(&self, words: &str) -> usize {
        self.told().matches(words).count()
    }

    fn mark(&self, name: &str, on: bool) {
        let file = self.work.path().join(name);
        if on {
            std::fs::write(file, "").unwrap();
        } else {
            std::fs::remove_file(file).unwrap();
        }
    }

    fn line(&self, how: Line) {
        *self.line.lock().unwrap() = how;
    }

    fn pair(&self, links: &[Value], person: &Identity) {
        let named = json!({ "pk": person.pk, "xpk": person.xpk, "name": "Jo" });
        let params = json!({ "links": links, "person": named });
        pairing::adopt(self.home.path(), "", &params, &crate::store::now_ms).unwrap();
    }

    fn app_of(&self, person: &Identity, app: &Identity, at: i64) -> Value {
        signed(
            app,
            json!({ "t": "kiwi.app.v1", "machine": self.machine, "person": person.pk, "at": at }),
        )
    }
}

fn published(t: &Value) -> bool {
    t["reply"]["copy"]["state"] == "published" && t["copy"]["state"] == "published"
}

struct Devices {
    person: Identity,
    links: Vec<Value>,
}

impl Devices {
    fn link(&mut self, by: &Identity, body: Value) {
        let prev = self.links.last().map(|l| {
            use sha2::Digest;
            let text = kiwi_proto::json::canonical(l);
            kiwi_proto::b64url(&sha2::Sha256::digest(text.as_bytes()))
        });
        let mut v = json!({
            "kind": "kiwi-device-link", "v": 1, "person": self.person.pk,
            "seq": self.links.len() + 1, "prev": prev, "at": crate::store::now_ms(),
        });
        for (k, x) in obj(&body) {
            v[k] = x.clone();
        }
        self.links.push(signed(by, v));
    }

    fn add(&mut self, by: &Identity, device: (&str, &str), kind: &str) {
        let until = crate::store::now_ms() + 30 * MACHINE_DAY;
        self.link(
            by,
            json!({ "op": "add", "device": device.0, "dxpk": device.1, "label": "mac", "os": "darwin",
                    "as": kind, "approve": kind == "desktop", "until": until }),
        );
    }
}

#[tokio::test]
async fn the_owners_exact_words_and_images_reach_the_session_and_its_closing_text_answers() {
    let w = World::start().await;
    let raw = b"\x89PNG not really";
    let blob = kiwi_proto::crypto::seal_blob(raw);
    let mut m = json!({ "v": 1, "id": "aaaaaaaaaaaaaaaa", "from": "jo", "to": ["bee"], "kind": "msg",
                        "body": "  what's *left*?\n— jo", "ts": crate::store::now_ms() });
    m["imgs"] = json!([{ "name": "a.png", "mime": "image/png",
                         "ref": { "id": blob.id, "key": blob.key, "size": raw.len() } }]);
    let m = signed(&w.owner, m);
    let mut p = w.asked(&w.owner, "submit", None, &m);
    assert_eq!(w.run("turn-submit", &p).await, Err("bad_image"));
    let data = kiwi_proto::b64::to_base64(&blob.blob);
    p["blobs"] = json!([{ "id": blob.id, "data": data }, { "id": "extra", "data": data }]);
    assert_eq!(w.run("turn-submit", &p).await, Err("bad_image"));
    let other = kiwi_proto::crypto::seal_blob(b"another");
    p["blobs"] = json!([{ "id": blob.id, "data": kiwi_proto::b64::to_base64(&other.blob) }]);
    assert_eq!(w.run("turn-submit", &p).await, Err("bad_image"));
    p["blobs"] = json!([{ "id": blob.id, "data": data }]);
    let turn = w.run("turn-submit", &p).await.unwrap();
    assert_eq!(turn["turn"]["session"]["state"], "waiting");

    let t = w.until("aaaaaaaaaaaaaaaa", published).await;
    assert_eq!(t["session"]["state"], "answered");
    assert_eq!(t["reply"]["body"], "the closing text");
    assert_eq!(t["reply"]["answers"], json!(["aaaaaaaaaaaaaaaa"]));
    let asked: Vec<Value> = w
        .told()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    let mine = asked
        .iter()
        .map(|a| &a["message"]["content"])
        .find(|c| c.to_string().contains("what's *left*"))
        .unwrap();
    let blocks = mine.as_array().unwrap();
    assert!(
        blocks.iter().any(|b| {
            let text = b["text"].as_str().unwrap_or_default();
            text.starts_with(kiwi_core::brief::TALK) && text.ends_with("\n\n  what's *left*?\n— jo")
        }),
        "{mine}"
    );
    let image = blocks.iter().find(|b| b["type"] == "image").unwrap();
    assert_eq!(image["source"]["data"], kiwi_proto::b64::to_base64(raw));
    assert_eq!(w.times_told("kiwi listen --now`."), 0, "{}", w.told());

    let log = w.log().await;
    assert_eq!(log.len(), 2, "{log:#?}");
    let sent = serde_json::to_value(&log[0]).unwrap();
    for k in ["id", "from", "body", "ts", "pk", "sig", "imgs"] {
        assert_eq!(sent[k], m[k], "{k}");
    }
    assert!(log[0].sig_ok);
    assert_eq!(
        (log[1].from.as_str(), &log[1].re),
        ("bee", &Some(vec![log[0].seq]))
    );
    assert_eq!(log[1].body, "the closing text");
    assert!(!log.iter().any(|m| m.body.contains("let me look")));
}

#[tokio::test]
async fn a_retry_or_the_relays_echo_never_runs_a_message_twice() {
    let w = World::start().await;
    let m = w.message(&w.owner, "bbbbbbbbbbbbbbbb", "only once please");
    let first = w.submit(&m).await.unwrap();
    let again = w.submit(&m).await.unwrap();
    assert_eq!(first["turn"]["id"], again["turn"]["id"]);
    let other = w.message(&w.owner, "bbbbbbbbbbbbbbbb", "something else");
    assert_eq!(w.submit(&other).await, Err("id_reused"));
    w.until("bbbbbbbbbbbbbbbb", published).await;
    w.submit(&m).await.unwrap();
    w.shared().agent("ch", "bee").unwrap().older_ready();
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    assert_eq!(w.times_told("only once please"), 1);
    assert_eq!(w.times_told("waits for you"), 0, "{}", w.told());
    assert_eq!(w.log().await.len(), 2);
}

#[tokio::test]
async fn with_the_relay_down_the_talk_goes_on_and_the_copies_follow_in_order() {
    let w = World::start().await;
    w.line(Line::Cut);
    let ids = ["cccccccccccccccc", "dddddddddddddddd"];
    for id in ids {
        let reach = json!({ "room": "ROOM", "agent": "bee" });
        let reach = w.run("turn-reach", &reach).await.unwrap();
        assert_eq!(
            (&reach["takes"], &reach["midTurn"]),
            (&json!(true), &json!("joins"))
        );
        w.submit(&w.message(&w.owner, id, id)).await.unwrap();
        let t = w.until(id, |t| t["session"]["state"] == "answered").await;
        assert_eq!(t["copy"]["state"], "waiting");
        assert_eq!(t["reply"]["body"], "the closing text");
    }
    w.line(Line::NoAnswers);
    tokio::time::sleep(Duration::from_secs(3)).await;
    w.line(Line::Open);
    for id in ids {
        w.until(id, published).await;
    }
    let log: Vec<(String, String)> = w
        .log()
        .await
        .into_iter()
        .map(|m| (m.from, m.body))
        .collect();
    let want = [
        ("jo", ids[0]),
        ("bee", "the closing text"),
        ("jo", ids[1]),
        ("bee", "the closing text"),
    ];
    let want: Vec<(String, String)> = want
        .iter()
        .map(|(a, b)| (a.to_string(), b.to_string()))
        .collect();
    assert_eq!(log, want);
}

#[tokio::test]
async fn a_message_sent_from_another_device_comes_with_its_author_and_gets_an_answer() {
    let w = World::start().await;
    w.over_relay(
        &w.ann,
        json!({ "id": "eeeeeeeeeeeeeeee", "kind": "msg", "body": "hello from my phone",
            "block": { "th": "AAAAAAAAAAAAAAAAAAAAAA", "id": "BBBBBBBBBBBBBBBBBBBBBB" } }),
    )
    .await;
    w.over_relay(
        &w.lead,
        json!({ "id": "not-a-persons-message", "kind": "msg", "body": "mine" }),
    )
    .await;
    w.shared().agent("ch", "bee").unwrap().older_ready();
    for _ in 0..200 {
        if w.times_told("hello from my phone") > 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(
        w.times_told("ann (#2): hello from my phone"),
        1,
        "{}",
        w.told()
    );
    let t = w.until("eeeeeeeeeeeeeeee", published).await;
    assert_eq!(t["reply"]["body"], "the closing text");
    let reply = w.log().await.pop().unwrap();
    assert_eq!(
        (reply.re, reply.to),
        (Some(vec![2]), Some(vec!["ann".into()]))
    );
}

#[tokio::test]
async fn a_post_in_the_main_chat_is_the_answer_and_the_closing_text_stays_home() {
    let w = World::start().await;
    let before = "f0f0f0f0f0f0f0f0";
    w.submit(&w.message(&w.owner, before, "are you there"))
        .await
        .unwrap();
    w.until(before, published).await;
    w.mark("slow", true);
    let id = "ffffffffffffffff";
    w.submit(&w.message(&w.owner, id, "tell everyone"))
        .await
        .unwrap();
    w.until(id, |t| t["session"]["state"] == "given").await;
    let store = &w.shared().store;
    store
        .said_posted("ch", "bee", 77, "its-own-post", "done, all")
        .unwrap();
    for _ in 0..400 {
        if w.times_told("tell everyone") > 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(w.times_told("tell everyone"), 1);
    w.mark("slow", false);
    let t = w.until(id, published).await;
    assert_eq!(t["reply"]["id"], "its-own-post");
    assert_eq!(t["reply"]["copy"]["seq"], 77);
    assert_eq!(w.log().await.len(), 3);
    store
        .said_posted("ch", "bee", 78, "unasked", "later")
        .unwrap();
    w.submit(&w.message(&w.owner, "ffffffffffffffg2", "and now"))
        .await
        .unwrap();
    let t = w.until("ffffffffffffffg2", published).await;
    assert_eq!(t["reply"]["body"], "the closing text");
}

#[tokio::test]
async fn a_message_sent_mid_turn_goes_in_and_a_failed_turn_goes_on() {
    let w = World::start().await;
    w.mark("slow", true);
    w.submit(&w.message(&w.owner, "gggggggggggggggg", "first of two"))
        .await
        .unwrap();
    w.until("gggggggggggggggg", |t| t["session"]["state"] == "given")
        .await;
    w.submit(&w.message(&w.owner, "hhhhhhhhhhhhhhhh", "second of two"))
        .await
        .unwrap();
    w.until("hhhhhhhhhhhhhhhh", |t| t["session"]["state"] == "given")
        .await;
    w.mark("bad", true);
    w.mark("slow", false);
    for id in ["gggggggggggggggg", "hhhhhhhhhhhhhhhh"] {
        w.until(id, published).await;
    }
    assert_eq!(w.times_told("second of two"), 1, "{}", w.told());
}

#[tokio::test]
async fn what_kimi_says_on_a_turn_of_its_own_never_answers_a_waiting_message() {
    only_its_answer_counts(false).await;
}

#[tokio::test]
async fn what_kimi_did_on_its_own_before_it_exited_never_answers_a_waiting_message() {
    only_its_answer_counts(true).await;
}

async fn only_its_answer_counts(dies: bool) {
    let w = World::start_with("kimi").await;
    if dies {
        w.mark("dies", true);
    }
    w.mark("refuses", true);
    w.mark("limit", true);
    w.submit(&w.message(&w.owner, "gggggggggggggggg", "what's left?"))
        .await
        .unwrap();
    let t = w.until("gggggggggggggggg", published).await;
    assert_eq!(t["reply"]["body"], "the closing text");
    assert_eq!(w.times_told("what's left?"), 3, "{}", w.told());
    let log = w.log().await;
    let stray = |m: &Message| m.body.contains("build is stopped") || m.body.contains("limit");
    let by_bee = |m: &&Message| m.from == "bee" && m.kind == "msg" && stray(m);
    let wrong: Vec<_> = log
        .iter()
        .filter(by_bee)
        .filter(|m| m.re.is_some())
        .collect();
    assert!(wrong.is_empty(), "{wrong:#?}");
}

#[tokio::test]
async fn a_withdrawn_message_is_never_given_and_a_given_one_cant_be_withdrawn() {
    let w = World::start_with("none").await;
    let store = &w.shared().store;
    let keep = |id: &str| {
        let payload = w.message(&w.owner, id, "never mind");
        let new = New {
            room: "ROOM",
            by: &w.owner.pk,
            channel: "ch",
            agent: "bee",
            payload: &payload,
        };
        (store.said_keep(&new, &[]).unwrap(), payload.clone())
    };
    let (s, m) = keep("iiiiiiiiiiiiiiii");
    let mut p = w.asked(&w.owner, "withdraw", None, &m);
    let as_submit = w.asked(&w.owner, "submit", None, &m);
    assert_eq!(w.run("turn-withdraw", &as_submit).await, Err("not_proved"));
    let t = w.run("turn-withdraw", &p).await.unwrap();
    assert_eq!(t["turn"]["session"]["state"], "withdrawn");
    assert!(!store.said_take(s.n).unwrap());
    assert!(w.run("turn-withdraw", &p).await.is_ok());

    let (s, m) = keep("jjjjjjjjjjjjjjjj");
    assert!(store.said_take(s.n).unwrap());
    p = w.asked(&w.owner, "withdraw", None, &m);
    assert_eq!(w.run("turn-withdraw", &p).await, Err("too_late"));

    let reach = json!({ "room": "ROOM", "agent": "bee" });
    let reach = w.run("turn-reach", &reach).await.unwrap();
    assert_eq!(
        (&reach["takes"], &reach["code"]),
        (&json!(false), &json!("harness_cant"))
    );
}

#[tokio::test]
async fn only_a_person_with_their_own_proof_for_this_message_speaks() {
    let w = World::start().await;
    let m = w.message(&w.owner, "kkkkkkkkkkkkkkkk", "hi");
    let good = w.asked(&w.owner, "submit", None, &m);
    let run = &w;
    let code = |p: Value| async move { run.run("turn-submit", &p).await.unwrap_err() };

    let mut copied = good.clone();
    copied.as_object_mut().unwrap().remove("proof");
    assert_eq!(code(copied).await, "not_proved");
    let changed = |k: &str, v: Value| {
        let mut p = good.clone();
        let mut proof = p["proof"].clone();
        proof[k] = v;
        p["proof"] = signed(&w.owner, proof);
        p
    };
    for (k, v) in [
        ("machine", json!("other")),
        ("room", json!("OTHER")),
        ("digest", json!("0")),
        ("op", json!("read")),
        ("at", json!(1)),
        ("by", json!(w.owner.pk)),
    ] {
        assert_eq!(code(changed(k, v)).await, "not_proved", "{k}");
    }
    assert_eq!(code(changed("agentPk", json!("other"))).await, "not_lead");
    let anns = w.message(&w.ann, "llllllllllllllll", "hi");
    assert_eq!(
        code(w.asked(&w.ann, "submit", None, &anns)).await,
        "not_here"
    );
    let mut swapped = good.clone();
    swapped["payload"] = w.message(&w.owner, "kkkkkkkkkkkkkkkk", "rm -rf");
    assert_eq!(code(swapped).await, "not_proved");
    for (k, v) in [
        ("task", json!(2)),
        ("room", json!("r1")),
        ("dm", json!(true)),
        ("to", json!(["ann"])),
        ("kind", json!("ask")),
    ] {
        let mut m = m.clone();
        m[k] = v;
        let m = signed(&w.owner, m);
        assert_eq!(
            code(w.asked(&w.owner, "submit", None, &m)).await,
            "not_local",
            "{k}"
        );
    }
    assert_eq!(w.told(), "");
}

#[tokio::test]
async fn turns_are_read_with_a_fresh_signed_proof_used_once_and_only_ones_own() {
    let w = World::start().await;
    w.submit(&w.message(&w.owner, "mmmmmmmmmmmmmmmm", "hi"))
        .await
        .unwrap();
    w.until("mmmmmmmmmmmmmmmm", published).await;
    let ask = |nonce: &str| {
        let proof = w.proof(&w.owner, "read", None, json!({ "nonce": nonce }));
        json!({ "room": "ROOM", "agent": "bee", "proof": proof })
    };
    let bare = json!({ "room": "ROOM", "agent": "bee" });
    assert_eq!(w.run("turns", &bare).await, Err("not_proved"));
    let mut first = ask("nonce-nonce-nonce-1");
    let got = w.run("turns", &first).await.unwrap();
    assert_eq!(got["turns"][0]["id"], "mmmmmmmmmmmmmmmm");
    assert_eq!(w.run("turns", &first).await, Err("not_proved"));
    first = ask("nonce-nonce-nonce-2");
    first["seen"] = got["seen"].clone();
    let same = w.run("turns", &first).await.unwrap();
    assert_eq!(same, json!({ "same": true, "seen": got["seen"] }));
    assert!(
        w.shared()
            .store
            .said_read("ROOM", &w.ann.pk)
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn on_a_paired_computer_only_the_app_signed_in_here_vouches() {
    let w = World::start().await;
    let [person, first_mac, this_mac, phone] = ["p", "one", "two", "phone"].map(Identity::generate);
    let me = pairing::read_only(w.home.path()).unwrap().unwrap()["identity"].clone();
    let mut d = Devices {
        person: person.clone(),
        links: vec![],
    };
    d.add(
        &person,
        (&first_mac.pk, first_mac.xpk.as_deref().unwrap()),
        "desktop",
    );
    d.add(
        &first_mac,
        (&this_mac.pk, this_mac.xpk.as_deref().unwrap()),
        "desktop",
    );
    d.add(
        &first_mac,
        (&phone.pk, phone.xpk.as_deref().unwrap()),
        "phone",
    );
    let mine = (me["pk"].as_str().unwrap(), me["xpk"].as_str().unwrap());
    d.add(&first_mac, mine, "computer");

    let unpaired = w.message(&w.owner, "nnnnnnnnnnnnnnn0", "hi");
    let before = w.asked(&w.owner, "submit", None, &unpaired);
    w.pair(&d.links, &person);
    let reach = json!({ "room": "ROOM", "agent": "bee" });
    let r = w.run("turn-reach", &reach).await.unwrap();
    assert_eq!((&r["code"], &r["app"]), (&json!("not_here"), &Value::Null));
    assert_eq!(w.run("turn-submit", &before).await, Err("not_here"));

    let now = crate::store::now_ms();
    let old = w.app_of(&person, &this_mac, now - 2_000);
    let set = |app: Value| json!({ "app": app });
    assert_eq!(
        w.run("turn-app", &set(w.app_of(&person, &phone, now)))
            .await,
        Err("not_here")
    );
    let stranger = Identity::generate("x");
    assert_eq!(
        w.run("turn-app", &set(w.app_of(&person, &stranger, now)))
            .await,
        Err("not_here")
    );
    let held = w.run("turn-app", &set(old.clone())).await.unwrap();
    assert_eq!(held["app"], json!(this_mac.pk));
    assert_eq!(
        w.run("turn-reach", &reach).await.unwrap()["app"],
        json!(this_mac.pk)
    );

    let m = w.message(&w.ann, "nnnnnnnnnnnnnnnn", "hi from ann");
    for sibling in [&first_mac, &phone, &person] {
        let p = w.asked(&w.ann, "submit", Some(sibling), &m);
        assert_eq!(w.run("turn-submit", &p).await, Err("not_proved"));
    }
    let good = w.asked(&w.ann, "submit", Some(&this_mac), &m);
    let mut bare = good.clone();
    bare["person"] = Value::Null;
    assert_eq!(w.run("turn-submit", &bare).await, Err("not_proved"));
    w.run("turn-submit", &good).await.unwrap();
    w.until("nnnnnnnnnnnnnnnn", published).await;

    let late = w.message(&w.owner, "ooooooooooooooop", "too late");
    let signed_in = w.asked(&w.owner, "submit", Some(&this_mac), &late);
    w.run("turn-app", &set(Value::Null)).await.unwrap();
    assert_eq!(w.run("turn-submit", &signed_in).await, Err("not_here"));
    assert!(
        w.run("turn-app", &set(old.clone())).await.is_err(),
        "an old statement came back"
    );
    pairing::unpair(w.home.path()).unwrap();
    assert_eq!(w.run("turn-submit", &signed_in).await, Err("not_proved"));
    w.pair(&d.links, &person);
    assert!(
        w.run("turn-app", &set(old)).await.is_err(),
        "an old statement came back"
    );
    let anew = w.app_of(&person, &this_mac, crate::store::now_ms() + 1);
    w.run("turn-app", &set(anew)).await.unwrap();
    assert_eq!(w.run("turn-submit", &signed_in).await, Err("not_proved"));

    d.link(&first_mac, json!({ "op": "revoke", "device": this_mac.pk }));
    pairing::take_device_list(w.home.path(), &d.links, crate::store::now_ms()).unwrap();
    let p = w.asked(&w.owner, "submit", Some(&this_mac), &late);
    assert_eq!(w.run("turn-submit", &p).await, Err("not_here"));
}

#[tokio::test]
async fn a_copy_the_relay_never_confirmed_is_posted_again_only_when_that_is_safe() {
    let w = World::start_with("none").await;
    let store = &w.shared().store;
    let head = w
        .shared()
        .session("ch", "bee")
        .unwrap()
        .lock()
        .await
        .head()
        .await
        .unwrap();
    let hour = 3_600_000;
    for (id, from, arrived, want) in [
        ("pppppppppppppppp", head, true, "published"),
        ("qqqqqqqqqqqqqqqq", head, false, "published"),
        ("rrrrrrrrrrrrrrrr", -5, false, "unknown"),
    ] {
        let payload = w.message(&w.owner, id, id);
        let new = New {
            room: "ROOM",
            by: &w.owner.pk,
            channel: "ch",
            agent: "bee",
            payload: &payload,
        };
        let s = store.said_keep(&new, &[]).unwrap();
        store.said_take(s.n).unwrap();
        if arrived {
            w.over_relay(&w.owner, payload.clone()).await;
        }
        let mut s = store.said_find("ROOM", &w.owner.pk, id).unwrap().unwrap();
        s.copy.tried_head = Some(from);
        s.copy.tried_at = Some(crate::store::now_ms() - 2 * hour);
        let went = publish::put(w.shared(), "ch", "bee", &Out::Said(s))
            .await
            .unwrap();
        let got = match went {
            publish::Went::Published(_) => "published",
            publish::Went::Refused(_) => "refused",
            publish::Went::Unknown => "unknown",
        };
        assert_eq!(got, want, "{id}");
        let times = w.log().await.iter().filter(|m| m.id == id).count();
        assert_eq!(times, usize::from(want == "published"), "{id}");
    }
}

#[tokio::test]
async fn someone_removed_meanwhile_is_neither_given_nor_published() {
    let w = World::start_with("none").await;
    let store = &w.shared().store;
    let payload = w.message(&w.ann, "ssssssssssssssss", "hi");
    let new = New {
        room: "ROOM",
        by: &w.ann.pk,
        channel: "ch",
        agent: "bee",
        payload: &payload,
    };
    let s = store.said_keep(&new, &[]).unwrap();
    assert_eq!(rights(w.shared(), "ch", "bee").await.allow(&s), Ok(()));
    let mut roster = store.roster_kept("ROOM").unwrap().unwrap();
    roster.iter_mut().find(|m| m.name == "ann").unwrap().active = false;
    store.roster_keep("ROOM", &roster).unwrap();
    assert!(rights(w.shared(), "ch", "bee").await.allow(&s).is_err());
    let went = publish::put(w.shared(), "ch", "bee", &Out::Said(s))
        .await
        .unwrap();
    assert!(matches!(went, publish::Went::Refused(_)));
    assert!(w.log().await.is_empty());
}

#[test]
fn a_session_row_names_the_message_it_is() {
    let home = tempfile::tempdir().unwrap();
    let env = crate::joined_activity::Env::new();
    let seat = crate::agent_session::Seat {
        id: "ch/bee".into(),
        harness: "pi".into(),
        session: None,
        dir: "/w".into(),
    };
    let at = crate::store::now_ms();
    let told = |words: &str| crate::agent_session::was_told(home.path(), &env, &seat, words, at);
    assert!(!told("hello"));
    crate::agent_session::tape_prompt(home.path(), "ch/bee", "pi", "hello");
    assert!(told("hello"));
    assert!(!told("hell"));
    let kept = crate::agent_session::program_kept;
    assert!(!kept(home.path(), &env, &seat, "hello", at));
    let mut tapes = crate::agent_session::Tapes::new(home.path());
    let text = kiwi_harness::AgentEvent::Text {
        text: "hi jo".into(),
    };
    tapes.event("ch/bee", "pi", &text);
    let mark = |id: &str, text: &str, prompt| book::Mark {
        id: id.into(),
        at: if prompt { at } else { crate::store::now_ms() },
        text: text.into(),
        prompt,
    };
    let marks = [mark("m2", "hi jo", false), mark("m1", "hello", true)];
    let read = crate::agent_session::read(home.path(), &env, &seat, 9, None, &marks);
    let ids: Vec<&Value> = read["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| &r["message"])
        .collect();
    assert_eq!(ids, ["m1", "m2"]);
}

#[tokio::test]
async fn a_post_to_agents_is_no_answer_to_a_person() {
    let w = World::start().await;
    let known = super::known(w.shared(), "ch", "bee").await.unwrap();
    let to = |names: &[&str], body: &str| {
        let names: Vec<String> = names.iter().map(|n| (*n).to_owned()).collect();
        for_people(&known.state, Some(&names), body)
    };
    assert!(!to(&["bee"], "please review this"));
    assert!(!to(&["@bee"], "please review this"));
    assert!(!to(&[], "@bee please review this"));
    assert!(to(&["jo"], "done"));
    assert!(to(&["bee", "ann"], "done"));
    assert!(to(&["all"], "done"));
    assert!(to(&[], "done, @bee built it"));
    assert!(to(&[], "@ann done"));
}

#[tokio::test]
async fn an_app_removed_on_another_branch_of_the_list_speaks_no_more() {
    let w = World::start().await;
    let [person, first_mac, this_mac, phone] = ["p", "one", "two", "phone"].map(Identity::generate);
    let me = pairing::read_only(w.home.path()).unwrap().unwrap()["identity"].clone();
    let mut kept = Devices {
        person: person.clone(),
        links: vec![],
    };
    for mac in [&first_mac, &this_mac] {
        kept.add(&person, (&mac.pk, mac.xpk.as_deref().unwrap()), "desktop");
    }
    let mine = (me["pk"].as_str().unwrap(), me["xpk"].as_str().unwrap());
    kept.add(&person, mine, "computer");
    w.pair(&kept.links, &person);
    let app = w.app_of(&person, &this_mac, crate::store::now_ms());
    w.run("turn-app", &json!({ "app": app })).await.unwrap();

    let mut branch = Devices {
        person: person.clone(),
        links: kept.links.clone(),
    };
    branch.link(&person, json!({ "op": "revoke", "device": this_mac.pk }));
    kept.add(
        &first_mac,
        (&phone.pk, phone.xpk.as_deref().unwrap()),
        "phone",
    );
    let take = |d: &Devices| {
        pairing::take_device_list(w.home.path(), &d.links, crate::store::now_ms()).unwrap()
    };
    assert_eq!(take(&kept), pairing::Taken::Longer);
    assert_eq!(take(&branch), pairing::Taken::Split);
    let other = Identity::generate("other");
    kept.add(
        &first_mac,
        (&other.pk, other.xpk.as_deref().unwrap()),
        "phone",
    );
    assert_eq!(take(&kept), pairing::Taken::Longer);
    assert!(!pairing::list_split(w.home.path()));

    let m = w.message(&w.owner, "qqqqqqqqqqqqqqqq", "still me?");
    let p = w.asked(&w.owner, "submit", Some(&this_mac), &m);
    assert_eq!(w.run("turn-submit", &p).await, Err("not_here"));
}

const HOUR: i64 = 3_600_000;

fn due(name: &str) -> String {
    format!("Scheduled task \\\"{name}\\\"")
}

fn daily_in(hours: i64) -> (String, String) {
    let at = jiff::Timestamp::from_millisecond(crate::store::now_ms() + hours * HOUR).unwrap();
    let at = at.to_zoned(jiff::tz::TimeZone::UTC);
    let run = at.strftime("%Y-%m-%dT%H:%M").to_string();
    (at.strftime("daily %H:%M tz=UTC").to_string(), run)
}

impl World {
    async fn second(&self) -> World {
        let who = [&self.owner, &self.ann, &self.lead, &self.ant].map(Clone::clone);
        World::on(who, self.key.clone(), self.url.clone(), "claude").await
    }

    async fn sets(&self, by: &Identity, n: i64, key: &str, value: Option<&str>) {
        let ev = match value {
            Some(value) => json!({ "op": "fact.set", "key": key, "value": value }),
            None => json!({ "op": "fact.del", "key": key }),
        };
        let id = format!("a-change-of-facts-{n}");
        self.over_relay(
            by,
            json!({ "kind": "event", "body": "", "ev": ev, "id": id }),
        )
        .await;
    }

    async fn ann_leaves(&self) {
        let gone = json!({ "op": "member.gone", "member": "ann", "pk": self.ann.pk });
        let ev = json!({ "kind": "event", "body": "", "ev": gone, "id": "ann-is-gone-now" });
        self.over_relay(&self.owner, ev).await;
    }

    fn plans(&self, name: &str, run: &str, claim: &str, words: &str) -> Said {
        let new = book::Scheduled {
            room: "ROOM",
            by: &self.owner.pk,
            channel: "ch",
            agent: "bee",
            id: &format!("schedule:{name}@{run}"),
            claim,
            words,
            due: crate::store::now_ms(),
        };
        self.shared().store.scheduled_keep(&new).unwrap()
    }

    async fn runs_noted(&self) -> Vec<(String, String)> {
        let all = self.all().await;
        let sets = all.iter().filter_map(|m| {
            let ev = serde_json::to_value(m.ev.as_ref()?).ok()?;
            let ran = ev["key"].as_str()?.starts_with("schedule-ran.");
            ran.then(|| {
                (
                    m.from.clone(),
                    ev["value"].as_str().unwrap_or("").to_owned(),
                )
            })
        });
        sets.collect()
    }

    fn times_due(&self, name: &str) -> usize {
        self.times_told(&due(name))
    }

    fn planned(&self) -> usize {
        self.shared().store.scheduled("ch", "bee").unwrap().len()
    }

    async fn looks(&self) {
        let shared = self.shared();
        scheduled::run_due(shared, shared.wall_ms()).await;
    }

    async fn until_told(&self, words: &str) {
        for _ in 0..600 {
            if self.times_told(words) > 0 {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("never told {words}: {}", self.told());
    }

    async fn until_answered(&self) {
        for _ in 0..600 {
            let log = self.log().await;
            if log
                .iter()
                .any(|m| m.from == "bee" && m.body == "the closing text")
            {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("no answer in the channel");
    }
}

#[tokio::test]
async fn words_planned_for_an_orchestrator_dont_go_to_it_once_another_one_plans_them() {
    let w = World::start().await;
    let store = &w.shared().store;
    let plan = |agent| {
        let new = book::Scheduled {
            room: "room",
            by: &w.owner.pk,
            channel: "ch",
            agent,
            id: "schedule:hens@1",
            claim: agent,
            words: "feed them",
            due: crate::store::now_ms(),
        };
        store.scheduled_keep(&new).unwrap()
    };
    let first = plan("bee");
    assert_eq!(plan("bee").n, first.n);
    assert_eq!(plan("ant").agent, "ant");
    assert!(store.scheduled("ch", "bee").unwrap().is_empty());
    assert_eq!(store.scheduled("ch", "ant").unwrap().len(), 1);
}

#[tokio::test]
async fn a_scheduled_task_runs_once_when_its_time_comes() {
    let w = World::start().await;
    let (when, run) = daily_in(2);
    let value = format!("{when} | count the sheep");
    w.sets(&w.ann, 1, "schedule.sheep", Some(&value)).await;
    w.shared().move_clock(0);
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!((w.times_due("sheep"), w.runs_noted().await.len()), (0, 0));

    w.shared().move_clock(2 * HOUR);
    w.until_told(&due("sheep")).await;
    w.until_answered().await;
    for _ in 0..3 {
        w.shared().move_clock(60_000);
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
    assert_eq!(w.times_due("sheep"), 1);
    assert_eq!(w.runs_noted().await, [("bee".to_owned(), run)]);
    let log = w.log().await;
    assert!(log.iter().all(|m| m.from == "bee"), "{log:#?}");
    assert_eq!(log.len(), 1);
    let store = &w.shared().store;
    assert!(store.said_read("ROOM", &w.ann.pk).unwrap().is_empty());
}

#[tokio::test]
async fn a_task_the_orchestrator_set_itself_runs_too() {
    let w = World::start().await;
    let (when, run) = daily_in(1);
    let value = format!("{when} | count the bees");
    w.sets(&w.lead, 1, "schedule.bees", Some(&value)).await;
    w.shared().move_clock(HOUR);
    w.until_told(&due("bees")).await;
    w.until_answered().await;
    assert_eq!(w.times_due("bees"), 1);
    assert_eq!(w.runs_noted().await, [("bee".to_owned(), run)]);
}

#[tokio::test]
async fn an_idle_channel_is_not_looked_at_until_the_next_time_comes() {
    let w = World::start().await;
    let (when, _) = daily_in(2);
    let value = format!("{when} | count the cows");
    w.sets(&w.owner, 1, "schedule.cows", Some(&value)).await;
    let shared = w.shared();
    let now = crate::store::now_ms();
    scheduled::run_due(shared, now).await;
    let seat = shared.session("ch", "bee").unwrap();
    let busy = seat.lock().await;
    let idle = scheduled::run_due(shared, now + HOUR);
    tokio::time::timeout(Duration::from_secs(5), idle)
        .await
        .expect("an idle channel took the session");
    let looked = scheduled::run_due(shared, now + 2 * HOUR);
    let waits = tokio::time::timeout(Duration::from_millis(500), looked).await;
    assert!(waits.is_err(), "it looks when the time comes");
    drop(busy);
    scheduled::run_due(shared, now + 2 * HOUR).await;
    w.until_told(&due("cows")).await;
}

#[tokio::test]
async fn two_computers_with_the_orchestrators_seat_run_a_task_once_between_them() {
    let w = World::start().await;
    let other = w.second().await;
    let (when, run) = daily_in(1);
    for n in 0..3 {
        let value = format!("{when} | count herd {n}");
        w.sets(&w.owner, n, &format!("schedule.herd-{n}"), Some(&value))
            .await;
    }
    w.shared().move_clock(HOUR);
    other.shared().move_clock(HOUR);
    for n in 0..3 {
        let words = due(&format!("herd-{n}"));
        for _ in 0..600 {
            if w.times_told(&words) + other.times_told(&words) > 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }
    tokio::join!(w.looks(), other.looks());
    tokio::time::sleep(Duration::from_secs(1)).await;
    for n in 0..3 {
        let words = due(&format!("herd-{n}"));
        assert_eq!(w.times_told(&words) + other.times_told(&words), 1, "{n}");
    }
    assert_eq!(w.runs_noted().await, vec![("bee".to_owned(), run); 3]);
    assert_eq!((w.planned(), other.planned()), (0, 0));
}

#[tokio::test]
async fn a_daemon_that_stopped_before_or_after_the_claim_goes_on_from_there() {
    for claimed in [false, true] {
        let w = World::start().await;
        let (when, run) = daily_in(1);
        let value = format!("{when} | count the goats");
        w.sets(&w.owner, 1, "schedule.goats", Some(&value)).await;
        let store = &w.shared().store;
        let id = format!("schedule:goats@{run}");
        let claim = "the-claim-of-this-run";
        store
            .scheduled_keep(&book::Scheduled {
                room: "ROOM",
                by: &w.owner.pk,
                channel: "ch",
                agent: "bee",
                id: &id,
                claim,
                words: "these were kept",
                due: crate::store::now_ms(),
            })
            .unwrap();
        w.shared().said.ring();
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert_eq!((w.times_told("these were kept"), w.planned()), (0, 1));
        if claimed {
            let ev = json!({ "op": "fact.set", "key": "schedule-ran.goats", "value": run });
            let sent = json!({ "kind": "event", "body": "", "ev": ev, "id": claim });
            w.over_relay(&w.lead, sent).await;
        }
        w.shared().move_clock(HOUR);
        w.until_told("these were kept").await;
        w.until_answered().await;
        w.looks().await;
        let told = (w.times_told("these were kept"), w.times_due("goats"));
        assert_eq!((told, w.planned()), ((1, 0), 0), "{claimed}");
        assert_eq!(w.runs_noted().await.len(), 1, "{claimed}");
    }
}

#[tokio::test]
async fn words_whose_claim_is_no_longer_held_here_stay_until_the_relay_says_whose_it_is() {
    for ours in [true, false] {
        let w = World::start().await;
        let (when, run) = daily_in(1);
        let value = format!("{when} | count the goats");
        w.sets(&w.owner, 1, "schedule.goats", Some(&value)).await;
        let claim = "the-claim-of-this-run";
        let id = match ours {
            true => claim,
            false => "the-claim-of-another-computer",
        };
        let ev = json!({ "op": "fact.set", "key": "schedule-ran.goats", "value": run });
        let sent = json!({ "kind": "event", "body": "", "ev": ev, "id": id });
        w.over_relay(&w.lead, sent).await;
        for n in 0..850 {
            let id = format!("one-more-message-{n}");
            let said = json!({ "kind": "msg", "body": "hello", "id": id });
            w.over_relay(&w.ant, said).await;
        }
        let shared = w.shared();
        let read = shared.store.cursor_write(&shared.home, "ch", "bee", 850);
        read.unwrap();
        let seat = shared.session("ch", "bee").unwrap();
        for _ in 0..3 {
            let mut s = seat.lock().await;
            s.look_again();
            s.state(&w.shared().store, 5_000).await.unwrap();
        }
        let view = seat.lock().await.state(&w.shared().store, 5_000).await;
        let view = view.unwrap();
        assert!(view.messages.iter().all(|m| m.id != id), "still held");
        assert_eq!(view.state.facts.0["schedule-ran.goats"].value, run);

        w.line(Line::NoSingleReads);
        w.plans("goats", &run, claim, "these were kept");
        w.shared().move_clock(HOUR);
        w.looks().await;
        assert_eq!((w.times_told("these were kept"), w.planned()), (0, 1));
        w.line(Line::Open);
        w.looks().await;
        if ours {
            w.until_told("these were kept").await;
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
        let told = w.times_told("these were kept") + w.times_due("goats");
        assert_eq!((told, w.planned()), (usize::from(ours), 0), "{ours}");
        assert_eq!(w.runs_noted().await.len(), 1, "{ours}");
    }
}

#[tokio::test]
async fn a_task_that_fails_or_was_given_before_doesnt_hold_up_the_next_one() {
    for fails in [true, false] {
        let w = World::start().await;
        let (when, run) = daily_in(1);
        let first = format!("{when} | count the first");
        w.sets(&w.owner, 1, "schedule.first", Some(&first)).await;
        let second = format!("{} | count the second", daily_in(2).0);
        w.sets(&w.owner, 2, "schedule.second", Some(&second)).await;
        let kept = w.plans("first", &run, REFUSED_CLAIM, "the first was kept");
        match fails {
            true => w.line(Line::RefusesAClaim),
            false => {
                let store = &w.shared().store;
                store.said_set(kept.n, "planned", "answered", None).unwrap();
            }
        }
        w.shared().move_clock(2 * HOUR);
        w.until_told(&due("second")).await;
        w.looks().await;
        let told = (w.times_told("the first was kept"), w.times_due("second"));
        assert_eq!(told, (0, 1));
        let looks = w.shared().schedule_looks.lock().unwrap().clone();
        let why = looks.values().find_map(|l| l.failed.clone());
        assert_eq!(why.is_some(), fails, "{why:?}");
        if fails {
            let why = why.unwrap();
            assert!(
                why.contains("first waits") && why.contains("clock"),
                "{why}"
            );
            w.line(Line::Open);
            w.looks().await;
            w.until_told("the first was kept").await;
        }
        assert_eq!(w.times_due("second"), 1);
    }
}

#[tokio::test]
async fn a_task_isnt_given_when_who_set_it_leaves_before_its_turn() {
    let w = World::start().await;
    w.submit(&w.message(&w.owner, "aaaaaaaaaaaaaaaa", "are you there"))
        .await
        .unwrap();
    w.until("aaaaaaaaaaaaaaaa", published).await;
    w.mark("slow", true);
    w.submit(&w.message(&w.owner, "bbbbbbbbbbbbbbbb", "look at this"))
        .await
        .unwrap();
    w.until_told("look at this").await;
    let (when, run) = daily_in(1);
    let value = format!("{when} | count the hens");
    w.sets(&w.ann, 1, "schedule.hens", Some(&value)).await;
    w.shared().move_clock(HOUR);
    let id = format!("schedule:hens@{run}");
    let state = || {
        let found = w.shared().store.said_find("ROOM", &w.ann.pk, &id).unwrap();
        found.map(|s| s.state).unwrap_or_default()
    };
    for _ in 0..400 {
        if state() == "waiting" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(state(), "waiting");
    w.ann_leaves().await;
    w.mark("slow", false);
    for _ in 0..400 {
        if state() != "waiting" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!((state().as_str(), w.times_due("hens")), ("failed", 0));
}

#[tokio::test]
async fn words_kept_for_a_run_that_another_computer_claimed_are_dropped() {
    let w = World::start().await;
    let (when, run) = daily_in(1);
    let value = format!("{when} | count the geese");
    w.sets(&w.owner, 1, "schedule.geese", Some(&value)).await;
    let store = &w.shared().store;
    store
        .scheduled_keep(&book::Scheduled {
            room: "ROOM",
            by: &w.owner.pk,
            channel: "ch",
            agent: "bee",
            id: &format!("schedule:geese@{run}"),
            claim: "never-sent-from-here",
            words: "these were kept",
            due: crate::store::now_ms(),
        })
        .unwrap();
    w.sets(&w.lead, 2, "schedule-ran.geese", Some(&run)).await;
    w.shared().move_clock(HOUR);
    for _ in 0..200 {
        if w.planned() == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    let told = w.times_told("these were kept") + w.times_due("geese");
    assert_eq!((told, w.planned()), (0, 0));
    assert_eq!(w.runs_noted().await.len(), 1);
}

#[tokio::test]
async fn a_task_that_is_paused_deleted_too_late_or_set_by_an_agent_does_not_run() {
    for case in [
        "paused",
        "deleted",
        "too late",
        "set by an agent",
        "set by someone who left",
        "other lead",
        "planned before another lead",
    ] {
        let w = World::start().await;
        let (when, run) = daily_in(1);
        let value = format!("{when} | count the ducks");
        let by = match case {
            "set by an agent" => &w.ant,
            "set by someone who left" => &w.ann,
            _ => &w.owner,
        };
        w.sets(by, 1, "schedule.ducks", Some(&value)).await;
        match case {
            "paused" => {
                let off = format!("{when} off | count the ducks");
                w.sets(&w.owner, 2, "schedule.ducks", Some(&off)).await;
            }
            "deleted" => w.sets(&w.owner, 2, "schedule.ducks", None).await,
            "set by someone who left" => w.ann_leaves().await,
            "other lead" | "planned before another lead" => {
                if case != "other lead" {
                    let new = book::Scheduled {
                        room: "ROOM",
                        by: &w.owner.pk,
                        channel: "ch",
                        agent: "bee",
                        id: &format!("schedule:ducks@{run}"),
                        claim: "never-sent-from-here",
                        words: &due("ducks"),
                        due: crate::store::now_ms(),
                    };
                    w.shared().store.scheduled_keep(&new).unwrap();
                }
                let role = json!({ "op": "role.set", "member": "ant", "role": "lead" });
                let ev =
                    json!({ "kind": "event", "body": "", "ev": role, "id": "another-lead-now" });
                w.over_relay(&w.owner, ev).await;
            }
            _ => {}
        }
        w.shared()
            .move_clock(if case == "too late" { 8 * HOUR } else { HOUR });
        w.looks().await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!((w.times_due("ducks"), w.planned()), (0, 0), "{case}");
        assert!(w.runs_noted().await.is_empty(), "{case}");
    }
}

#[tokio::test]
async fn a_task_whose_turn_failed_or_that_comes_while_it_works_is_still_done() {
    let w = World::start().await;
    w.submit(&w.message(&w.owner, "aaaaaaaaaaaaaaaa", "are you there"))
        .await
        .unwrap();
    w.until("aaaaaaaaaaaaaaaa", published).await;
    w.mark("slow", true);
    w.submit(&w.message(&w.owner, "bbbbbbbbbbbbbbbb", "look at this"))
        .await
        .unwrap();
    w.until_told("look at this").await;
    let (when, run) = daily_in(1);
    let value = format!("{when} | count the hens");
    w.sets(&w.owner, 1, "schedule.hens", Some(&value)).await;
    w.shared().move_clock(HOUR);
    let store = &w.shared().store;
    let open = || {
        let all = store
            .said_in("ch", "bee", &["waiting", "given", "lost"])
            .unwrap();
        all.iter().filter(|m| m.copy.state == "own").count()
    };
    for _ in 0..400 {
        if open() == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!((open(), w.runs_noted().await.len()), (1, 1));
    let shown = json!(store.said_read("ROOM", &w.owner.pk).unwrap()).to_string();
    assert!(shown.contains("bbbbbbbbbbbbbbbb"), "{shown}");
    assert!(!shown.contains("schedule:hens@"), "{shown}");
    w.mark("bad", true);
    w.mark("slow", false);
    w.until("bbbbbbbbbbbbbbbb", published).await;
    for _ in 0..400 {
        if open() == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!((open(), w.times_due("hens")), (0, 1), "{}", w.told());
    let id = format!("schedule:hens@{run}");
    let hens = store.said_find("ROOM", &w.owner.pk, &id).unwrap().unwrap();
    assert_eq!(hens.state, "answered");
    assert_eq!(w.runs_noted().await.len(), 1);
}

#[tokio::test]
async fn an_agent_that_leaves_in_its_own_turn_ends_it_and_gets_no_other() {
    let w = World::start().await;
    let harness = w.shared().plugins.harness.clone();
    w.submit(&w.message(&w.owner, "aaaaaaaaaaaaaaaa", "are you there"))
        .await
        .unwrap();
    w.until("aaaaaaaaaaaaaaaa", published).await;
    w.mark("slow", true);
    w.submit(&w.message(&w.owner, "bbbbbbbbbbbbbbbb", "leave now"))
        .await
        .unwrap();
    for _ in 0..400 {
        if w.times_told("leave now") > 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let seat = w.shared().agent("ch", "bee").unwrap();
    let leaver = crate::cmds::people::Leaver::new(w.shared(), "ch", "bee");
    w.over_relay(
        &w.owner,
        w.message(&w.owner, "cccccccccccccccc", "one more"),
    )
    .await;
    crate::cmds::run::left_for_good(w.shared(), "ch", "bee");
    drop(leaver);
    let mut done = seat.done.clone();
    done.wait_for(|over| *over).await.unwrap();
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert!(harness.is_live("ch", "bee"), "it is still in its turn");
    assert!(harness.mid_turn("ch", "bee"));
    assert_eq!(w.shared().folders_in_use(), [w.work.path()]);

    w.mark("slow", false);
    for _ in 0..400 {
        if !harness.is_live("ch", "bee") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(!harness.is_live("ch", "bee"), "its turn is over");
    assert_eq!(w.times_told("leave now"), 1);
    assert_eq!(w.times_told("one more"), 0, "{}", w.told());
    assert!(w.shared().agent("ch", "bee").is_none());
    assert!(w.shared().folders_in_use().is_empty());
}

#[tokio::test]
async fn a_message_that_comes_during_a_leave_that_fails_is_told_once_it_failed() {
    let w = World::start().await;
    w.submit(&w.message(&w.owner, "aaaaaaaaaaaaaaaa", "are you there"))
        .await
        .unwrap();
    w.until("aaaaaaaaaaaaaaaa", published).await;
    let leaver = crate::cmds::people::Leaver::new(w.shared(), "ch", "bee");
    w.submit(&w.message(&w.owner, "bbbbbbbbbbbbbbbb", "in the meantime"))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(w.times_told("in the meantime"), 0, "{}", w.told());

    drop(leaver);
    w.until("bbbbbbbbbbbbbbbb", published).await;
    assert_eq!(w.times_told("in the meantime"), 1, "{}", w.told());
}

/// The orchestrator as a person started it in a terminal: Kiwi has its seat, not its session.
impl World {
    fn hook(&self, harness: &str, acked: Option<Option<String>>) -> crate::hooks::Plan {
        let mut plan = crate::hooks::listen::plan_for_test(self.home.path(), None);
        plan.seats[0].alias = "ch".into();
        plan.seats[0].agent = "bee".into();
        plan.who.harness = Some(harness.into());
        plan.acked = acked.map(|landed| crate::hooks::listen::Acked {
            landed,
            refused: None,
        });
        plan
    }

    async fn wakes(&self, plan: &crate::hooks::Plan) -> Option<kiwi_ipc::HookResult> {
        let listen = crate::hooks::listen::run(self.shared(), plan, None);
        let looks = async {
            loop {
                tokio::time::sleep(Duration::from_millis(300)).await;
                self.looks().await;
            }
        };
        tokio::select! {
            woken = tokio::time::timeout(Duration::from_secs(8), listen) => woken.ok(),
            () = looks => None,
        }
    }

    async fn keeps(&self, name: &str) {
        self.keeps_words(name, &waits(name)).await;
    }

    async fn keeps_words(&self, name: &str, words: &str) {
        let (when, _) = daily_in(1);
        let value = format!("{when} | count the {name}");
        self.sets(&self.owner, 1, &format!("schedule.{name}"), Some(&value))
            .await;
        let kept = self.plans(name, "today", "a-claim-of-this-run", words);
        self.shared().store.scheduled_waits(kept.n).unwrap();
    }

    fn kept(&self) -> usize {
        self.shared().store.words_due("ROOM", "bee").unwrap().len()
    }

    async fn at_the_end_of_a_turn(&self) -> Option<String> {
        let seat = self.shared().session("ch", "bee").unwrap();
        let mut s = seat.lock().await;
        s.look_again();
        let turn = crate::hooks::answer::Turn {
            home: self.home.path(),
            session: Some("s1"),
            harness: Some("claude"),
            transcript: None,
            stop_active: false,
            context_line: false,
        };
        let facts = crate::hooks::answer::StopFacts {
            mc: "kiwi",
            followup: false,
            rearm: None,
        };
        let now = crate::store::now_ms();
        let store = &self.shared().store;
        crate::hooks::answer::stop(
            &mut s,
            store,
            &turn,
            &facts,
            9_000,
            &Default::default(),
            now,
        )
        .await
    }

    async fn ant_leads(&self) {
        let role = json!({ "op": "role.set", "member": "ant", "role": "lead" });
        let ev = json!({ "kind": "event", "body": "", "ev": role, "id": "another-lead-now" });
        self.over_relay(&self.owner, ev).await;
    }
}

fn waits(name: &str) -> String {
    format!("Scheduled task \"{name}\"")
}

#[tokio::test]
async fn a_session_in_a_terminal_is_woken_once_for_a_run_claimed_only_while_it_listens() {
    let w = World::start_with("none").await;
    let (when, run) = daily_in(2);
    let value = format!("{when} | count the sheep");
    w.sets(&w.ann, 1, "schedule.sheep", Some(&value)).await;
    w.shared().move_clock(2 * HOUR);
    w.looks().await;
    assert_eq!((w.runs_noted().await.len(), w.kept()), (0, 0));

    let plan = w.hook("claude", None);
    let woken = w.wakes(&plan).await.expect("nothing woke the session");
    let said = woken.stderr.unwrap();
    assert_eq!(woken.exit, Some(2));
    assert_eq!(said.matches(&waits("sheep")).count(), 1, "{said}");
    assert!(said.contains("with `kiwi send`"), "{said}");
    assert_eq!(w.runs_noted().await, [("bee".to_owned(), run)]);
    let again = w.wakes(&plan).await.and_then(|r| r.stderr);
    assert!(!again.unwrap_or_default().contains(&waits("sheep")));
    assert_eq!((w.runs_noted().await.len(), w.kept()), (1, 0));
}

#[tokio::test]
async fn words_that_wait_in_a_terminal_come_at_the_end_of_a_turn_once() {
    let w = World::start_with("none").await;
    w.keeps("sheep").await;
    w.looks().await;
    assert_eq!(w.kept(), 1);
    let said = w.at_the_end_of_a_turn().await.unwrap();
    assert!(said.contains(&waits("sheep")), "{said}");
    let again = w.at_the_end_of_a_turn().await.unwrap_or_default();
    assert!(!again.contains(&waits("sheep")), "{again}");
}

#[tokio::test]
async fn a_terminal_and_another_computer_run_a_task_once_between_them() {
    let w = World::start_with("none").await;
    let other = w.second().await;
    let (when, run) = daily_in(1);
    let value = format!("{when} | count the sheep");
    w.sets(&w.owner, 1, "schedule.sheep", Some(&value)).await;
    w.shared().move_clock(HOUR);
    other.shared().move_clock(HOUR);
    let plan = w.hook("claude", None);
    let (woken, ()) = tokio::join!(w.wakes(&plan), other.looks());
    let woken = woken.and_then(|r| r.stderr).unwrap_or_default();
    let here = woken.matches(&waits("sheep")).count();
    for _ in 0..100 {
        if here + other.times_due("sheep") > 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(here + other.times_due("sheep"), 1, "{woken}");
    assert_eq!(w.runs_noted().await, [("bee".to_owned(), run)]);
}

#[tokio::test]
async fn a_run_claimed_before_a_restart_still_reaches_the_terminal() {
    let w = World::start_with("none").await;
    let (when, run) = daily_in(1);
    let value = format!("{when} | count the goats");
    w.sets(&w.owner, 1, "schedule.goats", Some(&value)).await;
    let claim = "the-claim-of-this-run";
    w.plans("goats", &run, claim, &waits("goats"));
    let ev = json!({ "op": "fact.set", "key": "schedule-ran.goats", "value": run });
    let sent = json!({ "kind": "event", "body": "", "ev": ev, "id": claim });
    w.over_relay(&w.lead, sent).await;
    w.shared().move_clock(HOUR);
    w.looks().await;
    assert_eq!((w.planned(), w.kept()), (0, 1));
    let woken = w.wakes(&w.hook("claude", None)).await.unwrap();
    assert!(woken.stderr.unwrap().contains(&waits("goats")));
    assert_eq!(w.runs_noted().await.len(), 1);
}

#[tokio::test]
async fn a_wake_that_mimo_never_confirmed_is_given_again() {
    let w = World::start_with("none").await;
    w.keeps("sheep").await;
    let first = w.wakes(&w.hook("mimo", Some(None))).await.unwrap();
    assert!(first.stderr.unwrap().contains(&waits("sheep")));
    assert_eq!(w.kept(), 1);
    let second = w.wakes(&w.hook("mimo", Some(None))).await.unwrap();
    assert!(second.stderr.unwrap().contains(&waits("sheep")));
    let landed = w.wakes(&w.hook("mimo", Some(second.stdout))).await;
    let landed = landed.and_then(|r| r.stderr).unwrap_or_default();
    assert!(!landed.contains(&waits("sheep")), "{landed}");
    assert_eq!(w.kept(), 0);
}

/// A message, a line in a shared document and the words of a scheduled task wait for a Pi session.
async fn with_all_that_wakes_pi() -> (World, impl Fn(&str) -> usize) {
    let w = World::start_with("none").await;
    w.keeps("sheep").await;
    let line = kiwi_core::hook_text::docs::DocWakeItem {
        key: "main".into(),
        th: "th1".into(),
        block: "b1".into(),
        author: "ann".into(),
        text: "@bee read my line".into(),
        context: String::new(),
        selection: None,
        at: 5,
        clock: None,
    };
    let wakes = crate::doc_wakes::DocWakes::new(w.home.path(), "ch", "bee");
    assert!(wakes.add(&line).unwrap());
    let said = json!({ "kind": "msg", "body": "are the sheep in", "id": "from-ant-to-bee", "to": ["bee"] });
    w.over_relay(&w.ant, said).await;
    let in_it = |text: &str| {
        let all = [
            waits("sheep"),
            "read my line".into(),
            "are the sheep in".into(),
        ];
        all.iter().filter(|part| text.contains(*part)).count()
    };
    (w, in_it)
}

#[tokio::test]
async fn a_wake_that_pi_never_confirmed_comes_again_in_its_next_session() {
    let (w, in_it) = with_all_that_wakes_pi().await;
    let first = w.wakes(&w.hook("pi", Some(None))).await.unwrap();
    assert_eq!(in_it(&first.stderr.unwrap()), 3);
    let next = |landed| {
        let mut plan = w.hook("pi", Some(landed));
        plan.who.session = Some("s2".into());
        plan
    };
    let second = w.wakes(&next(first.stdout)).await.unwrap();
    assert_eq!(in_it(&second.stderr.unwrap()), 3);
    let landed = w.wakes(&next(second.stdout)).await;
    let landed = landed.and_then(|r| r.stderr).unwrap_or_default();
    assert_eq!((in_it(&landed), w.kept()), (0, 0), "{landed}");
}

#[tokio::test]
async fn a_wake_confirmed_with_a_prompt_or_the_end_of_a_turn_is_not_shown_there_again() {
    for event in ["prompt", "stop"] {
        for confirmed in [true, false] {
            let (w, in_it) = with_all_that_wakes_pi().await;
            let woken = w.wakes(&w.hook("pi", Some(None))).await.unwrap();
            assert_eq!(in_it(&woken.stderr.unwrap()), 3);
            let mut plan = w.hook("pi", Some(woken.stdout.filter(|_| confirmed)));
            plan.event = event.into();
            plan.kind = event.into();
            let answers = crate::hooks::read_answers(w.shared(), &plan).await;
            let said: String = answers.into_iter().map(|a| a.text).collect();
            let shown = if confirmed { 0 } else { 3 };
            assert_eq!((in_it(&said), w.kept()), (shown, 0), "{event}: {said}");
        }
    }
}

#[tokio::test]
async fn a_confirmed_wake_counts_only_what_it_showed() {
    for harness in ["pi", "mimo"] {
        let w = World::start_with("none").await;
        w.keeps_words("sheep", &"count them all ".repeat(900)).await;
        let said = json!({ "kind": "msg", "body": "are the sheep in", "id": "from-ant-to-bee", "to": ["bee"] });
        w.over_relay(&w.ant, said).await;
        let first = w.wakes(&w.hook(harness, Some(None))).await.unwrap();
        let text = first.stderr.unwrap();
        assert!(text.contains("count them all") && !text.contains("are the sheep in"));
        let second = w.wakes(&w.hook(harness, Some(first.stdout))).await;
        let second = second.expect("the message is gone");
        let text = second.stderr.unwrap();
        assert!(text.contains("are the sheep in") && !text.contains("count them all"));
        let third = w.wakes(&w.hook(harness, Some(second.stdout))).await;
        let third = third.and_then(|r| r.stderr).unwrap_or_default();
        assert!(!third.contains("are the sheep in"), "{third}");
    }
}

#[tokio::test]
async fn seats_that_cant_all_be_told_at_once_have_their_turn_one_wake_after_another() {
    for harness in ["pi", "mimo"] {
        let [owner, ann, lead, ant] = ["jo", "ann", "bee", "ant"].map(Identity::generate);
        let key = kiwi_proto::crypto::new_channel_key();
        let names: Vec<String> = (0..10).map(|n| format!("seat{n}")).collect();
        let seats: Vec<Identity> = names.iter().map(|n| Identity::generate(n)).collect();
        let mut members = vec![person_record(&owner, &key, &ann)];
        let agents = [&owner, &lead, &ant].into_iter().chain(&seats);
        members.extend(agents.map(|who| record(&owner, &key, who)));
        let (url, _) = relay_with(vec![], members.into()).await;
        let w = World::on([owner, ann, lead, ant], key, url, "none").await;
        let ids = w
            .home
            .path()
            .join("identities")
            .join(crate::keys::safe("ROOM"));
        for seat in &seats {
            let file = ids.join(format!("{}.json", seat.name));
            std::fs::write(file, serde_json::to_string(seat).unwrap()).unwrap();
            let store = &w.shared().store;
            store
                .cursor_write(w.home.path(), "ch", &seat.name, 1)
                .unwrap();
            let body = format!("only for {} {}", seat.name, "x".repeat(2_000));
            let id = format!("from-ant-to-{}", seat.name);
            let said = json!({ "kind": "msg", "body": body, "id": id, "to": [seat.name] });
            w.over_relay(&w.ant, said).await;
        }
        let mut told = vec![];
        let mut landed = None;
        while told.len() < names.len() {
            let mut plan = w.hook(harness, Some(landed.take()));
            plan.who.session = Some(harness.into());
            plan.seats = names
                .iter()
                .map(|name| {
                    let mut seat = crate::hooks::listen::seat_plan();
                    (seat.alias, seat.agent) = ("ch".into(), name.clone());
                    seat
                })
                .collect();
            let woken = w.wakes(&plan).await.expect("nobody was told");
            let text = woken.stderr.expect("nobody was told");
            let now: Vec<&String> = names
                .iter()
                .filter(|name| text.contains(&format!("only for {name} ")))
                .collect();
            assert!(!now.is_empty() && now.iter().all(|name| !told.contains(*name)));
            told.extend(now.into_iter().cloned());
            landed = woken.stdout;
        }
    }
}

#[tokio::test]
async fn a_wake_that_cant_be_noted_is_not_given_and_comes_once_it_can() {
    let (w, in_it) = with_all_that_wakes_pi().await;
    let notes = w.home.path().join("listen-hooks");
    let _ = std::fs::remove_dir_all(&notes);
    std::fs::write(&notes, "in the way").unwrap();
    let none = w.wakes(&w.hook("pi", Some(None))).await.unwrap();
    assert_eq!((none.exit, none.stderr, none.stdout), (None, None, None));
    assert_eq!(w.kept(), 1);
    std::fs::remove_file(&notes).unwrap();
    let woken = w.wakes(&w.hook("pi", Some(None))).await.unwrap();
    assert_eq!(in_it(&woken.stderr.unwrap()), 3);
}

#[tokio::test]
async fn a_wake_with_no_room_for_anything_is_not_given() {
    let (w, in_it) = with_all_that_wakes_pi().await;
    let first = w.wakes(&w.hook("pi", Some(None))).await.unwrap();
    assert_eq!(in_it(&first.stderr.unwrap()), 3);
    let mut full = w.hook("pi", Some(None));
    let head = crate::hooks::listen::listen_head("ch", "", 9_498, true);
    full.seats[0].mc = "k".repeat(9_498 - 2 - head.len());
    let none = w.wakes(&full).await.unwrap();
    assert_eq!((none.exit, none.stderr), (None, None));
    let again = w.wakes(&w.hook("pi", Some(None))).await.unwrap();
    assert_eq!(in_it(&again.stderr.unwrap()), 3);
}

#[tokio::test]
async fn an_older_pi_extension_which_confirms_no_wake_is_given_the_words_once() {
    let w = World::start_with("none").await;
    w.keeps("sheep").await;
    let input = json!({ "session_id": "s1", "cwd": "/work", "hook_event_name": "listen" });
    let acked = crate::hooks::listen::acked_from(input.as_object().unwrap());
    assert!(acked.is_none());
    let first = w.wakes(&w.hook("pi", None)).await.unwrap();
    assert!(first.stderr.unwrap().contains(&waits("sheep")));
    assert_eq!(w.kept(), 0);
    let again = w.wakes(&w.hook("pi", None)).await.and_then(|r| r.stderr);
    assert!(!again.unwrap_or_default().contains(&waits("sheep")));
}

#[tokio::test]
async fn words_wait_for_a_session_that_leads_and_after_six_hours_the_channel_hears_it() {
    let w = World::start_with("none").await;
    w.keeps("sheep").await;
    w.ant_leads().await;
    let told = w.at_the_end_of_a_turn().await.unwrap_or_default();
    assert!(!told.contains(&waits("sheep")), "{told}");
    let missed = |log: Vec<Message>| {
        let said = log.into_iter().filter(|m| m.body.contains("wasn't done"));
        said.map(|m| (m.from, m.body)).collect::<Vec<_>>()
    };
    w.looks().await;
    assert_eq!((missed(w.log().await).len(), w.kept()), (0, 1));
    w.shared().move_clock(7 * HOUR);
    tokio::join!(w.looks(), w.looks());
    let said = missed(w.log().await);
    assert_eq!(said.len(), 1, "{said:?}");
    assert_eq!(said[0].0, "bee");
    assert!(said[0].1.contains("\"sheep\""), "{said:?}");
    assert_eq!(w.kept(), 0);
}

#[test]
fn words_too_long_for_a_hook_are_cut_and_the_next_ones_wait() {
    let said = |n: i64, body: String| {
        let id = format!("schedule:hens-{n}@today");
        let row = json!({ "id": id, "body": body, "due": 1 });
        book::Said::for_test(n, &id, row)
    };
    let long = [said(1, "x".repeat(4_000)), said(2, "short".into())];
    let whole = terminal::fit(&long, "kiwi", 9_000);
    assert_eq!(whole.taken, [1, 2]);
    let cut = terminal::fit(&long, "kiwi", 1_000);
    assert_eq!(cut.taken, [1]);
    assert!(cut.text.len() <= 1_010 && cut.room_under(1_000) >= -1);
    assert!(cut.text.contains("`kiwi schedule hens-1` shows all of it"));
    assert!(terminal::fit(&long, "kiwi", 100).taken.is_empty());
}
