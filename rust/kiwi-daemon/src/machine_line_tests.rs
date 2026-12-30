use super::*;
use crate::machine_inbox::{ASK_INFO, paired};
use crate::{Daemon, Plugins};
use kiwi_proto::Identity;
use kiwi_proto::crypto::seal_to;

const FROM_THE_APP: &str = "6e3JmWp9rFV8_2t1.BItp-LAFmuM8qt_3dCR5gAzqyiAQGLcZ1_wh6Kjnp5FsD1Ce53-w";

fn secret() -> String {
    kiwi_proto::b64url(&[7; 32])
}

fn app_end(secret: &str) -> End {
    let mut end = End::new(secret).unwrap();
    std::mem::swap(&mut end.mine, &mut end.theirs);
    end
}

struct App {
    secret: String,
    said: u64,
    heard: u64,
    held: String,
}

impl App {
    fn new(secret: &str) -> App {
        App {
            secret: secret.into(),
            said: 0,
            heard: 0,
            held: String::new(),
        }
    }

    fn seal(&mut self, v: &Value) -> String {
        let end = app_end(&self.secret);
        let ad = ad(&end.id, "app", self.said);
        self.said += 1;
        seal_with(&end.mine, &format!(".{v}"), &ad).unwrap()
    }

    fn open(&mut self, sealed: &str) -> Option<Value> {
        let end = app_end(&self.secret);
        let ad = ad(&end.id, "machine", self.heard);
        let plain = open_with(&end.theirs, sealed, &ad).unwrap();
        self.heard += 1;
        self.held.push_str(&plain[1..]);
        plain
            .starts_with('.')
            .then(|| serde_json::from_str(&std::mem::take(&mut self.held)).unwrap())
    }
}

#[test]
fn a_frame_the_app_sealed_opens_once_and_in_its_place() {
    let mut end = End::new(&secret()).unwrap();
    assert_eq!(
        end.read(FROM_THE_APP),
        Ok(Some(json!({ "n": 1, "verb": "doing" })))
    );
    assert_eq!(end.read(FROM_THE_APP), Err(()));
    let mut app = App::new(&secret());
    app.seal(&json!(1));
    let second = app.seal(&json!(2));
    assert_eq!(End::new(&secret()).unwrap().read(&second), Err(()));
}

#[test]
fn a_long_message_travels_in_pieces_the_relay_takes() {
    let mut end = End::new(&secret()).unwrap();
    let long = json!({ "text": "é→🦀".repeat(60_000) });
    let boxes = end.seal(&long).unwrap();
    assert!(boxes.len() > 3 && boxes.iter().all(|b| b.len() < 256 * 1024));
    let mut app = App::new(&secret());
    let got: Vec<Value> = boxes.iter().filter_map(|b| app.open(b)).collect();
    assert_eq!(got, [long]);
}

#[test]
fn only_rows_that_changed_are_sent_again() {
    let mut sets = RowSets::default();
    let mut change = |rows: Value| {
        let mut v = json!({ "rows": rows });
        sets.change("k", &mut v);
        (v["skip"].clone(), v["keep"].clone(), v["rows"].clone())
    };
    assert_eq!(
        change(json!([1, 2, 3])),
        (json!(0), json!(0), json!([1, 2, 3]))
    );
    assert_eq!(change(json!([2, 3, 4])), (json!(1), json!(2), json!([4])));
    assert_eq!(
        change(json!([2, 9, 4])),
        (json!(0), json!(1), json!([9, 4]))
    );
    assert_eq!(change(json!([])), (json!(0), json!(0), json!([])));
}

struct World {
    _home: tempfile::TempDir,
    daemon: Daemon,
    person: Identity,
    p: Paired,
    lines: Lines,
    out: mpsc::UnboundedSender<String>,
    sent: mpsc::UnboundedReceiver<String>,
}

impl World {
    async fn new() -> World {
        let home = tempfile::tempdir().unwrap();
        let (person, me) = (Identity::generate("Ada"), Identity::generate("machine"));
        let cert = json!({
            "kind": "kiwi-machine-cert", "v": 1, "name": "Ada", "machine": me.pk,
            "mxpk": me.xpk, "label": "box", "at": crate::store::now_ms(),
        });
        let cert = person.sign(cert.as_object().unwrap()).unwrap();
        let machine = json!({
            "identity": me, "label": "box", "relay": "http://127.0.0.1:9", "cert": cert,
            "person": { "pk": person.pk, "xpk": person.xpk, "name": "Ada" },
        });
        std::fs::write(home.path().join("machine.json"), machine.to_string()).unwrap();
        let daemon = Daemon::start(home.path(), Plugins::default())
            .await
            .unwrap();
        let (out, sent) = mpsc::unbounded_channel();
        World {
            _home: home,
            daemon,
            person,
            p: paired(&serde_json::from_value(machine).unwrap()).unwrap(),
            lines: Lines::default(),
            out,
            sent,
        }
    }

    fn hello(&self, by: &Identity, id: &str) -> String {
        let ask = json!({
            "kind": "kiwi-machine-ask", "v": 1, "machine": self.p.id.pk, "verb": "line", "args": {},
            "id": id, "at": crate::store::now_ms(), "reply": secret(),
        });
        let signed = Value::Object(by.sign(ask.as_object().unwrap()).unwrap());
        seal_to(
            self.p.id.xpk.as_deref().unwrap(),
            &signed.to_string(),
            ASK_INFO,
        )
        .unwrap()
    }

    fn give(&mut self, line: &str, sealed: String) {
        let frame = json!({ "line": line, "box": sealed });
        self.lines
            .take(&self.daemon.shared, &self.p, &self.out, &frame);
    }

    async fn next(&mut self) -> Value {
        let wait = tokio::time::timeout(Duration::from_secs(10), self.sent.recv());
        serde_json::from_str(&wait.await.unwrap().unwrap()).unwrap()
    }

    async fn said(&mut self, app: &mut App) -> Value {
        let f = self.next().await;
        app.open(f["box"].as_str().unwrap()).unwrap()
    }
}

#[tokio::test]
async fn a_line_opens_only_for_your_own_app_while_the_switch_is_on() {
    let mut w = World::new().await;
    let gone = |l: &str| json!({ "line": l, "gone": true });
    let (eve, ada) = (Identity::generate("Eve"), w.person.clone());

    remote::set(&w.daemon.shared, true).await.unwrap();
    w.give("stranger", w.hello(&eve, "ask-of-eve"));
    assert_eq!(w.next().await, gone("stranger"));

    remote::set(&w.daemon.shared, false).await.unwrap();
    w.give("off", w.hello(&ada, "ask-while-off"));
    let mut app = App::new(&secret());
    assert_eq!(
        w.said(&mut app).await,
        json!({ "n": 0, "ok": false, "why": "off" })
    );
    assert_eq!(w.next().await, gone("off"));

    remote::set(&w.daemon.shared, true).await.unwrap();
    let hello = w.hello(&ada, "ask-while-on");
    w.give("on", hello.clone());
    let mut app = App::new(&secret());
    assert_eq!(w.said(&mut app).await, json!({ "n": 0, "ok": true }));
    let ask = app.seal(&json!({ "n": 1, "verb": "session", "room": "r", "agent": "fox" }));
    w.give("on", ask);
    assert_eq!(
        w.said(&mut app).await,
        json!({ "n": 1, "ok": true, "hosted": false })
    );
    let ask = app.seal(&json!({ "n": 2, "verb": "stop" }));
    w.give("on", ask);
    assert_eq!(
        w.said(&mut app).await,
        json!({ "n": 2, "ok": false, "why": "unknown-verb" })
    );

    w.give("again", hello);
    assert_eq!(w.next().await, gone("again"));
}

#[tokio::test]
async fn an_answer_held_when_the_switch_goes_off_is_never_sent() {
    let mut w = World::new().await;
    remote::set(&w.daemon.shared, true).await.unwrap();
    let ada = w.person.clone();
    w.give("l", w.hello(&ada, "ask-one-here"));
    let mut app = App::new(&secret());
    w.said(&mut app).await;
    let ask = app.seal(&json!({ "n": 1, "verb": "doing", "room": "r" }));
    w.give("l", ask);
    let seen = w.said(&mut app).await["seen"].clone();
    let ask = app.seal(&json!({ "n": 2, "verb": "doing", "room": "r", "seen": seen }));
    w.give("l", ask);
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(w.sent.try_recv().is_err());
    remote::set(&w.daemon.shared, false).await.unwrap();
    let ask = app.seal(&json!({ "n": 3, "verb": "doing", "room": "r" }));
    w.give("l", ask);
    let got = w.said(&mut app).await;
    assert_eq!((&got["n"], &got["why"]), (&json!(3), &json!("off")));
    assert_eq!(w.next().await, json!({ "line": "l", "gone": true }));
}
