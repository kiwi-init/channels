//! A seat writing its line into a thread's shared doc: src/agent/docs.ts (docPlaceOf,
//! addressed) and SessionMessaging.sendToDoc. The doc is read and
//! written over a socket of its own for the one write (docs.ts inThreadDoc): subscribe,
//! wait for `doc.ready`, change the doc, send the change signed and sealed
//! (kiwi_proto::doc::seal_update), wait for the relay's ack, unsubscribe.

use super::send::SendError;
use super::state::Session;
use super::where_is::Whereabouts;
use crate::relay::WS_PROTOCOL;
use crate::store::Store;
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use kiwi_core::ChannelState;
use kiwi_core::agent_state::EVERYONE;
use kiwi_core::room_rules::is_person;
use kiwi_core::send::SendOptions;
use kiwi_core::state::rooms::{find_room, open_to_all};
use kiwi_core::state::types::Place;
use kiwi_core::wire::GENERAL_ROOM;
use kiwi_proto::doc::yrs::{Doc, ReadTxn, Snapshot, Transact};
use kiwi_proto::doc::{
    BlockKind, apply_update, blocks_of, mark_posted, new_block, open_update, seal_update,
};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

/// docs.ts DOC_WAIT_MS.
pub const DOC_WAIT: Duration = Duration::from_millis(15_000);
/// protocol.ts MAX_CT_LENGTH: the most a sealed doc update may be.
const MAX_CT_LENGTH: usize = 512 * 1024;

/// docs.ts DocPlace: the thread's doc key (`main`, `task:N`) and its doc id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocPlace {
    pub key: String,
    pub th: String,
}

fn place_key(p: &Place) -> String {
    match p {
        Place::Main => "main".into(),
        Place::Task { task } => format!("task:{task}"),
        Place::Dm { with } => format!("dm:{}~{}", with[0], with[1]),
    }
}

fn is_general(room: Option<&str>) -> bool {
    room.map(|r| r.trim().trim_start_matches('#'))
        .is_none_or(|r| r.is_empty() || r.eq_ignore_ascii_case(GENERAL_ROOM))
}

fn landing(
    task: Option<i64>,
    dm: bool,
    room: Option<&str>,
    parent: Option<&Whereabouts>,
) -> (Place, bool) {
    let place = match (parent, task) {
        (Some(p), _) => p.place.clone(),
        (None, Some(task)) => Place::Task { task },
        (None, None) => Place::Main,
    };
    let room = parent.and_then(|p| p.lands.as_deref()).or(room);
    let general = !dm && place == Place::Main && is_general(room);
    (place, general)
}

pub fn goes_to_general(
    task: Option<i64>,
    dm: bool,
    room: Option<&str>,
    parent: Option<&Whereabouts>,
) -> bool {
    landing(task, dm, room, parent).1
}

/// docs.ts docPlaceOf: the doc a message to this destination also goes into, if its
/// thread has one. Direct messages and rooms other than `#general` have none.
pub fn doc_place_of(
    state: &ChannelState,
    task: Option<i64>,
    dm: bool,
    room: Option<&str>,
    parent: Option<&Whereabouts>,
) -> Option<DocPlace> {
    let (place, general) = landing(task, dm, room, parent);
    if dm || !(general || matches!(place, Place::Task { .. })) {
        return None;
    }
    let open = |room: Option<&str>| {
        is_general(room)
            || room
                .and_then(|r| find_room(state, r.trim().trim_start_matches('#')))
                .is_some_and(|known| open_to_all(state, &known.id))
    };
    if !open(room) || !open(parent.and_then(|p| p.lands.as_deref())) {
        return None;
    }
    let key = place_key(&place);
    let th = state.docs.get(&key)?.clone();
    Some(DocPlace { key, th })
}

/// docs.ts addressed: the line with an `@name` for each addressee its text doesn't
/// already mention.
pub fn addressed(text: &str, to: Option<&[String]>) -> String {
    let said = kiwi_core::changes::mentions_of(text);
    let named: Vec<String> = to
        .unwrap_or(&[])
        .iter()
        .filter(|n| {
            let l = n.to_lowercase();
            !EVERYONE.contains(&l.as_str()) && !n.starts_with("role:") && !said.contains(&l)
        })
        .map(|n| format!("@{n}"))
        .collect();
    if named.is_empty() {
        text.into()
    } else {
        format!("{} {text}", named.join(" "))
    }
}

/// docs.ts docPlaceOfMessage: the doc a message's line is in, from its block's doc id (the
/// docs listed in the state) or else from where the message went. A direct message's doc
/// can't be opened by agents: None.
pub fn doc_place_of_message(state: &ChannelState, seq: i64, th: &str) -> Option<DocPlace> {
    if let Some((key, _)) = state.docs.iter().find(|(_, id)| id.as_str() == th) {
        return Some(DocPlace {
            key: key.clone(),
            th: th.into(),
        });
    }
    let key = match state.place_of.get(&seq).cloned().unwrap_or(Place::Main) {
        Place::Dm { .. } => return None,
        Place::Main => match state.room_of.get(&seq).map(String::as_str) {
            None | Some(GENERAL_ROOM) => "main".to_string(),
            Some(room) => format!("room:{room}"),
        },
        p => place_key(&p),
    };
    Some(DocPlace { key, th: th.into() })
}

/// blocks.ts mediaOfBlock: the images and files attached in block `id`, as a message's
/// `imgs` and `files` carry them. A torn or malformed attachment is left out.
pub fn media_of_block(doc: &Doc, id: &str) -> (Vec<Value>, Vec<Value>) {
    use kiwi_proto::doc::yrs::types::xml::{XmlElementRef, XmlOut};
    use kiwi_proto::doc::yrs::{Xml, XmlFragment};
    fn attr<T: ReadTxn>(el: &XmlElementRef, txn: &T, name: &str) -> Option<String> {
        el.get_attribute(txn, name).map(|v| v.to_string(txn))
    }
    fn walk<T: ReadTxn>(node: &XmlOut, txn: &T, imgs: &mut Vec<Value>, files: &mut Vec<Value>) {
        let XmlOut::Element(el) = node else {
            return;
        };
        let tag = el.tag().as_ref().to_string();
        if tag != "image" && tag != "file" {
            for c in el.children(txn) {
                walk(&c, txn, imgs, files);
            }
            return;
        }
        let (Some(name), Some(mime)) = (attr(el, txn, "name"), attr(el, txn, "mime")) else {
            return;
        };
        let size = attr(el, txn, "size").and_then(|s| s.trim().parse::<f64>().ok());
        let Some(size) = size.filter(|n| n.is_finite() && *n >= 0.0 && n.fract() == 0.0) else {
            return;
        };
        if tag == "image" {
            let (Some(rid), Some(key)) = (attr(el, txn, "id"), attr(el, txn, "key")) else {
                return;
            };
            if !mime.starts_with("image/") || rid.is_empty() || key.is_empty() {
                return;
            }
            let mut img = json!({ "name": name, "mime": mime, "ref": { "id": rid, "key": key, "size": size as i64 } });
            let side = |k: &str| {
                attr(el, txn, k)
                    .and_then(|s| s.parse::<u32>().ok())
                    .filter(|n| (1..=crate::cmds::picture_size::MAX_SIDE).contains(n))
            };
            if let (Some(width), Some(height)) = (side("width"), side("height")) {
                img["width"] = width.into();
                img["height"] = height.into();
            }
            imgs.push(img);
        } else {
            let Some(pieces) = attr(el, txn, "pieces")
                .and_then(|p| serde_json::from_str::<Value>(&p).ok())
                .filter(Value::is_array)
            else {
                return;
            };
            files
                .push(json!({ "name": name, "mime": mime, "size": size as i64, "pieces": pieces }));
        }
    }
    let frag = doc.get_or_insert_xml_fragment("thread");
    let txn = doc.transact();
    let mut imgs = Vec::new();
    let mut files = Vec::new();
    let block = frag.children(&txn).find(|n| match n {
        XmlOut::Element(el) => {
            el.tag().as_ref() == "block" && attr(el, &txn, "id").as_deref() == Some(id)
        }
        _ => false,
    });
    if let Some(b) = block {
        walk(&b, &txn, &mut imgs, &mut files);
    }
    (imgs, files)
}

/// blocks.ts removeBlock: block `id` out of the thread.
pub fn remove_block(doc: &Doc, id: &str) -> bool {
    use kiwi_proto::doc::yrs::types::xml::XmlOut;
    use kiwi_proto::doc::yrs::{Xml, XmlFragment};
    let frag = doc.get_or_insert_xml_fragment("thread");
    let mut txn = doc.transact_mut();
    let at = frag.children(&txn).position(|n| match n {
        XmlOut::Element(el) => {
            el.tag().as_ref() == "block"
                && el
                    .get_attribute(&txn, "id")
                    .map(|v| v.to_string(&txn))
                    .as_deref()
                    == Some(id)
        }
        _ => false,
    });
    match at {
        Some(i) => {
            frag.remove_range(&mut txn, i as u32, 1);
            true
        }
        None => false,
    }
}

fn new_doc_id() -> String {
    let mut b = [0u8; 16];
    let _ = getrandom::getrandom(&mut b);
    kiwi_proto::b64::b64url(&b)
}

fn rejected(t: impl Into<String>) -> SendError {
    SendError::Rejected(t.into())
}

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

struct OpenDoc {
    doc: Doc,
    before: Snapshot,
    th: String,
    tx: SplitSink<Socket, WsMessage>,
    rx: SplitStream<Socket>,
}

impl OpenDoc {
    async fn close(mut self) {
        let unsub = json!({"t": "doc.unsub", "th": self.th}).to_string();
        let _ = self.tx.send(WsMessage::Text(unsub)).await;
        let _ = self.tx.close().await;
    }
}

pub(super) struct DocLine {
    id: String,
    at: DocPlace,
    text: String,
    kind: BlockKind,
}

impl DocLine {
    pub(super) fn new(at: DocPlace, text: &str, agent: bool) -> Self {
        Self {
            id: new_doc_id(),
            at,
            text: text.into(),
            kind: if agent {
                BlockKind::Agent
            } else {
                BlockKind::Text
            },
        }
    }

    pub(super) fn block(&self) -> Value {
        json!({"th": self.at.th, "id": self.id})
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Words {
    AsSent,
    Edited(String),
    Deleted,
}

fn put_line(doc: &Doc, line: &DocLine, author: &str, words: &Words) {
    let there = blocks_of(doc).into_iter().find(|b| b.id == line.id);
    let text = match words {
        Words::AsSent if there.is_some() => return,
        Words::AsSent => &line.text,
        Words::Edited(text) if there.is_some_and(|b| b.text == *text) => return,
        Words::Edited(text) => {
            remove_block(doc, &line.id);
            text
        }
        Words::Deleted => {
            remove_block(doc, &line.id);
            return;
        }
    };
    let now = crate::store::now_ms() as u64;
    new_block(doc, &line.id, line.kind, author, text, now);
    mark_posted(doc, &line.id);
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LineEnd {
    Written,
    Deleted,
    Unconfirmed(String),
}

impl LineEnd {
    pub fn notice(&self) -> Option<String> {
        match self {
            Self::Written | Self::Deleted => None,
            Self::Unconfirmed(why) => {
                Some(format!("but the shared doc didn't confirm its line: {why}"))
            }
        }
    }
}

#[derive(Debug)]
pub struct SentToDoc {
    pub seq: i64,
    pub line: LineEnd,
}

#[derive(Default)]
struct LineSoFar {
    unanswered: Option<Vec<u8>>,
    end: Option<LineEnd>,
}

async fn within_doc_wait<T>(work: impl Future<Output = Result<T, String>>) -> Result<T, String> {
    tokio::time::timeout(DOC_WAIT, work)
        .await
        .unwrap_or_else(|_| Err(format!("it took over {} s", DOC_WAIT.as_secs())))
}

impl Session {
    /// docs.ts inThreadDoc: open thread doc `at` on a socket of its own, run `work` on it
    /// once it has caught up, and send what `work` changed. Err is the reason, in words.
    pub async fn in_thread_doc<T>(
        &mut self,
        since: i64,
        at: &DocPlace,
        work: impl FnOnce(&Doc) -> T,
    ) -> Result<T, String> {
        within_doc_wait(async {
            let mut open = self.open_doc(since, at).await?;
            let out = work(&open.doc);
            self.save_doc(&mut open, &mut None).await?;
            open.close().await;
            Ok(out)
        })
        .await
    }

    async fn open_doc(&mut self, since: i64, at: &DocPlace) -> Result<OpenDoc, String> {
        crate::relay::tls_provider();
        let query = kiwi_core::wire::speaking_query(&format!("since={}", since.max(0)));
        let token = kiwi_proto::auth::sign_request(
            &self.access.id,
            &self.access.room,
            "GET",
            &format!("/ws?{query}"),
            "",
            crate::store::now_ms() as u64,
        )
        .ok_or("couldn't sign the request")?;
        let url = crate::keys::room_url(&self.access.relay, &self.access.room, &query);
        let mut req = url.into_client_request().map_err(|e| e.to_string())?;
        let protocols = format!("{WS_PROTOCOL}, {token}");
        if let Ok(v) = HeaderValue::from_str(&protocols) {
            req.headers_mut().insert("Sec-WebSocket-Protocol", v);
        }
        let (ws, _) = tokio_tungstenite::connect_async(req)
            .await
            .map_err(|e| format!("the channel's socket failed: {e}"))?;
        let (mut tx, mut rx) = ws.split();
        let th = at.th.clone();
        let room = self.access.room.clone();
        let sub = json!({"t": "doc.sub", "th": th, "since": 0}).to_string();
        tx.send(WsMessage::Text(sub))
            .await
            .map_err(|e| format!("the channel's socket failed: {e}"))?;
        let doc = Doc::new();
        // Read until the doc has caught up.
        loop {
            let frame = rx.next().await;
            let Some(Ok(WsMessage::Text(t))) = frame else {
                match frame {
                    None | Some(Err(_)) | Some(Ok(WsMessage::Close(_))) => {
                        return Err("the channel's socket closed".into());
                    }
                    _ => continue,
                }
            };
            let Ok(f) = serde_json::from_str::<Value>(&t) else {
                continue;
            };
            let kind = f.get("t").and_then(Value::as_str);
            if kind == Some("err") && f.get("th").and_then(Value::as_str) == Some(&th) {
                let why = f.get("error").and_then(Value::as_str).unwrap_or_default();
                return Err(format!("the relay refused the thread's doc: {why}"));
            }
            if f.get("th").and_then(Value::as_str) != Some(&th) {
                continue;
            }
            match kind {
                Some("doc.ready") => break,
                Some("doc") => {
                    let e = f
                        .get("e")
                        .and_then(Value::as_i64)
                        .unwrap_or(self.access.epoch);
                    if self.access.key(e).is_none() {
                        let _ = self.access.refresh_keys(crate::store::now_ms()).await;
                    }
                    let Some(key) = self.access.key(e).map(str::to_string) else {
                        continue;
                    };
                    let (iv, ct) = (
                        f.get("iv").and_then(Value::as_str).unwrap_or_default(),
                        f.get("ct").and_then(Value::as_str).unwrap_or_default(),
                    );
                    if let Some(u) = open_update(&key, &room, &th, iv, ct) {
                        apply_update(&doc, &u.update);
                    }
                }
                _ => {}
            }
        }
        let before = doc.transact().snapshot();
        Ok(OpenDoc {
            doc,
            before,
            th,
            tx,
            rx,
        })
    }

    async fn save_doc(
        &mut self,
        open: &mut OpenDoc,
        unanswered: &mut Option<Vec<u8>>,
    ) -> Result<(), String> {
        let OpenDoc {
            doc,
            before,
            th,
            tx,
            rx,
        } = open;
        let room = self.access.room.clone();
        let update = doc.transact().encode_state_as_update_v1(&before.state_map);
        let changed = doc.transact().snapshot() != *before;
        if changed {
            let mut e = self.access.epoch;
            if self.access.key(e).is_none() {
                let _ = self.access.refresh_keys(crate::store::now_ms()).await;
                e = self.access.epoch;
            }
            let key = self
                .access
                .key(e)
                .ok_or_else(|| format!("no key for epoch {e}"))?
                .to_string();
            let sealed = seal_update(&key, &room, th, &self.access.id, &update)
                .ok_or("the doc update couldn't be sealed")?;
            if sealed.ct.len() > MAX_CT_LENGTH {
                return Err("the line is too big for the shared doc".into());
            }
            let id = new_doc_id();
            let frame =
                json!({"t": "doc", "id": id, "th": th, "iv": sealed.iv, "ct": sealed.ct, "e": e});
            *unanswered = Some(update);
            tx.send(WsMessage::Text(frame.to_string()))
                .await
                .map_err(|e| format!("the channel's socket failed: {e}"))?;
            loop {
                let frame = rx.next().await;
                let Some(Ok(WsMessage::Text(t))) = frame else {
                    match frame {
                        None | Some(Err(_)) | Some(Ok(WsMessage::Close(_))) => {
                            return Err("the channel's socket closed".into());
                        }
                        _ => continue,
                    }
                };
                let Ok(f) = serde_json::from_str::<Value>(&t) else {
                    continue;
                };
                let mine = f.get("id").and_then(Value::as_str) == Some(id.as_str());
                match f.get("t").and_then(Value::as_str) {
                    Some("ack") if mine => break,
                    Some("err") if mine => {
                        let why = f.get("error").and_then(Value::as_str).unwrap_or("refused");
                        return Err(format!("the relay refused the doc update: {why}"));
                    }
                    _ => {}
                }
            }
            *before = doc.transact().snapshot();
            *unanswered = None;
        }
        Ok(())
    }

    pub(super) async fn line_of(
        &mut self,
        store: &Store,
        since: i64,
        line: &DocLine,
        seq: i64,
    ) -> LineEnd {
        let mut so_far = LineSoFar::default();
        let mut why = String::new();
        for _ in 0..2 {
            let tried =
                within_doc_wait(self.write_line(store, since, line, seq, &mut so_far)).await;
            if let Some(end) = so_far.end.take() {
                return end;
            }
            why = tried.err().unwrap_or_default();
        }
        LineEnd::Unconfirmed(why)
    }

    async fn write_line(
        &mut self,
        store: &Store,
        since: i64,
        line: &DocLine,
        seq: i64,
        so_far: &mut LineSoFar,
    ) -> Result<(), String> {
        let mut open = self.open_doc(since, &line.at).await?;
        if let Some(update) = &so_far.unanswered {
            apply_update(&open.doc, update);
        }
        let mut words = self.words_now(store, seq).await?;
        loop {
            put_line(&open.doc, line, self.me(), &words);
            self.save_doc(&mut open, &mut so_far.unanswered).await?;
            so_far.end = Some(match words {
                Words::AsSent | Words::Edited(_) => LineEnd::Written,
                Words::Deleted => LineEnd::Deleted,
            });
            let now = self.words_now(store, seq).await?;
            if now == words {
                break;
            }
            so_far.end = None;
            words = now;
        }
        open.close().await;
        Ok(())
    }

    async fn words_now(&mut self, store: &Store, seq: i64) -> Result<Words, String> {
        self.look_again();
        let state = self
            .state(store, crate::store::now_ms())
            .await
            .map_err(|e| e.text())?
            .state;
        if state.deleted.contains_key(&seq) {
            return Ok(Words::Deleted);
        }
        Ok(state
            .edits
            .get(&seq)
            .map_or(Words::AsSent, |e| Words::Edited(e.body.clone())))
    }

    /// The message goes out first, naming its line (addressed with `@name`s unless it is a
    /// reply). The line goes into the thread's doc only once the relay has the message, so a
    /// refused message leaves none behind.
    pub async fn send_to_doc(
        &mut self,
        store: &Store,
        text: &str,
        at: &DocPlace,
        opts: SendOptions,
    ) -> Result<SentToDoc, SendError> {
        if opts.direct.is_some() || opts.dm {
            return Err(rejected(
                "a direct message never goes into a shared doc: nothing was sent",
            ));
        }
        self.may_post_in(store, at, opts.clone()).await?;
        let state = self.state(store, crate::store::now_ms()).await?.state;
        let me = self.me().to_string();
        let body = if opts.re.as_ref().is_some_and(|r| !r.is_empty()) {
            text.to_string()
        } else {
            addressed(text, opts.to.as_deref())
        };
        let agent = !state.members.get(&me).is_some_and(is_person);
        let line = DocLine::new(at.clone(), &body, agent);
        let mut sending = opts;
        sending.block = Some(line.block());
        let seq = self.post_msg(store, &body, sending).await?;
        let line = self.line_of(store, state.head, &line, seq).await;
        Ok(SentToDoc { seq, line })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_picture_in_a_doc_keeps_its_size_and_a_size_that_cannot_be_one_is_left_out() {
        use kiwi_proto::doc::yrs::types::xml::XmlElementPrelim;
        use kiwi_proto::doc::yrs::{Xml, XmlFragment};
        let doc = Doc::new();
        let frag = doc.get_or_insert_xml_fragment("thread");
        let mut txn = doc.transact_mut();
        let block = frag.insert(&mut txn, 0, XmlElementPrelim::empty("block"));
        block.insert_attribute(&mut txn, "id", "b1");
        for (i, (width, height)) in [("1200", "750"), ("0", "750"), ("1200", "65536"), ("x", "1")]
            .into_iter()
            .enumerate()
        {
            let img = block.insert(&mut txn, i as u32, XmlElementPrelim::empty("image"));
            for (k, v) in [
                ("name", "a.png"),
                ("mime", "image/png"),
                ("size", "10"),
                ("id", "i"),
                ("key", "k"),
                ("width", width),
                ("height", height),
            ] {
                img.insert_attribute(&mut txn, k, v);
            }
        }
        drop(txn);
        let plain = json!({ "name": "a.png", "mime": "image/png", "ref": { "id": "i", "key": "k", "size": 10 } });
        let mut sized = plain.clone();
        sized["width"] = 1200.into();
        sized["height"] = 750.into();
        assert_eq!(
            media_of_block(&doc, "b1").0,
            [sized, plain.clone(), plain.clone(), plain]
        );
    }

    #[test]
    fn addressed_adds_names_not_yet_said() {
        assert_eq!(addressed("hi", Some(&["ash".into()])), "@ash hi");
        assert_eq!(addressed("hi @ash", Some(&["ash".into()])), "hi @ash");
        assert_eq!(
            addressed("hi", Some(&["all".into(), "role:lead".into()])),
            "hi"
        );
        assert_eq!(addressed("hi", None), "hi");
    }

    #[test]
    fn direct_messages_and_other_rooms_have_no_doc() {
        let mut s = ChannelState::default();
        s.docs.insert("main".into(), "th1".into());
        s.docs.insert("task:3".into(), "th3".into());
        assert_eq!(
            doc_place_of(&s, None, false, None, None),
            Some(DocPlace {
                key: "main".into(),
                th: "th1".into()
            })
        );
        assert_eq!(
            doc_place_of(&s, Some(3), false, None, None),
            Some(DocPlace {
                key: "task:3".into(),
                th: "th3".into()
            })
        );
        assert_eq!(doc_place_of(&s, None, true, None, None), None);
        assert_eq!(doc_place_of(&s, None, false, Some("ops"), None), None);
        assert_eq!(doc_place_of(&s, Some(9), false, None, None), None);
    }

    #[test]
    fn a_reply_has_a_doc_only_where_its_message_is_and_everyone_is_sent_it() {
        let mut s = ChannelState::default();
        s.docs.insert("main".into(), "th1".into());
        s.docs.insert("task:3".into(), "th3".into());
        let doc = |s: &ChannelState, place: Place, lands: Option<&str>, named: Option<&str>| {
            let parent = Whereabouts {
                room: None,
                lands: lands.map(str::to_owned),
                place,
                start: 12,
                kept: true,
                agrees: true,
            };
            doc_place_of(s, None, false, named, Some(&parent)).map(|d| d.key)
        };
        let main = || Place::Main;
        let task = || Place::Task { task: 3 };
        let with = ["jow".to_owned(), "lead".to_owned()];
        for room in [
            json!({"id": "r1", "name": "design", "createdBy": "jow", "at": 0}),
            json!({"id": "hut00001", "name": "hut", "createdBy": "jow", "at": 0,
                "members": [{"name": "jow", "pk": "pk-jow"}]}),
        ] {
            let room: kiwi_core::state::types::Room = serde_json::from_value(room).unwrap();
            s.rooms.insert(room.id.clone(), room);
        }
        assert_eq!(
            doc(&s, main(), Some("general"), None).as_deref(),
            Some("main")
        );
        assert_eq!(doc(&s, main(), None, None).as_deref(), Some("main"));
        assert_eq!(doc(&s, main(), Some("r1"), None), None);
        assert_eq!(doc(&s, main(), None, Some("r1")), None);
        assert_eq!(doc(&s, Place::Dm { with }, Some("general"), None), None);
        for (lands, named, open) in [
            (None, None, true),
            (Some("r1"), None, true),
            (None, Some("#general"), true),
            (None, Some("design"), true),
            (Some("hut00001"), None, false),
            (None, Some("#Hut"), false),
            (None, Some("nowhere"), false),
        ] {
            let at = doc(&s, task(), lands, named);
            assert_eq!(at.is_some(), open, "{lands:?} {named:?}");
        }
    }

    #[test]
    fn a_written_block_is_posted_by_its_author() {
        let doc = Doc::new();
        new_block(&doc, "b1", BlockKind::Agent, "ash", "hello\nthere", 5);
        assert!(mark_posted(&doc, "b1"));
        let blocks = kiwi_proto::doc::blocks_of(&doc);
        assert_eq!(blocks.len(), 1);
        assert_eq!(blocks[0].author, "ash");
        assert!(blocks[0].posted);
        assert!(remove_block(&doc, "b1"));
        assert!(kiwi_proto::doc::blocks_of(&doc).is_empty());
        assert!(!remove_block(&doc, "b1"));
    }
}
