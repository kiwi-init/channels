use super::doc_write::{DOC_WAIT, DocPlace, LineEnd};
use super::history::Access;
use super::state::Session;
use super::state::tests::{record, relay_with};
use crate::relay::WS_PROTOCOL;
use crate::store::Store;
use futures_util::{SinkExt, StreamExt};
use kiwi_core::send::SendOptions;
use kiwi_proto::Identity;
use kiwi_proto::doc::yrs::Doc;
use kiwi_proto::doc::{Block, apply_update, blocks_of, open_update};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
use tokio_tungstenite::tungstenite::http::HeaderValue;

const TH: &str = "AAECAwQFBgcICQoLDA0ODw";
const FIRST_SENT: i64 = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Socket {
    Works,
    Closes,
    LosesAnswer,
    HoldsUpdate,
    SilentAtOpening,
    SilentOnUpdate,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum When {
    Opened(usize),
    Updated(usize),
}

#[derive(Default)]
struct Told {
    refuses_messages: bool,
    taken: Option<i64>,
    posts: usize,
    sockets: Vec<Socket>,
    events: Vec<(When, Value)>,
    refuses_reads_after_update: bool,
    closes_from_update: Option<usize>,
    held: Vec<Value>,
    silent: usize,
    opened: usize,
    updates: Vec<Value>,
}

struct Rig {
    session: Session,
    store: Store,
    key: String,
    told: Arc<Mutex<Told>>,
    servers: Vec<tokio::task::JoinHandle<()>>,
    _dir: tempfile::TempDir,
}

fn sealed(id: &Identity, key: &str, seq: i64, more: &Value) -> Value {
    let mut p = json!({"v": 1, "id": format!("m{seq}"), "from": id.name, "kind": "msg", "body": format!("said {seq}"), "ts": 1});
    p.as_object_mut()
        .unwrap()
        .extend(more.as_object().unwrap().clone());
    let p = id.sign(p.as_object().unwrap()).unwrap();
    let s = kiwi_proto::crypto::seal(key, "ROOM", &Value::Object(p), false).unwrap();
    json!({"seq": seq, "ts": 1000 + seq, "e": 0, "iv": s.iv, "ct": s.ct})
}

async fn http(relay: &str, request: String) -> String {
    let mut s = TcpStream::connect(relay.strip_prefix("http://").unwrap())
        .await
        .unwrap();
    s.write_all(request.as_bytes()).await.unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).await.unwrap();
    out
}

async fn post(inner: &str, told: &Mutex<Told>, when: When) {
    let event = told
        .lock()
        .unwrap()
        .events
        .iter()
        .find(|(at, _)| *at == when)
        .map(|(_, event)| event.to_string());
    if let Some(body) = event {
        let len = body.len();
        http(
            inner,
            format!("POST /v1/rooms/ROOM/messages HTTP/1.1\r\ncontent-length: {len}\r\n\r\n{body}"),
        )
        .await;
    }
}

fn keep(told: &mut Told, mut update: Value) -> usize {
    let seq = told.updates.len() + 1;
    update["dseq"] = json!(seq);
    told.updates.push(update);
    seq
}

async fn stay_silent(told: &Mutex<Told>) {
    told.lock().unwrap().silent += 1;
    std::future::pending().await
}

async fn doc_socket(s: TcpStream, at: usize, inner: String, told: Arc<Mutex<Told>>) {
    let pick = |_: &Request, mut res: Response| {
        res.headers_mut().insert(
            "Sec-WebSocket-Protocol",
            HeaderValue::from_static(WS_PROTOCOL),
        );
        Ok(res)
    };
    let how = {
        let told = told.lock().unwrap();
        told.sockets.get(at).copied().unwrap_or(Socket::Works)
    };
    let mut ws = tokio_tungstenite::accept_hdr_async(s, pick).await.unwrap();
    while let Some(Ok(WsMessage::Text(t))) = ws.next().await {
        let f: Value = serde_json::from_str(&t).unwrap();
        match f["t"].as_str() {
            Some("doc.sub") => {
                match how {
                    Socket::Closes => return,
                    Socket::SilentAtOpening => stay_silent(&told).await,
                    _ => {}
                }
                post(&inner, &told, When::Opened(at)).await;
                let updates = told.lock().unwrap().updates.clone();
                let head = updates.len();
                let frames = updates
                    .into_iter()
                    .chain([json!({"t": "doc.ready", "th": TH, "head": head})]);
                for frame in frames {
                    ws.send(WsMessage::Text(frame.to_string())).await.unwrap();
                }
                let mut told = told.lock().unwrap();
                for update in std::mem::take(&mut told.held) {
                    keep(&mut told, update);
                }
            }
            Some("doc") => {
                match how {
                    Socket::HoldsUpdate => {
                        told.lock().unwrap().held.push(f);
                        return;
                    }
                    Socket::SilentOnUpdate => stay_silent(&told).await,
                    _ => {}
                }
                let next = told.lock().unwrap().updates.len() + 1;
                if told.lock().unwrap().closes_from_update == Some(next) {
                    return;
                }
                let seq = keep(&mut told.lock().unwrap(), f.clone());
                post(&inner, &told, When::Updated(seq)).await;
                if how == Socket::LosesAnswer {
                    return;
                }
                let ack = json!({"t": "ack", "id": f["id"], "seq": seq});
                ws.send(WsMessage::Text(ack.to_string())).await.unwrap();
            }
            _ => {}
        }
    }
}

async fn front(l: TcpListener, inner: String, told: Arc<Mutex<Told>>) {
    while let Ok((mut s, _)) = l.accept().await {
        let mut head = [0u8; 2048];
        let n = s.peek(&mut head).await.unwrap();
        let line = String::from_utf8_lossy(&head[..n])
            .lines()
            .next()
            .unwrap_or_default()
            .to_string();
        if line.contains("/ws?") {
            let at = {
                let mut told = told.lock().unwrap();
                told.opened += 1;
                told.opened - 1
            };
            tokio::spawn(doc_socket(s, at, inner.clone(), told.clone()));
            continue;
        }
        let refused = {
            let told = told.lock().unwrap();
            let read = told.refuses_reads_after_update && !told.updates.is_empty();
            if line.starts_with("POST ") {
                told.refuses_messages
            } else {
                read
            }
        };
        let taken = if line.starts_with("POST ") {
            let mut told = told.lock().unwrap();
            told.posts += 1;
            told.taken.take()
        } else {
            None
        };
        let refusal = match taken {
            Some(seq) => Some((
                "423 Locked",
                json!({"error": format!("held by #{seq}"), "tag": "Taken"}),
            )),
            None => refused.then(|| ("403 Forbidden", json!({"error": "not today"}))),
        };
        if let Some((status, body)) = refusal {
            let mut rest = [0u8; 65_536];
            let _ = s.read(&mut rest).await;
            let body = body.to_string();
            let answer = format!(
                "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = s.write_all(answer.as_bytes()).await;
            continue;
        }
        let inner = inner.clone();
        tokio::spawn(async move {
            let mut to = TcpStream::connect(inner.strip_prefix("http://").unwrap())
                .await
                .unwrap();
            let _ = tokio::io::copy_bidirectional(&mut s, &mut to).await;
        });
    }
}

async fn rig(sockets: &[Socket]) -> Rig {
    let [ash, wren] = ["ash", "wren"].map(Identity::generate);
    let key = kiwi_proto::crypto::new_channel_key();
    let members = json!([record(&ash, &key, &ash), record(&ash, &key, &wren)]);
    let envs = vec![
        sealed(&ash, &key, 1, &json!({})),
        sealed(
            &ash,
            &key,
            2,
            &json!({"kind": "event", "body": "", "ev": {"op": "doc.open", "thread": "main", "th": TH}}),
        ),
    ];
    let (inner, server) = relay_with(envs, members).await;
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let relay = format!("http://{}", l.local_addr().unwrap());
    let told = Arc::new(Mutex::new(Told {
        sockets: sockets.to_vec(),
        ..Told::default()
    }));
    let front = tokio::spawn(front(l, inner, told.clone()));
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("kiwi.db")).unwrap();
    let access = Access {
        relay,
        room: "ROOM".into(),
        owner_pk: ash.pk.clone(),
        epoch: 0,
        keys: json!({"0": key}).as_object().cloned().unwrap(),
        id: wren,
    };
    let mut session = Session::without_key_file("ch", dir.path().to_path_buf(), access);
    session.state(&store, 5_000).await.unwrap();
    Rig {
        session,
        store,
        key,
        told,
        servers: vec![server, front],
        _dir: dir,
    }
}

fn deletion() -> Value {
    json!({"op": "msg.delete", "seq": FIRST_SENT})
}

fn edit(words: &str) -> Value {
    json!({"op": "msg.edit", "seq": FIRST_SENT, "body": words})
}

fn changes() -> [(Value, LineEnd, Vec<String>); 2] {
    [
        (deletion(), LineEnd::Deleted, vec![]),
        (
            edit("new words"),
            LineEnd::Written,
            vec!["new words".into()],
        ),
    ]
}

impl Rig {
    fn event(&mut self, when: When, ev: Value) {
        let mut told = self.told.lock().unwrap();
        let seq = FIRST_SENT + 1 + told.events.len() as i64;
        let more = json!({"kind": "event", "body": "", "ev": ev});
        let event = sealed(&self.session.access.id, &self.key, seq, &more);
        told.events.push((when, event));
    }

    async fn send(&mut self, reply: bool) -> Result<(i64, LineEnd), String> {
        if reply {
            return self
                .session
                .reply_to(
                    &self.store,
                    1,
                    "the words",
                    "msg",
                    SendOptions::default(),
                    true,
                )
                .await
                .map(|p| (p.seq, p.line.unwrap()))
                .map_err(|e| e.text());
        }
        let at = DocPlace {
            key: "main".into(),
            th: TH.into(),
        };
        self.session
            .send_to_doc(&self.store, "the words", &at, SendOptions::default())
            .await
            .map(|s| (s.seq, s.line))
            .map_err(|e| e.text())
    }

    fn lines(&self) -> Vec<Block> {
        let doc = Doc::new();
        for f in &self.told.lock().unwrap().updates {
            let (iv, ct) = (f["iv"].as_str().unwrap(), f["ct"].as_str().unwrap());
            let opened = open_update(&self.key, "ROOM", TH, iv, ct).unwrap();
            apply_update(&doc, &opened.update);
        }
        blocks_of(&doc)
    }

    fn texts(&self) -> Vec<String> {
        self.lines().into_iter().map(|b| b.text).collect()
    }

    fn opened(&self) -> usize {
        self.told.lock().unwrap().opened
    }
}

impl Drop for Rig {
    fn drop(&mut self) {
        for s in &self.servers {
            s.abort();
        }
    }
}

#[tokio::test]
async fn a_message_the_relay_took_has_its_line_in_the_doc() {
    for reply in [false, true] {
        let mut r = rig(&[]).await;
        assert_eq!(r.send(reply).await, Ok((FIRST_SENT, LineEnd::Written)));
        let lines = r.lines();
        assert_eq!(lines.len(), 1);
        assert_eq!(
            (lines[0].text.as_str(), lines[0].posted, r.opened()),
            ("the words", true, 1)
        );
        r.session.look_again();
        let view = r.session.state(&r.store, 6_000).await.unwrap();
        let block = serde_json::to_value(view.messages.last().unwrap()).unwrap()["block"].clone();
        assert_eq!(block, json!({"th": TH, "id": lines[0].id}));
    }
}

#[tokio::test]
async fn a_refused_message_leaves_no_line_and_never_opens_the_doc() {
    for reply in [false, true] {
        let mut r = rig(&[]).await;
        r.told.lock().unwrap().refuses_messages = true;
        let why = r.send(reply).await.unwrap_err();
        assert!(why.contains("not today"), "{why}");
        assert_eq!((r.texts().len(), r.opened()), (0, 0));
    }
}

#[tokio::test]
async fn an_answer_somebody_held_and_nobody_gave_has_its_line_under_the_number_it_got() {
    let mut r = rig(&[]).await;
    r.told.lock().unwrap().taken = Some(90);
    assert_eq!(r.send(true).await, Ok((FIRST_SENT, LineEnd::Written)));
    assert_eq!(r.told.lock().unwrap().posts, 2);
    let lines = r.lines();
    assert_eq!(r.texts(), ["the words"]);
    r.session.look_again();
    let view = r.session.state(&r.store, 6_000).await.unwrap();
    let last = view.messages.last().unwrap();
    let block = serde_json::to_value(last).unwrap()["block"].clone();
    assert_eq!(
        (last.seq, block),
        (FIRST_SENT, json!({"th": TH, "id": lines[0].id}))
    );
}

#[tokio::test]
async fn a_line_that_failed_once_is_written_by_the_second_try() {
    for reply in [false, true] {
        let mut r = rig(&[Socket::Closes]).await;
        assert_eq!(r.send(reply).await, Ok((FIRST_SENT, LineEnd::Written)));
        assert_eq!((r.texts(), r.opened()), (vec!["the words".into()], 2));
    }
}

#[tokio::test]
async fn a_line_whose_answer_got_lost_is_not_written_twice() {
    let mut r = rig(&[Socket::LosesAnswer]).await;
    assert_eq!(r.send(false).await, Ok((FIRST_SENT, LineEnd::Written)));
    assert_eq!((r.texts(), r.opened()), (vec!["the words".into()], 2));
}

#[tokio::test]
async fn a_line_that_fails_twice_is_told_with_the_number_of_the_sent_message() {
    for reply in [false, true] {
        let mut r = rig(&[Socket::Closes, Socket::Closes]).await;
        let (seq, end) = r.send(reply).await.unwrap();
        assert_eq!((seq, r.opened()), (FIRST_SENT, 2));
        let said = end.notice().unwrap();
        assert!(said.starts_with("but the shared doc didn't confirm its line: "));
        assert!(said.contains("socket"), "{said}");
        assert!(r.texts().is_empty());
    }
}

#[tokio::test]
async fn a_message_deleted_before_its_line_is_written_gets_none() {
    for sockets in [vec![], vec![Socket::Closes]] {
        let on = sockets.len();
        let mut r = rig(&sockets).await;
        r.event(When::Opened(on), deletion());
        assert_eq!(r.send(false).await, Ok((FIRST_SENT, LineEnd::Deleted)));
        assert_eq!((r.texts().len(), r.opened()), (0, on + 1));
    }
}

#[tokio::test]
async fn a_message_edited_before_its_line_is_written_gets_the_new_words() {
    for sockets in [vec![], vec![Socket::Closes]] {
        let on = sockets.len();
        let mut r = rig(&sockets).await;
        r.event(When::Opened(on), edit("new words"));
        assert_eq!(r.send(false).await, Ok((FIRST_SENT, LineEnd::Written)));
        assert_eq!((r.texts(), r.opened()), (vec!["new words".into()], on + 1));
    }
}

#[tokio::test]
async fn a_change_between_two_tries_reaches_a_line_whose_answer_got_lost() {
    for (ev, end, left) in changes() {
        let mut r = rig(&[Socket::LosesAnswer]).await;
        r.event(When::Opened(1), ev);
        assert_eq!(r.send(false).await, Ok((FIRST_SENT, end)));
        assert_eq!((r.texts(), r.opened()), (left, 2));
    }
}

#[tokio::test]
async fn a_first_update_that_lands_after_the_second_try_read_the_doc_makes_no_second_line() {
    let mut r = rig(&[Socket::HoldsUpdate]).await;
    assert_eq!(r.send(false).await, Ok((FIRST_SENT, LineEnd::Written)));
    assert_eq!((r.texts(), r.opened()), (vec!["the words".into()], 2));
    assert_eq!(r.told.lock().unwrap().updates.len(), 2);
    for (ev, end, left) in changes() {
        let mut r = rig(&[Socket::HoldsUpdate]).await;
        r.event(When::Opened(1), ev);
        assert_eq!(r.send(false).await, Ok((FIRST_SENT, end)));
        assert_eq!((r.texts(), r.opened()), (left, 2));
    }
}

#[tokio::test]
async fn a_change_while_the_line_is_on_its_way_is_written_in_the_same_try() {
    for reply in [false, true] {
        for (ev, end, left) in changes() {
            let mut r = rig(&[]).await;
            r.event(When::Updated(1), ev);
            assert_eq!(r.send(reply).await, Ok((FIRST_SENT, end)));
            assert_eq!((r.texts(), r.opened()), (left, 1));
        }
    }
}

#[tokio::test]
async fn every_change_while_a_line_is_on_its_way_is_followed() {
    let mut r = rig(&[]).await;
    r.event(When::Updated(1), edit("new words"));
    r.event(When::Updated(2), edit("newer words"));
    assert_eq!(r.send(false).await, Ok((FIRST_SENT, LineEnd::Written)));
    assert_eq!((r.texts(), r.opened()), (vec!["newer words".into()], 1));
}

#[tokio::test]
async fn a_change_that_could_not_be_written_is_not_told_as_written() {
    let mut r = rig(&[Socket::Works, Socket::Closes]).await;
    r.event(When::Updated(1), edit("new words"));
    r.told.lock().unwrap().closes_from_update = Some(2);
    let (seq, end) = r.send(false).await.unwrap();
    assert_eq!((seq, r.opened()), (FIRST_SENT, 2));
    assert!(matches!(end, LineEnd::Unconfirmed(_)), "{end:?}");
}

#[tokio::test]
async fn an_edit_to_the_words_the_line_already_has_changes_nothing() {
    let mut r = rig(&[Socket::LosesAnswer]).await;
    r.event(When::Opened(1), edit("the words"));
    assert_eq!(r.send(false).await, Ok((FIRST_SENT, LineEnd::Written)));
    assert_eq!((r.texts(), r.opened()), (vec!["the words".into()], 2));
    assert_eq!(r.told.lock().unwrap().updates.len(), 1);
}

#[tokio::test]
async fn a_written_line_stays_written_when_the_look_after_it_fails() {
    let mut r = rig(&[]).await;
    r.told.lock().unwrap().refuses_reads_after_update = true;
    assert_eq!(r.send(false).await, Ok((FIRST_SENT, LineEnd::Written)));
    assert_eq!((r.texts(), r.opened()), (vec!["the words".into()], 1));
}

#[tokio::test]
async fn a_relay_that_never_answers_holds_a_message_no_longer_than_two_tries() {
    for how in [Socket::SilentAtOpening, Socket::SilentOnUpdate] {
        let mut r = rig(&[how, how]).await;
        let told = r.told.clone();
        let clock = async {
            for n in 1..=2 {
                while told.lock().unwrap().silent < n {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                tokio::time::pause();
                tokio::time::advance(DOC_WAIT).await;
                tokio::time::resume();
            }
        };
        let ((sent, ()), took) = {
            let began = std::time::Instant::now();
            (tokio::join!(r.send(false), clock), began.elapsed())
        };
        let why = LineEnd::Unconfirmed("it took over 15 s".into());
        assert_eq!((sent, r.opened()), (Ok((FIRST_SENT, why)), 2), "{how:?}");
        assert!(took < DOC_WAIT, "{took:?}");
    }
}
