use super::*;
use kiwi_proto::auth::verify_request;
use serde_json::Map;
use std::sync::MutexGuard;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::mpsc;

const DAY: i64 = 86_400_000;

#[derive(Clone, Copy, PartialEq, Eq)]
enum App {
    Grants,
    GrantsWithoutCert,
    GrantsForAnotherComputer,
    TurnsAway,
    Silent,
}

struct State {
    app: App,
    person: Identity,
    desk: Identity,
    ask: Option<Value>,
    sealed: Option<(String, String)>,
    digits: Option<String>,
    stumbles: usize,
    heard: Vec<String>,
    refuses: Option<&'static str>,
    shows: Option<fn(&mut Value)>,
    reveals: Vec<String>,
}

#[derive(Clone)]
struct Relay {
    url: String,
    state: Arc<Mutex<State>>,
}

fn object(v: Value) -> Map<String, Value> {
    v.as_object().unwrap().clone()
}

fn signed(by: &Identity, v: Value) -> Value {
    Value::Object(by.sign(&object(v)).unwrap())
}

fn add(signer: &Identity, person: &str, prev: Value, seq: i64, who: Side<'_>, kind: &str) -> Value {
    let at = now_ms();
    signed(
        signer,
        json!({
            "kind": "kiwi-device-link", "v": 1, "person": person, "seq": seq, "prev": prev, "at": at,
            "op": "add", "device": who.device, "dxpk": who.dxpk, "label": "x", "os": "Linux",
            "as": kind, "approve": kind == "desktop", "until": at + 90 * DAY,
        }),
    )
}

fn side<'a>(id: &'a Identity, nonce: &'a str) -> Side<'a> {
    Side {
        device: &id.pk,
        dxpk: id.xpk.as_deref().unwrap(),
        nonce,
    }
}

impl State {
    fn grant(&self, machine: Side<'_>) -> Value {
        let (person, desk) = (&self.person, &self.desk);
        let root = add(
            person,
            &person.pk,
            Value::Null,
            1,
            side(desk, ""),
            "desktop",
        );
        let head = read_device_list(std::slice::from_ref(&root)).unwrap().head;
        let other = Identity::generate("other");
        let listed = if self.app == App::GrantsForAnotherComputer {
            side(&other, "")
        } else {
            machine
        };
        let next = add(desk, &person.pk, json!(head), 2, listed, "computer");
        let mut grant = json!({
            "kind": "kiwi-enroll-grant", "v": 1, "links": [root, next],
            "person": { "pk": person.pk, "name": person.name, "xpk": person.xpk },
            "relay": "http://relay", "channels": [],
        });
        if self.app == App::Grants {
            grant["cert"] = signed(
                person,
                json!({
                    "kind": "kiwi-machine-cert", "v": 1, "machine": machine.device, "mxpk": machine.dxpk,
                    "label": "x", "name": person.name, "at": now_ms(),
                }),
            );
        }
        grant
    }

    fn reveal(&mut self, nonce: &str) {
        let ask = self.ask.clone().unwrap();
        let text = |v: &Value| v.as_str().unwrap().to_string();
        let (device, dxpk) = (text(&ask["ask"]["device"]), text(&ask["ask"]["dxpk"]));
        let mine = text(&ask["answer"]["nonce"]);
        let asker = Side {
            device: &device,
            dxpk: &dxpk,
            nonce,
        };
        assert_eq!(
            enroll::commit(asker).as_deref(),
            ask["ask"]["commit"].as_str()
        );
        let app = side(&self.desk, &mine);
        let mailbox = Mailbox::between(&self.desk, "ask1", asker, app).unwrap();
        let sealed = mailbox
            .seal(Slot::B, &self.grant(asker).to_string())
            .unwrap();
        self.digits = enroll::digits(asker, app);
        self.sealed = Some((mailbox.id, sealed));
        self.ask = None;
    }

    fn answer(&mut self, method: &str, path: &str, auth: &str, body: &str) -> (u16, Value) {
        self.heard.push(format!("{method} {path}"));
        if self.stumbles > 0 && path == "/v1/account/ask" && method == "GET" {
            self.stumbles -= 1;
            return (503, json!({}));
        }
        if self.refuses == Some(&format!("{method} {path}")) {
            return (400, json!({ "error": format!("bad token dev:ada {body}") }));
        }
        let given: Value = serde_json::from_str(body).unwrap_or(Value::Null);
        let gone = (404, json!({ "error": "gone" }));
        if let Some(rest) = path.strip_prefix("/v1/mailbox/") {
            return match (&self.sealed, method) {
                (Some((id, sealed)), "GET") if rest == format!("{id}/b") => {
                    (200, json!({ "box": sealed }))
                }
                (_, "GET") => gone,
                _ => (200, json!({})),
            };
        }
        match path {
            "/v1/config" => return (200, json!({ "dev": true })),
            "/v1/account" => return (200, json!({ "user": "dev:ada", "links": [] })),
            _ => {}
        }
        let now = now_ms() as f64;
        let signer = verify_request(auth, "account:dev:ada", method, path, body, now);
        let asker = given["ask"]["device"]
            .as_str()
            .or_else(|| self.ask.as_ref()?["ask"]["device"].as_str());
        if signer.is_none() || (asker.is_some() && signer.as_deref() != asker) {
            return (401, json!({ "error": "not signed by the asker" }));
        }
        match (method, path) {
            ("POST", "/v1/account/ask") => {
                let mut ask = json!({ "id": "ask1", "at": now_ms(), "ask": given["ask"] });
                if !matches!(self.app, App::Silent | App::TurnsAway) {
                    let nonce = enroll::new_nonce();
                    ask["answer"] =
                        json!({ "device": self.desk.pk, "dxpk": self.desk.xpk, "nonce": nonce });
                }
                self.ask = (self.app != App::TurnsAway).then_some(ask);
                (202, json!({ "id": "ask1" }))
            }
            ("GET", "/v1/account/ask") => self.ask.clone().map_or(gone, |mut a| {
                self.shows.inspect(|show| show(&mut a));
                (200, a)
            }),
            ("PUT", "/v1/account/ask/ask1/reveal") => {
                self.reveals.push(body.into());
                if self.shows.is_some() {
                    return (503, json!({}));
                }
                self.reveal(given["nonce"].as_str().unwrap());
                (200, json!({}))
            }
            ("DELETE", "/v1/account/ask/ask1") => {
                self.ask = None;
                (200, json!({}))
            }
            _ => gone,
        }
    }
}

async fn serve(answer: impl Fn(&str, &str, &str, &str) -> (u16, Value) + Send + 'static) -> String {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    tokio::spawn(async move {
        loop {
            let (mut s, _) = l.accept().await.unwrap();
            let (mut got, mut buf) = (Vec::new(), [0u8; 4096]);
            let (head, body) = loop {
                let n = s.read(&mut buf).await.unwrap();
                got.extend_from_slice(&buf[..n]);
                let text = String::from_utf8_lossy(&got).into_owned();
                let Some((head, body)) = text.split_once("\r\n\r\n") else {
                    continue;
                };
                let long = head
                    .lines()
                    .find_map(|l| l.strip_prefix("content-length: "))
                    .map_or(0, |n| n.parse::<usize>().unwrap());
                if body.len() >= long {
                    break (head.to_string(), body.to_string());
                }
            };
            let mut words = head.split(' ');
            let (method, path) = (words.next().unwrap(), words.next().unwrap());
            let auth = head
                .lines()
                .find_map(|l| l.strip_prefix("authorization: Bearer "))
                .unwrap_or_default();
            let (status, v) = answer(method, path, auth, &body);
            let v = v.to_string();
            let reply = format!(
                "HTTP/1.1 {status} X\r\ncontent-length: {}\r\n\r\n{v}",
                v.len()
            );
            let _ = s.write_all(reply.as_bytes()).await;
        }
    });
    url
}

impl Relay {
    async fn new(app: App) -> Relay {
        let state = Arc::new(Mutex::new(State {
            app,
            person: Identity::generate("Ada\u{1b}[8m"),
            desk: Identity::generate("desk"),
            ask: None,
            sealed: None,
            digits: None,
            stumbles: 0,
            heard: vec![],
            refuses: None,
            shows: None,
            reveals: vec![],
        }));
        let s = state.clone();
        let url = serve(move |m, p, a, b| s.lock().unwrap().answer(m, p, a, b)).await;
        Relay { url, state }
    }

    fn see(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap()
    }

    fn key(&self) -> String {
        person_fingerprint(&self.see().person.pk).unwrap()
    }
}

struct Run {
    home: tempfile::TempDir,
    rx: mpsc::Receiver<String>,
    hang_up: watch::Sender<bool>,
    ended: tokio::task::JoinHandle<Out>,
    lines: Vec<String>,
}

fn params(args: Value) -> CmdParams {
    CmdParams {
        path: vec!["me".into(), "login".into()],
        args: object(args),
        env: object(json!({ "KIWI_LOGIN_POLL_MS": "10" })),
        ..CmdParams::default()
    }
}

fn start_in(home: tempfile::TempDir, relay: &str, mut args: Value) -> Run {
    args["relay"] = json!(relay);
    let (tx, rx) = mpsc::channel(64);
    let (hang_up, gone) = watch::channel(false);
    let at = home.path().to_path_buf();
    let ended = tokio::spawn(async move {
        let f = Frames {
            out: crate::sock::Out::to(tx),
            id: 1,
            conn: 1,
            gone,
            ticket: None,
        };
        login(&at, &f, &params(args)).await
    });
    Run {
        home,
        rx,
        hang_up,
        ended,
        lines: vec![],
    }
}

fn start(relay: &str, args: Value) -> Run {
    start_in(tempfile::tempdir().unwrap(), relay, args)
}

impl Run {
    async fn next(&mut self) -> Option<Value> {
        let line = tokio::time::timeout(Duration::from_secs(10), self.rx.recv())
            .await
            .unwrap()?;
        let v: Value = serde_json::from_str(&line).unwrap();
        if let Some(l) = v["message"]["line"].as_str() {
            self.lines.push(l.to_string());
        }
        Some(v)
    }

    async fn question(&mut self) -> String {
        loop {
            let v = self.next().await.expect("the login ended before it asked");
            if let Some(id) = v["event"]["ask"].as_str() {
                assert!(v["event"]["question"].as_str().unwrap().ends_with("[y/N] "));
                return id.to_string();
            }
        }
    }

    async fn end(&mut self) -> Result<Value, (String, Option<i32>)> {
        while self.next().await.is_some() {}
        (&mut self.ended)
            .await
            .unwrap()
            .map_err(|e| (e.error, e.exit))
    }

    fn file(&self) -> Value {
        file(self.home.path())
    }
}

fn file(home: &Path) -> Value {
    std::fs::read_to_string(home.join("machine.json"))
        .map_or(Value::Null, |t| serde_json::from_str(&t).unwrap())
}

#[tokio::test]
async fn a_login_keeps_the_person_whose_app_took_the_digits() {
    let relay = Relay::new(App::Grants).await;
    let home = tempfile::tempdir().unwrap();
    let mut before = pairing::ensure_machine(home.path(), &relay.url).unwrap();
    before.insert("label".into(), json!("my-box"));
    pairing::save_machine(home.path(), &before).unwrap();
    let key = relay.key().replace(' ', "").to_uppercase();
    let mut run = start_in(
        home,
        &relay.url,
        json!({ "user": "a d/a", "fingerprint": key }),
    );
    let out = run.end().await.unwrap();
    let kept = run.file();
    let person = relay.see().person.clone();
    assert_eq!(kept["device"]["person"]["pk"], person.pk);
    assert_eq!(kept["person"]["pk"], person.pk);
    assert_eq!(kept["cert"]["machine"], kept["identity"]["pk"]);
    assert_eq!(kept["label"], "my-box");
    assert_eq!(kept["relay"], relay.url);
    assert_ne!(kept["identity"]["pk"], before["identity"]["pk"]);
    let digits = relay.see().digits.clone().unwrap();
    let said = run.lines.join("\n");
    assert!(
        said.contains(&format!(
            "type these digits in your app: {} {}",
            &digits[..3],
            &digits[3..]
        )),
        "{said}"
    );
    assert!(
        out["text"]
            .as_str()
            .unwrap()
            .starts_with("\"my-box\" is one of Ada [8m's devices now"),
        "{out}"
    );
    let all = format!("{said}{out}");
    ["sk", "xsk"].into_iter().for_each(|k| {
        assert!(!all.contains(kept["identity"][k].as_str().unwrap()), "{k}");
    });
    assert!(!all.contains('\u{1b}'));
}

#[tokio::test]
async fn the_person_answers_whether_the_key_is_theirs() {
    let relay = Relay::new(App::GrantsWithoutCert).await;
    let mut run = start(&relay.url, json!({ "user": "ada", "asks": true }));
    let id = run.question().await;
    assert!(run.file().is_null());
    assert!(answer("another", true).is_err());
    answer(&id, false).unwrap();
    let (why, _) = run.end().await.unwrap_err();
    assert!(why.starts_with("kept nothing"), "{why}");
    assert!(run.file().is_null());
    assert!(answer(&id, true).is_err());

    let relay = Relay::new(App::GrantsWithoutCert).await;
    let mut run = start(&relay.url, json!({ "user": "ada", "asks": true }));
    let id = run.question().await;
    answer(&id, true).unwrap();
    run.end().await.unwrap();
    assert_eq!(
        run.file()["device"]["person"]["pk"],
        relay.see().person.pk.as_str()
    );
    assert!(run.file()["cert"].is_null());
}

#[tokio::test]
async fn an_adoption_made_while_the_login_waits_is_kept() {
    let relay = Relay::new(App::Grants).await;
    let mut run = start(&relay.url, json!({ "user": "ada", "asks": true }));
    let id = run.question().await;
    let mut taken = pairing::ensure_machine(run.home.path(), &relay.url).unwrap();
    taken.insert(
        "person".into(),
        json!({ "pk": relay.see().desk.pk, "name": "Bea" }),
    );
    pairing::save_machine(run.home.path(), &taken).unwrap();
    answer(&id, true).unwrap();
    let (why, _) = run.end().await.unwrap_err();
    assert!(why.contains("became one of Bea's devices"), "{why}");
    assert_eq!(run.file(), Value::Object(taken));

    let home = std::mem::replace(&mut run.home, tempfile::tempdir().unwrap());
    let mut again = start_in(home, "http://127.0.0.1:9", json!({ "asks": true }));
    let (why, _) = again.end().await.unwrap_err();
    assert!(
        why.contains("is already one of Bea's devices") && why.contains("run kiwi unpair first"),
        "{why}"
    );
}

#[tokio::test]
async fn nothing_is_asked_without_a_way_to_check_the_key_or_a_name() {
    let relay = Relay::new(App::Grants).await;
    let (why, _) = start(&relay.url, json!({ "user": "ada" }))
        .end()
        .await
        .unwrap_err();
    assert!(why.contains("no terminal to ask on"), "{why}");
    assert!(relay.see().heard.is_empty());
    let (why, _) = start(&relay.url, json!({ "asks": true }))
        .end()
        .await
        .unwrap_err();
    assert!(why.contains("kiwi login --user"), "{why}");
    assert_eq!(relay.see().heard, ["GET /v1/config"]);
}

#[tokio::test]
async fn a_computer_turned_away_or_given_a_wrong_grant_keeps_nothing() {
    let relay = Relay::new(App::TurnsAway).await;
    let mut run = start(&relay.url, json!({ "user": "ada", "asks": true }));
    let (why, exit) = run.end().await.unwrap_err();
    assert!(why.contains("turned"), "{why}");
    assert_eq!(exit, Some(3));
    assert!(run.file().is_null());

    let relay = Relay::new(App::GrantsForAnotherComputer).await;
    let mut run = start(
        &relay.url,
        json!({ "user": "ada", "fingerprint": relay.key() }),
    );
    let (why, _) = run.end().await.unwrap_err();
    assert!(why.contains("grant didn't check out"), "{why}");
    assert!(run.file().is_null());
}

#[tokio::test]
async fn a_relay_that_stumbles_does_not_end_the_login() {
    let relay = Relay::new(App::Grants).await;
    relay.see().stumbles = 3;
    let mut run = start(
        &relay.url,
        json!({ "user": "ada", "fingerprint": relay.key() }),
    );
    run.end().await.unwrap();
    assert_eq!(relay.see().stumbles, 0);
}

async fn shown_an_ask_like(show: fn(&mut Value)) -> (String, usize) {
    let relay = Relay::new(App::Grants).await;
    relay.see().shows = Some(show);
    let mut run = start(
        &relay.url,
        json!({ "user": "ada", "fingerprint": relay.key() }),
    );
    let (why, _) = run.end().await.unwrap_err();
    assert!(run.file().is_null());
    assert!(!run.lines.join("\n").contains("digits"), "{:?}", run.lines);
    (why, relay.see().reveals.len())
}

#[tokio::test]
async fn an_ask_or_answer_that_is_not_right_is_never_revealed_to() {
    let asks: [fn(&mut Value); 4] = [
        |e| drop(e.as_object_mut().unwrap().remove("ask")),
        |e| e["ask"]["device"] = json!(Identity::generate("x").pk),
        |e| e["ask"]["dxpk"] = json!(Identity::generate("x").xpk),
        |e| e["ask"]["commit"] = json!(enroll::new_nonce()),
    ];
    let answers: [fn(&mut Value); 6] = [
        |e| e["answer"] = json!({}),
        |e| e["answer"] = json!("yes"),
        |e| drop(e["answer"].as_object_mut().unwrap().remove("nonce")),
        |e| e["answer"]["nonce"] = json!("short"),
        |e| e["answer"]["device"] = json!(7),
        |e| e["answer"]["dxpk"] = json!("A".repeat(43)),
    ];
    let wrong = futures_util::future::join_all(asks.map(shown_an_ask_like)).await;
    wrong.into_iter().for_each(|(why, reveals)| {
        assert!(why.starts_with("the ask the relay showed"), "{why}");
        assert_eq!(reveals, 0);
    });
    let wrong = futures_util::future::join_all(answers.map(shown_an_ask_like)).await;
    wrong.into_iter().for_each(|(why, reveals)| {
        assert!(why.starts_with("the app's answer"), "{why}");
        assert_eq!(reveals, 0);
    });
}

#[tokio::test]
async fn an_answer_that_changes_after_the_nonce_was_sent_ends_the_login() {
    let (why, reveals) = shown_an_ask_like(|e| {
        static SEEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
        if SEEN.swap(true, std::sync::atomic::Ordering::SeqCst) {
            e["answer"]["nonce"] = json!(enroll::new_nonce());
        }
    })
    .await;
    assert!(why.starts_with("the app's answer"), "{why}");
    assert_eq!(reveals, 1);
}

#[tokio::test]
async fn a_refusal_never_repeats_what_the_relay_said() {
    let calls = [
        "GET /v1/account",
        "POST /v1/account/ask",
        "GET /v1/account/ask",
        "PUT /v1/account/ask/ask1/reveal",
    ];
    let ended = calls.map(|call| async move {
        let relay = Relay::new(App::Grants).await;
        relay.see().refuses = Some(call);
        let mut run = start(
            &relay.url,
            json!({ "user": "ada", "fingerprint": relay.key() }),
        );
        let (why, _) = run.end().await.unwrap_err();
        (call, format!("{why}\n{}", run.lines.join("\n")))
    });
    let ended = futures_util::future::join_all(ended).await;
    ended.into_iter().for_each(|(call, said)| {
        assert!(said.contains("the relay returned 400"), "{call}: {said}");
        assert!(!said.contains("dev:ada"), "{call}: {said}");
        assert!(!said.contains("nonce"), "{call}: {said}");
    });
}

#[tokio::test]
async fn a_question_nobody_answers_ends_and_keeps_nothing() {
    let relay = Relay::new(App::Grants).await;
    let mut run = start(&relay.url, json!({ "user": "ada", "asks": true }));
    let id = run.question().await;
    tokio::time::pause();
    tokio::time::advance(ANSWER_WAIT + Duration::from_secs(1)).await;
    tokio::time::resume();
    let (why, _) = run.end().await.unwrap_err();
    assert!(why.starts_with("kept nothing"), "{why}");
    assert!(run.file().is_null());
    assert!(answer(&id, true).is_err());
}

#[tokio::test]
async fn hanging_up_takes_the_ask_back() {
    let relay = Relay::new(App::Silent).await;
    let mut run = start(&relay.url, json!({ "user": "ada", "asks": true }));
    run.next().await;
    assert!(run.lines[0].starts_with("asked to add"), "{:?}", run.lines);
    assert!(relay.see().ask.is_some());
    run.hang_up.send(true).unwrap();
    run.end().await.unwrap_err();
    assert!(relay.see().ask.is_none());
}

#[tokio::test]
async fn github_signs_in_with_a_code() {
    let polls = Mutex::new(0);
    let site = serve(move |_, path, _, body| {
        let given: Value = serde_json::from_str(body).unwrap();
        if path == "/login/device/code" {
            return (
                200,
                json!({
                    "device_code": given["client_id"], "user_code": "AB-12",
                    "verification_uri": "https://github.com/login/device", "interval": 1,
                }),
            );
        }
        let mut polls = polls.lock().unwrap();
        *polls += 1;
        match (given["device_code"].as_str().unwrap(), *polls) {
            ("no", _) => (200, json!({ "error": "access_denied" })),
            (_, 1) => (200, json!({ "error": "authorization_pending" })),
            _ => (200, json!({ "access_token": "a-token" })),
        }
    })
    .await;
    let (_hang_up, gone) = watch::channel(false);
    let said = Mutex::new(vec![]);
    let say = |l: &str| said.lock().unwrap().push(l.to_string());
    let (yes, no) = tokio::join!(
        async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            github(&site, "yes", &say, &gone).await
        },
        github(&site, "no", &say, &gone)
    );
    assert!(no.is_err_and(|e| e.error == "linking was declined"));
    assert!(yes.is_ok_and(|t| t == "a-token"));
    let said = said.into_inner().unwrap().join("\n");
    assert!(
        said.contains("open https://github.com/login/device") && said.contains("code AB-12"),
        "{said}"
    );
    assert!(!said.contains("a-token"));
}
