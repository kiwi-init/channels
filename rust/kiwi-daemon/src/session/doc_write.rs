//! A seat writing its line into a thread's shared doc: src/agent/docs.ts (docPlaceOf,
//! addressed, writeBlock, dropBlock) and SessionMessaging.sendToDoc. The doc is read and
//! written over a socket of its own for the one write (docs.ts inThreadDoc): subscribe,
//! wait for `doc.ready`, change the doc, send the change signed and sealed
//! (kiwi_proto::doc::seal_update), wait for the relay's ack, unsubscribe.

use super::send::SendError;
use super::state::Session;
use crate::relay::WS_PROTOCOL;
use crate::store::Store;
use futures_util::{SinkExt, StreamExt};
use kiwi_core::ChannelState;
use kiwi_core::agent_state::EVERYONE;
use kiwi_core::room_rules::is_person;
use kiwi_core::send::SendOptions;
use kiwi_core::state::rooms::{find_room, open_to_all};
use kiwi_core::state::types::Place;
use kiwi_core::wire::GENERAL_ROOM;
use kiwi_proto::doc::yrs::{Doc, ReadTxn, StateVector, Transact};
use kiwi_proto::doc::{BlockKind, apply_update, mark_posted, new_block, open_update, seal_update};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;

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

/// docs.ts docPlaceOf: the doc a message to this destination also goes into, if its
/// thread has one. Direct messages and rooms other than `#general` have none, and a
/// task's doc takes only what everyone in the channel is sent.
pub fn doc_place_of(
    state: &ChannelState,
    task: Option<i64>,
    dm: bool,
    room: Option<&str>,
    re: Option<i64>,
) -> Option<DocPlace> {
    if dm {
        return None;
    }
    let place = match re {
        None => match task {
            None => Place::Main,
            Some(t) => Place::Task { task: t },
        },
        Some(seq) => {
            if !state.place_of.contains_key(&seq) && !state.room_of.contains_key(&seq) {
                return None;
            }
            let p = state.place_of.get(&seq).cloned().unwrap_or(Place::Main);
            if matches!(p, Place::Dm { .. }) {
                return None;
            }
            let room_of = state
                .room_of
                .get(&seq)
                .map(String::as_str)
                .unwrap_or(GENERAL_ROOM);
            if matches!(p, Place::Main) && room_of != GENERAL_ROOM {
                return None;
            }
            p
        }
    };
    let asked = match room.map(|r| r.trim().trim_start_matches('#')) {
        None | Some("") => GENERAL_ROOM,
        Some(r) if r.eq_ignore_ascii_case("general") => GENERAL_ROOM,
        Some(r) => find_room(state, r).map_or(r, |known| known.id.as_str()),
    };
    if matches!(place, Place::Main) && asked != GENERAL_ROOM {
        return None;
    }
    let parent = re
        .and_then(|seq| state.room_of.get(&seq))
        .map_or(GENERAL_ROOM, String::as_str);
    if !open_to_all(state, asked) || !open_to_all(state, parent) {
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
            imgs.push(json!({ "name": name, "mime": mime, "ref": { "id": rid, "key": key, "size": size as i64 } }));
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

impl Session {
    /// docs.ts inThreadDoc: open thread doc `at` on a socket of its own, run `work` on it
    /// once it has caught up, and send what `work` changed. Err is the reason, in words.
    pub async fn in_thread_doc<T>(
        &mut self,
        since: i64,
        at: &DocPlace,
        work: impl FnOnce(&Doc) -> T,
    ) -> Result<T, String> {
        let until = Instant::now() + DOC_WAIT;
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
        let (ws, _) = tokio::time::timeout_at(until, tokio_tungstenite::connect_async(req))
            .await
            .map_err(|_| "opening the channel's socket took over 15 s".to_string())?
            .map_err(|e| format!("the channel's socket failed: {e}"))?;
        let (mut tx, mut rx) = ws.split();
        let th = at.th.clone();
        let room = self.access.room.clone();
        let sub = json!({"t": "doc.sub", "th": th, "since": 0}).to_string();
        tx.send(WsMessage::Text(sub))
            .await
            .map_err(|e| format!("the channel's socket failed: {e}"))?;
        let doc = Doc::new();
        let mut refused: Option<String> = None;
        // Read until the doc has caught up.
        loop {
            let frame =
                tokio::time::timeout_at(until, rx.next())
                    .await
                    .map_err(|_| match &refused {
                        Some(r) => format!("the relay refused the thread's doc: {r}"),
                        None => "reading the thread's doc took over 15 s".into(),
                    })?;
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
                refused = f.get("error").and_then(Value::as_str).map(str::to_string);
                return Err(format!(
                    "the relay refused the thread's doc: {}",
                    refused.unwrap_or_default()
                ));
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
        let before: StateVector = doc.transact().state_vector();
        let out = work(&doc);
        let update = doc.transact().encode_state_as_update_v1(&before);
        let changed = doc.transact().state_vector() != before;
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
            let sealed = seal_update(&key, &room, &th, &self.access.id, &update)
                .ok_or("the doc update couldn't be sealed")?;
            if sealed.ct.len() > MAX_CT_LENGTH {
                return Err("the line is too big for the shared doc".into());
            }
            let id = new_doc_id();
            let frame =
                json!({"t": "doc", "id": id, "th": th, "iv": sealed.iv, "ct": sealed.ct, "e": e});
            tx.send(WsMessage::Text(frame.to_string()))
                .await
                .map_err(|e| format!("the channel's socket failed: {e}"))?;
            loop {
                let frame = tokio::time::timeout_at(until, rx.next())
                    .await
                    .map_err(|_| "the relay didn't take the doc update in time".to_string())?;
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
                        return Err(format!(
                            "the relay didn't take the doc update in time: {why}"
                        ));
                    }
                    _ => {}
                }
            }
        }
        let unsub = json!({"t": "doc.unsub", "th": th}).to_string();
        let _ = tx.send(WsMessage::Text(unsub)).await;
        let _ = tx.close().await;
        Ok(out)
    }

    /// docs.ts writeBlock(…, posted = true): this seat's line in the doc, marked posted.
    /// The block's id.
    pub async fn write_block(
        &mut self,
        since: i64,
        at: &DocPlace,
        body: &str,
        agent: bool,
    ) -> Result<String, String> {
        let me = self.me().to_string();
        let id = new_doc_id();
        let kind = if agent {
            BlockKind::Agent
        } else {
            BlockKind::Text
        };
        let now = crate::store::now_ms() as u64;
        let bid = id.clone();
        let text = body.to_string();
        self.in_thread_doc(since, at, move |doc| {
            new_block(doc, &bid, kind, &me, &text, now);
            mark_posted(doc, &bid);
        })
        .await?;
        Ok(id)
    }

    /// docs.ts dropBlock: take block `id` out of the doc (a line whose message failed).
    pub async fn drop_block(&mut self, since: i64, at: &DocPlace, id: &str) -> bool {
        let id = id.to_string();
        self.in_thread_doc(since, at, move |doc| remove_block(doc, &id))
            .await
            .unwrap_or(false)
    }

    /// messaging.ts sendToDoc: the line goes into the thread's doc (addressed with `@name`s
    /// unless it is a reply), then out as a message pointing at its block. When the send
    /// is refused, the line is taken out of the doc again.
    pub async fn send_to_doc(
        &mut self,
        store: &Store,
        text: &str,
        at: &DocPlace,
        opts: SendOptions,
    ) -> Result<i64, SendError> {
        if opts.direct.is_some() || opts.dm {
            return Err(rejected(
                "a direct message never goes into a shared doc: nothing was sent",
            ));
        }
        let view = self.state(store, crate::store::now_ms()).await?;
        let state = view.state;
        let me = self.me().to_string();
        let to =
            super::post::resolve_to(&state, opts.to.as_deref()).map_err(SendError::Rejected)?;
        if let Some(why) =
            kiwi_core::send::may_i(&state, &me, "msg", None, to.as_deref().unwrap_or(&[]))
        {
            return Err(rejected(why));
        }
        let body = if opts.re.as_ref().is_some_and(|r| !r.is_empty()) {
            text.to_string()
        } else {
            addressed(text, opts.to.as_deref())
        };
        let agent = !state.members.get(&me).is_some_and(is_person);
        let head = state.head;
        let id = self
            .write_block(head, at, &body, agent)
            .await
            .map_err(|e| {
                rejected(format!(
                    "couldn't write to the shared doc: {e}; nothing was sent"
                ))
            })?;
        let mut sending = opts;
        sending.block = Some(json!({"th": at.th, "id": id}));
        match self.post_msg(store, &body, sending).await {
            Ok(seq) => Ok(seq),
            Err(e) => {
                self.drop_block(head, at, &id).await;
                Err(e)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn a_task_doc_takes_only_what_everyone_is_sent() {
        let mut s = ChannelState::default();
        s.docs.insert("main".into(), "th1".into());
        s.docs.insert("task:3".into(), "th3".into());
        for room in [
            json!({"id": "design", "name": "design", "createdBy": "jow", "at": 0}),
            json!({"id": "hut00001", "name": "hut", "createdBy": "jow", "at": 0,
                "members": [{"name": "jow", "pk": "pk-jow"}]}),
        ] {
            let room: kiwi_core::state::types::Room = serde_json::from_value(room).unwrap();
            s.rooms.insert(room.id.clone(), room);
        }
        s.place_of.insert(12, Place::Main);
        for (seq, room) in [(20, None), (23, Some("hut00001")), (24, Some("design"))] {
            s.place_of.insert(seq, Place::Task { task: 3 });
            if let Some(room) = room {
                s.room_of.insert(seq, room.to_owned());
            }
        }
        let key = |task, room, re| doc_place_of(&s, task, false, room, re).map(|at| at.key);
        for (task, room, re, doc) in [
            (None, None, Some(12), Some("main")),
            (None, None, Some(20), Some("task:3")),
            (None, None, Some(24), Some("task:3")),
            (Some(3), Some("#general"), None, Some("task:3")),
            (Some(3), Some("design"), None, Some("task:3")),
            (None, None, Some(23), None),
            (Some(3), Some("hut"), None, None),
            (Some(3), Some("#Hut"), None, None),
            (None, Some("hut00001"), Some(20), None),
            (Some(3), Some("nowhere"), None, None),
            (None, None, Some(11), None),
        ] {
            assert_eq!(
                key(task, room, re).as_deref(),
                doc,
                "{task:?} {room:?} {re:?}"
            );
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
