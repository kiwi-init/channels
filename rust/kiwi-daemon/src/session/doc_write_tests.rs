use super::doc_write::DocPlace;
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
}

#[derive(Default)]
struct Told {
    refuses_messages: bool,
    sockets: Vec<Socket>,
    on_socket: Vec<(usize, Value)>,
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

async fn doc_socket(
    s: TcpStream,
    how: Socket,
    told: Arc<Mutex<Told>>,
    before_ready: Option<(String, Value)>,
) {
    let pick = |_: &Request, mut res: Response| {
        res.headers_mut().insert(
            "Sec-WebSocket-Protocol",
            HeaderValue::from_static(WS_PROTOCOL),
        );
        Ok(res)
    };
    let mut ws = tokio_tungstenite::accept_hdr_async(s, pick).await.unwrap();
    while let Some(Ok(WsMessage::Text(t))) = ws.next().await {
        let f: Value = serde_json::from_str(&t).unwrap();
        match f["t"].as_str() {
            Some("doc.sub") => {
                if how == Socket::Closes {
                    return;
                }
                if let Some((inner, event)) = &before_ready {
                    let body = event.to_string();
                    http(
                        inner,
                        format!("POST /v1/rooms/ROOM/messages HTTP/1.1\r\ncontent-length: {}\r\n\r\n{body}", body.len()),
                    )
                    .await;
                }
                let updates = told.lock().unwrap().updates.clone();
                let head = updates.len();
                let frames = updates
                    .into_iter()
                    .chain([json!({"t": "doc.ready", "th": TH, "head": head})]);
                for frame in frames {
                    ws.send(WsMessage::Text(frame.to_string())).await.unwrap();
                }
            }
            Some("doc") => {
                let seq = {
                    let mut told = told.lock().unwrap();
                    let seq = told.updates.len() + 1;
                    let mut kept = f.clone();
                    kept["dseq"] = json!(seq);
                    told.updates.push(kept);
                    seq
                };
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
            let (how, event) = {
                let mut told = told.lock().unwrap();
                let at = told.opened;
                told.opened += 1;
                let event = told
                    .on_socket
                    .iter()
                    .find(|(on, _)| *on == at)
                    .map(|(_, event)| (inner.clone(), event.clone()));
                (
                    told.sockets.get(at).copied().unwrap_or(Socket::Works),
                    event,
                )
            };
            tokio::spawn(doc_socket(s, how, told.clone(), event));
            continue;
        }
        if line.starts_with("POST ") && told.lock().unwrap().refuses_messages {
            let mut rest = [0u8; 65_536];
            let _ = s.read(&mut rest).await;
            let body = json!({"error": "not today"}).to_string();
            let answer = format!(
                "HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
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

impl Rig {
    fn on_socket(&mut self, at: usize, ev: Value) {
        let seq = FIRST_SENT + 1 + at as i64;
        let event = sealed(
            &self.session.access.id,
            &self.key,
            seq,
            &json!({"kind": "event", "body": "", "ev": ev}),
        );
        self.told.lock().unwrap().on_socket.push((at, event));
    }

    async fn send(&mut self, reply: bool) -> Result<(i64, Option<String>), String> {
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
                .map(|p| (p.seq, p.no_line))
                .map_err(|e| e.text());
        }
        let at = DocPlace {
            key: "main".into(),
            th: TH.into(),
        };
        self.session
            .send_to_doc(&self.store, "the words", &at, SendOptions::default())
            .await
            .map(|s| (s.seq, s.no_line))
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
        assert_eq!(r.send(reply).await, Ok((FIRST_SENT, None)));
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
async fn a_line_that_failed_once_is_written_by_the_second_try() {
    for reply in [false, true] {
        let mut r = rig(&[Socket::Closes]).await;
        assert_eq!(r.send(reply).await, Ok((FIRST_SENT, None)));
        assert_eq!((r.texts(), r.opened()), (vec!["the words".into()], 2));
    }
}

#[tokio::test]
async fn a_line_whose_answer_got_lost_is_not_written_twice() {
    let mut r = rig(&[Socket::LosesAnswer]).await;
    assert_eq!(r.send(false).await, Ok((FIRST_SENT, None)));
    assert_eq!((r.texts(), r.opened()), (vec!["the words".into()], 2));
}

#[tokio::test]
async fn a_line_that_fails_twice_is_told_with_the_number_of_the_sent_message() {
    for reply in [false, true] {
        let mut r = rig(&[Socket::Closes, Socket::Closes]).await;
        let (seq, why) = r.send(reply).await.unwrap();
        assert_eq!((seq, r.opened()), (FIRST_SENT, 2));
        assert!(why.unwrap().contains("socket"));
        assert!(r.texts().is_empty());
    }
}

#[tokio::test]
async fn a_message_deleted_before_its_line_is_written_gets_none() {
    for sockets in [vec![], vec![Socket::Closes]] {
        let on = sockets.len();
        let mut r = rig(&sockets).await;
        r.on_socket(on, json!({"op": "msg.delete", "seq": FIRST_SENT}));
        assert_eq!(r.send(false).await, Ok((FIRST_SENT, None)));
        assert_eq!((r.texts().len(), r.opened()), (0, on + 1));
    }
}

#[tokio::test]
async fn a_message_edited_before_its_line_is_written_gets_the_new_words() {
    for sockets in [vec![], vec![Socket::Closes]] {
        let on = sockets.len();
        let mut r = rig(&sockets).await;
        r.on_socket(
            on,
            json!({"op": "msg.edit", "seq": FIRST_SENT, "body": "new words"}),
        );
        assert_eq!(r.send(false).await, Ok((FIRST_SENT, None)));
        assert_eq!((r.texts(), r.opened()), (vec!["new words".into()], on + 1));
    }
}

#[tokio::test]
async fn a_change_between_two_tries_reaches_a_line_whose_answer_got_lost() {
    for (ev, left) in [
        (json!({"op": "msg.delete", "seq": FIRST_SENT}), vec![]),
        (
            json!({"op": "msg.edit", "seq": FIRST_SENT, "body": "new words"}),
            vec!["new words".to_string()],
        ),
    ] {
        let mut r = rig(&[Socket::LosesAnswer]).await;
        r.on_socket(1, ev);
        assert_eq!(r.send(false).await, Ok((FIRST_SENT, None)));
        assert_eq!((r.texts(), r.opened()), (left, 2));
    }
}
