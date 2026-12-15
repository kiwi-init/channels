//! Shared thread docs (doc/thread-doc.ts, doc/blocks.ts, doc/level.ts).
//!
//! A thread's doc is a Yjs document. Each update travels signed by its author
//! (`{th, u, pk, sig}`) and sealed under the channel key with
//! `kiwi-doc\n<room>\n<th>` as AD. yrs reads and writes the same updates.

use crate::b64::{b64url, from_b64url};
use crate::crypto::{self, Sealed};
use crate::identity::{Identity, verify};
use crate::json;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use yrs::types::text::Text;
use yrs::types::text::YChange;
use yrs::types::xml::{
    XmlElementPrelim, XmlElementRef, XmlFragment, XmlFragmentRef, XmlOut, XmlTextPrelim, XmlTextRef,
};
use yrs::updates::decoder::Decode;
use yrs::{Any, Doc, Map as _, Out, ReadTxn, StateVector, Transact, TransactionMut, Update, Xml};

pub use yrs;

/// What an update is sealed with: the room and the thread.
pub fn update_ad(room_id: &str, th: &str) -> String {
    format!("kiwi-doc\n{room_id}\n{th}")
}

/// What a cursor (awareness) update is sealed with.
pub fn aware_ad(room_id: &str, th: &str) -> String {
    format!("kiwi-doc-aware\n{room_id}\n{th}")
}

/// Marks an awareness update that is sealed (`~` then a `sealWith` box).
pub const SEALED_AWARE: &str = "~";

/// Sign a doc update as `me` and seal it for the room (`ThreadDoc.seal`).
pub fn seal_update(
    key: &str,
    room_id: &str,
    th: &str,
    me: &Identity,
    update: &[u8],
) -> Option<Sealed> {
    seal_update_iv(key, room_id, th, me, update, &crate::random())
}

pub fn seal_update_iv(
    key: &str,
    room_id: &str,
    th: &str,
    me: &Identity,
    update: &[u8],
    iv: &[u8; 12],
) -> Option<Sealed> {
    let mut body = Map::new();
    body.insert("th".into(), Value::String(th.into()));
    body.insert("u".into(), Value::String(b64url(update)));
    let signed = me.sign(&body)?;
    crypto::seal_bytes_iv(
        key,
        json::stringify(&Value::Object(signed)).as_bytes(),
        &update_ad(room_id, th),
        iv,
    )
}

/// A doc update that opened and verified: who signed it and the Yjs bytes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Opened {
    pub pk: String,
    pub update: Vec<u8>,
}

/// Open a sealed doc update for thread `th`: `None` unless it opens, is for this thread and is signed.
pub fn open_update(key: &str, room_id: &str, th: &str, iv: &str, ct: &str) -> Option<Opened> {
    let plain = crypto::open_bytes(key, iv, ct, &update_ad(room_id, th))?;
    let body = json::parse_bytes(&plain)?;
    let field = |k: &str| body.get(k).and_then(Value::as_str);
    let (bth, u, pk) = (field("th")?, field("u")?, field("pk")?);
    field("sig")?;
    if bth != th || !verify(&body) {
        return None;
    }
    Some(Opened {
        pk: pk.into(),
        update: from_b64url(u)?,
    })
}

/// Seal a cursor update (`~` + `sealWith` box).
pub fn seal_aware(key: &str, room_id: &str, th: &str, update: &[u8]) -> Option<String> {
    Some(format!(
        "{SEALED_AWARE}{}",
        crypto::seal_with(key, &b64url(update), &aware_ad(room_id, th))?
    ))
}

/// Open a sealed cursor update.
pub fn open_aware(key: &str, room_id: &str, th: &str, sealed: &str) -> Option<Vec<u8>> {
    let raw = crypto::open_with(
        key,
        sealed.strip_prefix(SEALED_AWARE)?,
        &aware_ad(room_id, th),
    )?;
    from_b64url(&raw)
}

// ---------- Yjs ----------

/// Apply a Yjs (v1) update. `false` if it doesn't decode.
pub fn apply_update(doc: &Doc, update: &[u8]) -> bool {
    let Ok(u) = Update::decode_v1(update) else {
        return false;
    };
    doc.transact_mut().apply_update(u).is_ok()
}

/// `Y.encodeStateAsUpdate(doc)`.
pub fn state_as_update(doc: &Doc) -> Vec<u8> {
    doc.transact()
        .encode_state_as_update_v1(&StateVector::default())
}

/// `Y.mergeUpdates`.
pub fn merge_updates<B: AsRef<[u8]>>(updates: &[B]) -> Option<Vec<u8>> {
    yrs::merge_updates_v1(updates.iter().map(AsRef::as_ref)).ok()
}

const THREAD_FRAGMENT: &str = "thread";
const RULES: &str = "rules";
/// The `sent` value of a block given back to its author.
pub const GIVEN_BACK: &str = "back";

/// The doc level this build writes.
pub const DOC_LEVEL: u32 = 1;

/// One block of a thread doc (`Block` in blocks.ts).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Block {
    pub id: String,
    pub kind: BlockKind,
    pub author: String,
    #[serde(serialize_with = "json::serialize_num")]
    pub at: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub sent: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub posted: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub back: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub re: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quote: Option<String>,
    pub text: String,
}

fn is_false(b: &bool) -> bool {
    !*b
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BlockKind {
    Text,
    Agent,
    Tool,
    Comment,
}

impl BlockKind {
    fn parse(s: &str) -> Option<BlockKind> {
        Some(match s {
            "text" => BlockKind::Text,
            "agent" => BlockKind::Agent,
            "tool" => BlockKind::Tool,
            "comment" => BlockKind::Comment,
            _ => return None,
        })
    }

    fn name(self) -> &'static str {
        match self {
            BlockKind::Text => "text",
            BlockKind::Agent => "agent",
            BlockKind::Tool => "tool",
            BlockKind::Comment => "comment",
        }
    }
}

fn thread(doc: &Doc) -> XmlFragmentRef {
    doc.get_or_insert_xml_fragment(THREAD_FRAGMENT)
}

fn attr_str<T: ReadTxn>(el: &XmlElementRef, txn: &T, name: &str) -> Option<String> {
    match el.get_attribute(txn, name)? {
        Out::Any(Any::String(s)) => Some(s.to_string()),
        _ => None,
    }
}

/// `Number(el.getAttribute(name))`.
fn attr_num<T: ReadTxn>(el: &XmlElementRef, txn: &T, name: &str) -> f64 {
    match el.get_attribute(txn, name) {
        None | Some(Out::Any(Any::Undefined)) => f64::NAN,
        Some(Out::Any(Any::Null)) => 0.0,
        Some(Out::Any(Any::String(s))) => json::number_of(&s),
        Some(Out::Any(Any::Number(n))) => match n {
            yrs::any::Number::Int(i) => i as f64,
            yrs::any::Number::Float(f) => f,
        },
        Some(Out::Any(Any::Bool(b))) => f64::from(u8::from(b)),
        Some(_) => f64::NAN,
    }
}

fn text_of_text<T: ReadTxn>(t: &XmlTextRef, txn: &T) -> String {
    t.diff(txn, YChange::identity)
        .into_iter()
        .filter_map(|d| match d.insert {
            Out::Any(Any::String(s)) => Some(s.to_string()),
            _ => None,
        })
        .collect()
}

fn text_of<T: ReadTxn>(node: &XmlOut, txn: &T) -> String {
    match node {
        XmlOut::Text(t) => text_of_text(t, txn),
        XmlOut::Fragment(_) => String::new(),
        XmlOut::Element(el) => {
            let tag = el.tag().as_ref();
            if tag == "mention" {
                return format!("@{}", attr_str(el, txn, "name").unwrap_or_default());
            }
            if tag == "image" || tag == "file" {
                return format!("[{tag}: {}]", attr_str(el, txn, "name").unwrap_or_default());
            }
            let parts: Vec<String> = el.children(txn).map(|c| text_of(&c, txn)).collect();
            parts.join(if tag == "paragraph" { "" } else { "\n" })
        }
    }
}

fn block_of<T: ReadTxn>(node: &XmlOut, txn: &T) -> Option<Block> {
    let XmlOut::Element(el) = node else {
        return None;
    };
    if el.tag().as_ref() != "block" {
        return None;
    }
    let id = attr_str(el, txn, "id")?;
    let kind = BlockKind::parse(&attr_str(el, txn, "kind")?)?;
    let author = attr_str(el, txn, "author")?;
    let at = attr_num(el, txn, "at");
    if !at.is_finite() {
        return None;
    }
    let re = attr_num(el, txn, "re");
    let sent = attr_str(el, txn, "sent");
    Some(Block {
        id,
        kind,
        author,
        at,
        by: attr_str(el, txn, "by").filter(|s| !s.is_empty()),
        sent: sent.as_deref() == Some("1"),
        posted: attr_str(el, txn, "posted").as_deref() == Some("1"),
        back: sent.as_deref() == Some(GIVEN_BACK),
        re: (re.fract() == 0.0 && re > 0.0 && re <= 9_007_199_254_740_991.0).then_some(re as u64),
        quote: attr_str(el, txn, "quote").filter(|s| !s.is_empty()),
        text: text_of(node, txn),
    })
}

/// `blocksOf`: the thread's blocks in order, leaving out anything that isn't a well-formed block.
pub fn blocks_of(doc: &Doc) -> Vec<Block> {
    let frag = thread(doc);
    let txn = doc.transact();
    frag.children(&txn)
        .filter_map(|n| block_of(&n, &txn))
        .collect()
}

fn paragraphs(txn: &mut TransactionMut, el: &XmlElementRef, at: u32, text: &str) {
    for (i, line) in text.split('\n').enumerate() {
        let p = el.insert(txn, at + i as u32, XmlElementPrelim::empty("paragraph"));
        if !line.is_empty() {
            p.insert(txn, 0, XmlTextPrelim::new(line));
        }
    }
}

/// `newBlock`: append a block (with id `id`) to the thread.
pub fn new_block(doc: &Doc, id: &str, kind: BlockKind, author: &str, text: &str, at: u64) {
    let frag = thread(doc);
    let mut txn = doc.transact_mut();
    let len = frag.len(&txn);
    let el = frag.insert(&mut txn, len, XmlElementPrelim::empty("block"));
    el.insert_attribute(&mut txn, "id", id);
    el.insert_attribute(&mut txn, "kind", kind.name());
    el.insert_attribute(&mut txn, "author", author);
    el.insert_attribute(&mut txn, "at", json::number(at as f64));
    paragraphs(&mut txn, &el, 0, text);
}

fn block_element<T: ReadTxn>(frag: &XmlFragmentRef, txn: &T, id: &str) -> Option<XmlElementRef> {
    frag.children(txn).find_map(|n| match n {
        XmlOut::Element(el)
            if el.tag().as_ref() == "block" && attr_str(&el, txn, "id").as_deref() == Some(id) =>
        {
            Some(el)
        }
        _ => None,
    })
}

fn set_if(txn: &mut TransactionMut, el: &XmlElementRef, name: &str, value: &str) {
    if attr_str(el, txn, name).as_deref() != Some(value) {
        el.insert_attribute(txn, name, value);
    }
}

/// `markSent`.
pub fn mark_sent(doc: &Doc, id: &str) -> bool {
    let frag = thread(doc);
    let mut txn = doc.transact_mut();
    let Some(el) = block_element(&frag, &txn, id) else {
        return false;
    };
    set_if(&mut txn, &el, "sent", "1");
    true
}

/// `markPosted`.
pub fn mark_posted(doc: &Doc, id: &str) -> bool {
    let frag = thread(doc);
    let mut txn = doc.transact_mut();
    let Some(el) = block_element(&frag, &txn, id) else {
        return false;
    };
    set_if(&mut txn, &el, "sent", "1");
    set_if(&mut txn, &el, "posted", "1");
    true
}

/// `markBack`.
pub fn mark_back(doc: &Doc, id: &str) -> bool {
    let frag = thread(doc);
    let mut txn = doc.transact_mut();
    let Some(el) = block_element(&frag, &txn, id) else {
        return false;
    };
    set_if(&mut txn, &el, "sent", GIVEN_BACK);
    if attr_str(&el, &txn, "posted").as_deref() == Some("1") {
        el.remove_attribute(&mut txn, &"posted");
    }
    true
}

/// `appendToBlock`: stream more text onto the end of a block.
pub fn append_to_block(doc: &Doc, id: &str, text: &str) -> bool {
    let frag = thread(doc);
    let mut txn = doc.transact_mut();
    let Some(el) = block_element(&frag, &txn, id) else {
        return false;
    };
    if text.is_empty() {
        return false;
    }
    let (first, rest) = match text.split_once('\n') {
        Some((f, r)) => (f, Some(r)),
        None => (text, None),
    };
    let n = el.len(&txn);
    match n.checked_sub(1).and_then(|i| el.get(&txn, i)) {
        Some(XmlOut::Element(last)) if last.tag().as_ref() == "paragraph" => {
            let m = last.len(&txn);
            match m.checked_sub(1).and_then(|i| last.get(&txn, i)) {
                Some(XmlOut::Text(tail)) => {
                    let at = tail.len(&txn);
                    tail.insert(&mut txn, at, first);
                }
                _ if !first.is_empty() => {
                    last.insert(&mut txn, m, XmlTextPrelim::new(first));
                }
                _ => {}
            }
        }
        _ => paragraphs(&mut txn, &el, n, first),
    }
    if let Some(rest) = rest {
        let n = el.len(&txn);
        paragraphs(&mut txn, &el, n, rest);
    }
    true
}

/// `writerFloor`: the highest doc level a writer must have, from the `rules` map.
pub fn writer_floor(doc: &Doc) -> u32 {
    let rules = doc.get_or_insert_map(RULES);
    let txn = doc.transact();
    rules
        .keys(&txn)
        .filter_map(|k| {
            let level = k.strip_prefix("writer.")?;
            let ok = !level.is_empty()
                && level.len() <= 9
                && !level.starts_with('0')
                && level.bytes().all(|c| c.is_ascii_digit());
            ok.then(|| level.parse::<u32>().ok()).flatten()
        })
        .max()
        .unwrap_or(0)
}

/// `raiseWriterFloor`.
pub fn raise_writer_floor(doc: &Doc, level: u32) -> bool {
    if level < 1 || writer_floor(doc) >= level {
        return false;
    }
    let rules = doc.get_or_insert_map(RULES);
    rules.insert(&mut doc.transact_mut(), format!("writer.{level}"), true);
    true
}
