//! Port of packages/core/src/private-room.ts.
//!
//! A members-only room is a chain of seals: each names the room's key number `n`, boxes the
//! key to every member, and seals the room's name and members (its meta) under that key. A
//! seal after the first proves it holds the key it replaces (an HMAC over the seal), so a
//! member trusts a room only along an unbroken chain back to its first seal.
//!
//! The crypto (AES-GCM `open`, X25519 `openFrom`, HMAC-SHA256) is kiwi-proto's; what's here
//! is the order of checks. Where TS awaits, this runs synchronously.

use indexmap::IndexMap;
use kiwi_proto::b64::from_b64url;
use kiwi_proto::crypto::{hmac, open, open_from, open_sent, room_box_info};
use kiwi_proto::halves::Sent;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::js;
use crate::room_rules::{MAX_ROOM_MEMBERS, RoomLetter, RoomMember, RoomMeta, RoomNow, RoomSeal};
use crate::serde_util::{OMap, OSet};
use crate::state::types::{FoldBase, Room, SecretRoom};
use crate::wire::Message;

/// `SEALS_PER_KEY`: how many of a key number's first and last seals a kept history holds.
pub const SEALS_PER_KEY: usize = 8;

/// `RoomStep`: where a room stands after one more seal, and whether that seal proved itself.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RoomStep {
    pub now: RoomNow,
    pub proven: Option<bool>,
}

/// `boxInfo`: the `info` a room key is boxed to each member under.
fn box_info(channel: &str, id: &str, n: i64) -> String {
    match u64::try_from(n) {
        Ok(n) => room_box_info(channel, id, n),
        Err(_) => format!("mc/room/{channel}/{id}/{n}"),
    }
}

/// `bound`: what a room's meta and letters are sealed to (the AES-GCM additional data).
fn bound(channel: &str, id: &str, n: i64) -> String {
    format!("{channel}/room/{id}/{n}")
}

/// `digest`: what a seal's proof signs.
fn digest(channel: &str, s: &RoomSeal) -> String {
    let mut keys = s.keys.clone();
    keys.sort_by(|a, b| kiwi_proto::json::utf16_cmp(a, b));
    kiwi_proto::json::stringify(&serde_json::json!([
        "kiwi-room-seal",
        channel,
        s.id,
        s.n,
        keys,
        s.meta.iv,
        s.meta.ct
    ]))
}

/// `proven`: whether the seal's proof is the HMAC of its digest under `key`. A proof that
/// isn't base64url, or a key that isn't one (or is empty, which WebCrypto won't import),
/// proves nothing.
fn proven(channel: &str, s: &RoomSeal, key: &str) -> bool {
    let Some(proof) = s.proof.as_deref().filter(|p| !p.is_empty()) else {
        return false;
    };
    let (Some(k), Some(proof)) = (from_b64url(key), from_b64url(proof)) else {
        return false;
    };
    if k.is_empty() || proof.len() != 32 {
        return false;
    }
    let mac = hmac(&k, digest(channel, s).as_bytes());
    mac.iter()
        .zip(&proof)
        .fold(0u8, |acc, (a, b)| acc | (a ^ b))
        == 0
}

/// `openRoomKey`: the room's key from the first of the seal's boxes `xsk` opens.
pub fn open_room_key(channel: &str, s: &RoomSeal, xsk: &str) -> Option<String> {
    let info = box_info(channel, &s.id, s.n);
    s.keys
        .iter()
        .find_map(|b| open_from(xsk, b, &info).filter(|k| !k.is_empty()))
}

/// `openRoomMeta`: the seal's meta, if `key` opens it and it reads as one.
pub fn open_room_meta(channel: &str, s: &RoomSeal, key: &str) -> Option<RoomMeta> {
    read_meta(&open(
        key,
        &bound(channel, &s.id, s.n),
        &s.meta.iv,
        &s.meta.ct,
    )?)
}

/// `text(v, max)`: a non-empty string of at most `max` UTF-16 units.
fn text(v: Option<&Value>, max: usize) -> Option<&str> {
    v.and_then(Value::as_str)
        .filter(|s| !s.is_empty() && js::len(s) <= max)
}

/// `readMeta`: a room's meta, if the opened JSON is one.
fn read_meta(x: &Value) -> Option<RoomMeta> {
    let m = x.as_object()?;
    let dm = m.get("dm") == Some(&Value::Bool(true));
    let self_ = m.get("self") == Some(&Value::Bool(true));
    if dm && self_ {
        return None;
    }
    let name_ok = if dm || self_ {
        m.get("name").and_then(Value::as_str) == Some("")
    } else {
        text(m.get("name"), 80).is_some()
    };
    if !name_ok {
        return None;
    }
    let list = m.get("members")?.as_array()?;
    if list.is_empty() || list.len() > MAX_ROOM_MEMBERS {
        return None;
    }
    let prev = match m.get("prev") {
        None => None,
        Some(p) => Some(text(Some(p), 100)?.to_owned()),
    };
    let mut members = Vec::with_capacity(list.len());
    for e in list {
        let name = text(e.get("name"), 64)?;
        let pk = text(e.get("pk"), 64)?;
        members.push(RoomMember {
            name: name.to_owned(),
            pk: pk.to_owned(),
        });
    }
    Some(RoomMeta {
        name: if dm || self_ {
            String::new()
        } else {
            m["name"].as_str().unwrap_or_default().to_owned()
        },
        members,
        prev,
        dm: dm.then_some(true),
        self_: self_.then_some(true),
    })
}

/// `anchored`: whether the seal at `at` (opened with `key` to `meta`) chains back, seal by
/// proven seal, to the room's first seal.
fn anchored(channel: &str, seals: &[RoomSeal], at: usize, key: &str, meta: &RoomMeta) -> bool {
    let mut next = &seals[at];
    let mut k: String = key.to_owned();
    let mut m = meta.clone();
    let mut i = at;
    loop {
        if i == 0 {
            return next.n == 1 && next.proof.as_deref().is_none_or(str::is_empty);
        }
        let mut found = None;
        for j in (0..i).rev() {
            let p = &seals[j];
            let pk: Option<String> = if p.n == next.n {
                Some(k.clone())
            } else if p.n == next.n - 1 {
                m.prev.clone()
            } else {
                None
            };
            let Some(pk) = pk.filter(|x| !x.is_empty()) else {
                continue;
            };
            if !proven(channel, next, &pk) {
                continue;
            }
            let Some(pm) = open_room_meta(channel, p, &pk) else {
                continue;
            };
            found = Some(j);
            next = p;
            k = pk;
            m = pm;
            break;
        }
        match found {
            Some(j) => i = j,
            None => return false,
        }
    }
}

/// `stepRoom(channel, now, seals, xsk)`: where the room stands after its last seal, given
/// where it stood (`now`) and the seals accepted before it; `None` refuses the seal.
pub fn step_room(
    channel: &str,
    now: Option<&RoomNow>,
    seals: &[RoomSeal],
    xsk: Option<&str>,
) -> Option<RoomStep> {
    let s = seals.last()?;
    let xsk = xsk.filter(|x| !x.is_empty());
    let held = now.and_then(|n| n.key.as_deref().filter(|k| !k.is_empty()).map(|k| (n, k)));
    if let Some((now, now_key)) = held {
        if !proven(channel, s, now_key) {
            return None;
        }
        if s.n == now.n {
            let meta = open_room_meta(channel, s, now_key)?;
            return Some(RoomStep {
                now: RoomNow {
                    meta: Some(meta),
                    ..now.clone()
                },
                proven: Some(true),
            });
        }
        if s.n != now.n + 1 {
            return None;
        }
        let Some(key) = xsk.and_then(|x| open_room_key(channel, s, x)) else {
            return Some(RoomStep {
                now: RoomNow {
                    n: s.n,
                    key: None,
                    meta: None,
                },
                proven: Some(true),
            });
        };
        let meta = open_room_meta(channel, s, &key)?;
        if meta.prev.as_deref() != Some(now_key) {
            return None;
        }
        return Some(RoomStep {
            now: RoomNow {
                n: s.n,
                key: Some(key),
                meta: Some(meta),
            },
            proven: Some(true),
        });
    }
    let Some(key) = xsk.and_then(|x| open_room_key(channel, s, x)) else {
        return Some(RoomStep {
            now: RoomNow {
                n: s.n,
                key: None,
                meta: None,
            },
            proven: None,
        });
    };
    let meta = open_room_meta(channel, s, &key)?;
    if !anchored(channel, seals, seals.len() - 1, &key, &meta) {
        return None;
    }
    Some(RoomStep {
        now: RoomNow {
            n: s.n,
            key: Some(key),
            meta: Some(meta),
        },
        proven: Some(true),
    })
}

/// `openLetter(channel, letter, key)`: the payload sealed in a room's letter, or `None` if
/// `key` doesn't open it for this room and key number.
pub fn open_letter(channel: &str, letter: &RoomLetter, key: &str) -> Option<Sent> {
    open_sent(
        key,
        &bound(channel, &letter.room, letter.n),
        &letter.iv,
        &letter.ct,
    )
}

/// One seal of a room, where it sits in the log (negative for seals a base carried).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SealAt {
    pub seq: i64,
    pub seal: RoomSeal,
}

/// What came of one seal: whether it proved itself, and the meta it opened to if it did.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SealStep {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proven: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opened: Option<RoomMeta>,
}

/// A members-only room as a base listed it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemberRoom {
    pub members: Vec<RoomMember>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dm: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "self")]
    pub self_: Option<bool>,
    /// The seq that first listed the room (kept across `room.members`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<i64>,
}

/// `RoomCache`: what a session knows of its channel's private rooms. `member_rooms` and
/// `public_rooms` are optional in TS (`?.`); `None` skips them.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomCache {
    pub room_id: String,
    /// `identity.xsk`: our X25519 secret (PKCS#8, base64url), if we have one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub xsk: Option<String>,
    /// `"<room>/<n>"` to that key.
    pub room_keys: OMap<String, String>,
    pub room_now: OMap<String, RoomNow>,
    pub room_seals: OMap<String, Vec<SealAt>>,
    pub seal_steps: OMap<i64, SealStep>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member_rooms: Option<OMap<String, MemberRoom>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_rooms: Option<OSet<String>>,
}

impl RoomCache {
    /// A cache with nothing in it yet, for a channel and (if we hold one) our X25519 secret.
    pub fn new(room_id: &str, xsk: Option<&str>) -> RoomCache {
        RoomCache {
            room_id: room_id.to_owned(),
            xsk: xsk.map(str::to_owned),
            ..RoomCache::default()
        }
    }
}

/// `replay(c, id)`: steps through the room's seals in order, recording what each came to.
fn replay(c: &mut RoomCache, id: &str) -> Option<RoomNow> {
    let mut accepted: Vec<RoomSeal> = Vec::new();
    let mut now: Option<RoomNow> = None;
    let list = c.room_seals.get(id).cloned().unwrap_or_default();
    for SealAt { seq, seal } in list {
        accepted.push(seal);
        let Some(step) = step_room(&c.room_id, now.as_ref(), &accepted, c.xsk.as_deref()) else {
            accepted.pop();
            c.seal_steps.insert(
                seq,
                SealStep {
                    proven: Some(false),
                    opened: None,
                },
            );
            continue;
        };
        let n = step.now;
        if let Some(key) = n.key.as_ref().filter(|k| !k.is_empty()) {
            c.room_keys.insert(format!("{id}/{}", n.n), key.clone());
        }
        let opened = if step.proven == Some(true) {
            n.meta.clone()
        } else {
            None
        };
        c.seal_steps.insert(
            seq,
            SealStep {
                proven: step.proven,
                opened,
            },
        );
        now = Some(n);
    }
    if let Some(n) = &now {
        c.room_now.insert(id.to_owned(), n.clone());
    }
    now
}

/// `settleSeal(c, m)`: a `room.seal` message with what its seal came to (`proven`, and the
/// meta it `opened`). A seal not seen before joins the room's kept seals and the room is
/// replayed. A message that isn't a seal, or whose event doesn't read as one, comes back as is.
pub fn settle_seal(c: &mut RoomCache, m: &Message) -> Message {
    if m.op() != Some("room.seal") {
        return m.clone();
    }
    if !c.seal_steps.contains_key(&m.seq) {
        let Some(mut seal) =
            m.ev.as_ref()
                .and_then(|ev| serde_json::from_value::<RoomSeal>(ev.clone()).ok())
        else {
            return m.clone();
        };
        if seal.proof.as_deref() == Some("") {
            seal.proof = None;
        }
        let id = seal.id.clone();
        let mut list: Vec<SealAt> = c
            .room_seals
            .get(&id)
            .map(|l| l.iter().filter(|x| x.seq != m.seq).cloned().collect())
            .unwrap_or_default();
        list.push(SealAt { seq: m.seq, seal });
        list.sort_by_key(|x| x.seq);
        c.room_seals
            .insert(id.clone(), kept_seals(&list, |x| x.seal.n));
        replay(c, &id);
    }
    let step = c.seal_steps.get(&m.seq).cloned().unwrap_or_default();
    let mut out = m.clone();
    if step.proven.is_some() {
        out.proven = step.proven;
    }
    if step.opened.is_some() {
        out.opened = step.opened;
    }
    out
}

/// `openBaseRooms(c, base)`: a kept base with its private rooms opened for us: each room's
/// seals replayed (as negative seqs, before any live ones the cache holds), the rooms we can
/// open named and listed, and the ones we can no longer open dropped.
pub fn open_base_rooms(c: &mut RoomCache, base: &FoldBase) -> FoldBase {
    let mut secret: Vec<(String, SecretRoom)> = Vec::new();
    let mut rooms: IndexMap<String, Room> = IndexMap::new();
    for r in &base.rooms {
        rooms.insert(r.id.clone(), r.clone());
    }
    if let Some(p) = c.public_rooms.as_mut() {
        for r in base.rooms.iter().filter(|r| r.members.is_none()) {
            p.insert(r.id.clone());
        }
    }
    if let Some(mr) = c.member_rooms.as_mut() {
        for r in &base.rooms {
            let Some(members) = &r.members else { continue };
            mr.insert(
                r.id.clone(),
                MemberRoom {
                    members: members.clone(),
                    dm: r.dm.then_some(true),
                    self_: r.self_.then_some(true),
                    seq: None,
                },
            );
        }
    }
    for (id, room) in base.secret.iter().flatten() {
        let len = room.seals.len() as i64;
        let mut list: Vec<SealAt> = room
            .seals
            .iter()
            .enumerate()
            .map(|(i, seal)| SealAt {
                seq: -(len - i as i64),
                seal: seal.clone(),
            })
            .collect();
        if let Some(had) = c.room_seals.get(id) {
            list.extend(had.iter().filter(|x| x.seq > 0).cloned());
        }
        c.room_seals.insert(id.clone(), list);
        let now = replay(c, id);
        let meta = now.as_ref().and_then(|n| n.meta.clone());
        secret.push((
            id.clone(),
            SecretRoom {
                n: now.as_ref().map_or(room.n, |n| n.n),
                seals: room.seals.clone(),
                meta: meta.clone(),
                leaving: None,
            },
        ));
        if let Some(meta) = meta {
            let mut r = rooms.get(id).cloned().unwrap_or_else(|| Room {
                id: id.clone(),
                name: String::new(),
                created_by: None,
                at: 0,
                posters: None,
                members: None,
                dm: false,
                self_: false,
                spec: None,
                forked_from: None,
            });
            r.name = meta.name;
            r.members = Some(meta.members);
            r.dm = r.dm || meta.dm == Some(true);
            r.self_ = r.self_ || meta.self_ == Some(true);
            rooms.insert(id.clone(), r);
        } else if room.meta.is_some() {
            rooms.shift_remove(id);
        }
    }
    FoldBase {
        secret: Some(secret),
        rooms: rooms.into_values().collect(),
        ..base.clone()
    }
}

/// `keptSeals(list, n)`: of each key number, the first and last [`SEALS_PER_KEY`] seals, and
/// always the room's first, in their order.
pub fn kept_seals<T: Clone>(list: &[T], n: impl Fn(&T) -> i64) -> Vec<T> {
    let mut at: IndexMap<i64, Vec<usize>> = IndexMap::new();
    for (i, x) in list.iter().enumerate() {
        at.entry(n(x)).or_default().push(i);
    }
    let mut keep = vec![false; list.len()];
    if let Some(k) = keep.first_mut() {
        *k = true;
    }
    for ids in at.values() {
        let tail = ids.len().saturating_sub(SEALS_PER_KEY);
        for &i in ids.iter().take(SEALS_PER_KEY).chain(&ids[tail..]) {
            keep[i] = true;
        }
    }
    list.iter()
        .zip(keep)
        .filter(|(_, k)| *k)
        .map(|(x, _)| x.clone())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    // test/old-room-history.test.ts: "of each key number it keeps the first and the last
    // changes, and always the room's first".
    #[test]
    fn of_each_key_number_it_keeps_the_first_and_the_last_changes() {
        let ns: Vec<i64> = [1, 1]
            .into_iter()
            .chain(std::iter::repeat_n(1, 40))
            .chain([2, 2, 3])
            .chain(std::iter::repeat_n(3, 30))
            .collect();
        let list: Vec<(i64, usize)> = ns.into_iter().enumerate().map(|(i, n)| (n, i)).collect();
        let kept = kept_seals(&list, |x| x.0);
        assert_eq!(kept[0], (1, 0));
        for n in [1, 2, 3] {
            let all: Vec<_> = list.iter().filter(|x| x.0 == n).collect();
            let mine: Vec<_> = kept.iter().filter(|x| x.0 == n).collect();
            assert_eq!(mine.len(), all.len().min(SEALS_PER_KEY * 2));
            assert_eq!(mine[0], all[0]);
            assert_eq!(mine.last(), all.last());
        }
        assert!(kept_seals::<(i64, usize)>(&[], |x| x.0).is_empty());
    }

    #[test]
    fn read_meta_takes_only_a_well_formed_meta() {
        let m = |v: Value| read_meta(&v);
        let one = serde_json::json!([{ "name": "ana", "pk": "k" }]);
        assert!(m(serde_json::json!({ "name": "ops", "members": one })).is_some());
        assert!(m(serde_json::json!({ "name": "", "members": one })).is_none());
        assert!(m(serde_json::json!({ "name": "", "members": one, "dm": true })).is_some());
        assert!(m(serde_json::json!({ "name": "x", "members": one, "dm": true })).is_none());
        assert!(
            m(serde_json::json!({ "name": "", "members": one, "dm": true, "self": true }))
                .is_none()
        );
        assert!(m(serde_json::json!({ "name": "ops", "members": [] })).is_none());
        assert!(m(serde_json::json!({ "name": "ops", "members": one, "prev": null })).is_none());
        assert!(m(serde_json::json!({ "name": "ops", "members": one, "prev": "" })).is_none());
        assert_eq!(
            m(serde_json::json!({ "name": "ops", "members": one, "prev": "k1", "dm": 1 })),
            Some(RoomMeta {
                name: "ops".into(),
                members: vec![RoomMember {
                    name: "ana".into(),
                    pk: "k".into()
                }],
                prev: Some("k1".into()),
                dm: None,
                self_: None,
            })
        );
        assert!(m(serde_json::json!(["ops"])).is_none());
    }
}

fn ev_members(ev: &Value) -> Option<Vec<RoomMember>> {
    let m = ev.get("members")?;
    if !crate::wire::truthy(Some(m)) {
        return None;
    }
    serde_json::from_value(m.clone()).ok()
}

/// `ChannelCore.learnRoom(m)`: note what a room message says about which rooms
/// are public and which are members-only, and who is in them. `me` is our name.
pub fn learn_room(
    public_rooms: &mut OSet<String>,
    member_rooms: &mut OMap<String, MemberRoom>,
    me: &str,
    m: &Message,
) {
    let Some(ev) = m.ev.as_ref() else { return };
    let op = ev.get("op").and_then(Value::as_str);
    let Some(id) = ev.get("id").and_then(Value::as_str) else {
        return;
    };
    let members = ev_members(ev);
    let has_members = ev
        .get("members")
        .is_some_and(|v| crate::wire::truthy(Some(v)));
    if op == Some("room.create") && !has_members {
        public_rooms.insert(id.to_owned());
    } else if (op == Some("room.create") || op == Some("room.members")) && has_members {
        let Some(members) = members else { return };
        let had = member_rooms.get(id).cloned();
        let was = if op == Some("room.members") {
            had.as_ref()
        } else {
            None
        };
        let flag = |k: &str| crate::wire::truthy(ev.get(k));
        let (dm, self_) = match was {
            Some(w) => (w.dm == Some(true), w.self_ == Some(true)),
            None => (flag("dm"), flag("self")),
        };
        let room = MemberRoom {
            members,
            dm: dm.then_some(true),
            self_: self_.then_some(true),
            seq: Some(had.and_then(|h| h.seq).unwrap_or(m.seq)),
        };
        member_rooms.insert(id.to_owned(), room);
    } else if op == Some("room.leave") && m.from == me {
        member_rooms.delete(id);
    }
}

/// `ChannelCore.learnBase(rooms)`: the rooms a fold base lists, without
/// overwriting members-only rooms already known.
pub fn learn_base(
    public_rooms: &mut OSet<String>,
    member_rooms: &mut OMap<String, MemberRoom>,
    rooms: &[Room],
) {
    for r in rooms {
        match &r.members {
            None => {
                public_rooms.insert(r.id.clone());
            }
            Some(members) => {
                if !member_rooms.contains_key(&r.id) {
                    member_rooms.insert(
                        r.id.clone(),
                        MemberRoom {
                            members: members.clone(),
                            dm: r.dm.then_some(true),
                            self_: r.self_.then_some(true),
                            seq: None,
                        },
                    );
                }
            }
        }
    }
}

#[cfg(test)]
mod learn_tests {
    use super::*;
    use serde_json::json;

    fn msg(seq: i64, from: &str, ev: Value) -> Message {
        serde_json::from_value(
            json!({"v": 1, "id": "x", "kind": "msg", "sigOk": true, "seq": seq, "from": from, "ts": 1, "body": "", "ev": ev}),
        )
        .unwrap()
    }

    #[test]
    fn learn_room_keeps_first_seq_and_kind() {
        let mut public = OSet::default();
        let mut rooms = OMap::new();
        let a = json!([{"name": "ana", "pk": "p1"}]);
        let b = json!([{"name": "ana", "pk": "p1"}, {"name": "bo", "pk": "p2"}]);
        learn_room(
            &mut public,
            &mut rooms,
            "ana",
            &msg(3, "ana", json!({"op": "room.create", "id": "lobby"})),
        );
        learn_room(
            &mut public,
            &mut rooms,
            "ana",
            &msg(
                4,
                "ana",
                json!({"op": "room.create", "id": "r1", "members": a, "dm": true}),
            ),
        );
        learn_room(
            &mut public,
            &mut rooms,
            "ana",
            &msg(
                9,
                "bo",
                json!({"op": "room.members", "id": "r1", "members": b, "dm": false}),
            ),
        );
        assert!(public.contains("lobby"));
        let r = &rooms["r1"];
        assert_eq!((r.members.len(), r.dm, r.seq), (2, Some(true), Some(4)));
        learn_room(
            &mut public,
            &mut rooms,
            "ana",
            &msg(10, "bo", json!({"op": "room.leave", "id": "r1"})),
        );
        assert!(rooms.contains_key("r1"));
        learn_room(
            &mut public,
            &mut rooms,
            "ana",
            &msg(11, "ana", json!({"op": "room.leave", "id": "r1"})),
        );
        assert!(!rooms.contains_key("r1"));
    }
}
