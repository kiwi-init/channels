//! A channel's members as this seat reads them: the I/O shell of info.ts members().
//! Each `/members` row's record is opened with its epoch's key and read by kiwi-core
//! (owner-signed, or a delegate's under a delegation that covers it). The newest record
//! seen per key is remembered in kiwi.db, so a relay can't roll a member back.

use super::history::Access;
use super::relay_api::Refusal;
use crate::keys::safe;
use crate::store::{Result, Store};
use kiwi_core::member_record::{self, RecordMember};
use kiwi_proto::halves::Sent;
use serde_json::Value;
use std::collections::BTreeSet;
use std::path::Path;

pub(super) fn ns(room: &str) -> String {
    format!("records:{room}")
}

const LEFT_DROPPED: &str = "left-members-dropped";

pub(super) fn roster_ns(room: &str) -> String {
    format!("roster:{room}")
}

impl Store {
    /// cache.ts fileRecordMemory.get: the newest record this machine saw for `pk`.
    pub fn record_get(&self, home: &Path, room: &str, pk: &str) -> Result<Option<RecordMember>> {
        self.import_records(home, room)?;
        Ok(self
            .doc(&ns(room), pk)?
            .and_then(|v| serde_json::from_value(v).ok()))
    }

    pub(crate) fn roster_keep(&self, room: &str, roster: &[RecordMember]) -> Result<()> {
        let v = serde_json::to_value(roster).unwrap_or(Value::Null);
        self.put_doc_of(room, &roster_ns(room), room, &v)
    }

    pub(crate) fn roster_kept(&self, room: &str) -> Result<Option<Vec<RecordMember>>> {
        let kept = self.doc(&roster_ns(room), room)?;
        Ok(kept.and_then(|v| serde_json::from_value(v).ok()))
    }

    /// fileRecordMemory.set.
    pub fn record_set(&self, room: &str, pk: &str, m: &RecordMember) -> Result<()> {
        let v = serde_json::to_value(m).unwrap_or(Value::Null);
        self.put_doc_of(room, &ns(room), pk, &v)
    }

    /// Once: the member lists and records of channels that left this computer before
    /// leaving deleted them. Nothing goes unless all of config.json could be read.
    pub(crate) fn drop_left_members(&self, home: &Path) -> Result<usize> {
        if self.meta(LEFT_DROPPED)?.is_some() {
            return Ok(0);
        }
        let Some(listed) = super::cache::rooms_kept(home) else {
            return Ok(0);
        };
        let saved: BTreeSet<String> = self.with(|db| {
            let mut st = db.prepare(
                "SELECT DISTINCT ns FROM docs WHERE ns LIKE 'records:%' OR ns LIKE 'roster:%'",
            )?;
            st.query_map([], |r| r.get(0))?.collect()
        })?;
        let rooms: BTreeSet<&str> = saved
            .iter()
            .filter_map(|ns| ns.split_once(':').map(|(_, room)| room))
            .filter(|room| {
                !listed.contains(*room)
                    && (!super::cache::seat_here(home, room) || super::people::all_left(home, room))
            })
            .collect();
        for room in &rooms {
            self.forget_members(room)?;
        }
        self.set_meta(LEFT_DROPPED, "1")?;
        Ok(rooms.len())
    }

    /// What the TypeScript kiwi remembered in `records/<room>.json`, once.
    fn import_records(&self, home: &Path, room: &str) -> Result<()> {
        let k = format!("imported:records:{room}");
        if self.meta(&k)?.is_some() {
            return Ok(());
        }
        self.set_meta(&k, "1")?;
        let path = home.join("records").join(format!("{}.json", safe(room)));
        let Some(all) = std::fs::read_to_string(path)
            .ok()
            .and_then(|t| serde_json::from_str::<serde_json::Map<String, Value>>(&t).ok())
        else {
            return Ok(());
        };
        for (pk, m) in all {
            if self.doc(&ns(room), &pk)?.is_none() {
                self.put_doc_of(room, &ns(room), &pk, &m)?;
            }
        }
        Ok(())
    }
}

fn truthy(v: Option<&Value>) -> bool {
    match v {
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
        _ => false,
    }
}

/// info.ts members: every row read into a member, newest record first; an active key
/// with no readable record is listed as `unverified-<pk>`.
///
/// `keeps_gone` is info.ts keepsGone for the reader: only an owner remembers departures.
pub async fn members(
    a: &mut Access,
    store: &Store,
    home: &Path,
    rows: &[Value],
    is_owner: bool,
) -> Vec<RecordMember> {
    let room = a.room.clone();
    let mut out = Vec::new();
    for row in rows {
        let s = |k: &str| row.get(k).and_then(Value::as_str).unwrap_or_default();
        let (pk, xpk, rec) = (s("pk").to_string(), s("xpk").to_string(), s("rec"));
        let e = row.get("e").and_then(Value::as_i64).unwrap_or(0);
        let active = truthy(row.get("active"));
        if a.key(e).is_none() {
            let _ = a.refresh_keys(crate::store::now_ms()).await;
        }
        let keeps_gone = is_owner && pk != a.owner_pk;
        let read = a.key(e).and_then(|key| {
            let raw = kiwi_proto::crypto::open_with(key, rec, &member_record::record_ad(&room))?;
            member_record::read_record(&raw, &room, &pk, &a.owner_pk, Sent::verify)
        });
        let opened = read.and_then(|r| {
            if r.signer == a.owner_pk {
                return Some(r.member);
            }
            let d = row.get("d").and_then(|d| {
                kiwi_core::delegation::read_delegation(
                    d,
                    &room,
                    &a.owner_pk,
                    kiwi_proto::identity::verify,
                )
            });
            member_record::delegated_record(&r, d.as_ref())
        });
        let seen = store.record_get(home, &room, &pk).ok().flatten();
        if let Some(served) = opened {
            let newest =
                member_record::newest_record(seen.as_ref(), &served, !active && keeps_gone);
            if let Some(remember) = &newest.remember {
                let _ = store.record_set(&room, &pk, remember);
            }
            out.push(RecordMember {
                active: active && newest.member.active,
                read_only: truthy(row.get("read_only")),
                ..newest.member
            });
        } else if active && !seen.as_ref().is_some_and(|s| !s.active) {
            out.push(unverified(&pk, &xpk));
        }
    }
    out
}

fn unverified(pk: &str, xpk: &str) -> RecordMember {
    let short: String = pk.chars().take(6).collect();
    serde_json::from_value(serde_json::json!({
        "name": format!("unverified-{short}"),
        "pk": pk,
        "xpk": xpk,
        "owner": false,
        "at": 0,
        "active": true,
        "unverified": true,
    }))
    .expect("an unverified member reads")
}

/// `/members` fetched and read.
pub async fn fetch(
    a: &mut Access,
    store: &Store,
    home: &Path,
    is_owner: bool,
) -> std::result::Result<Vec<RecordMember>, Refusal> {
    let rows = super::info::member_rows(a).await?;
    let read = members(a, store, home, &rows, is_owner).await;
    let _ = store.roster_keep(&a.room, &read);
    Ok(read)
}

#[cfg(test)]
mod tests {
    use super::*;
    use kiwi_proto::Identity;
    use serde_json::json;

    fn sealed_record(owner: &Identity, key: &str, room: &str, who: &Identity, at: i64) -> String {
        let rec = json!({
            "room": room, "member": who.pk, "mxpk": who.xpk, "name": who.name,
            "kind": "agent", "at": at,
        });
        let signed = owner.sign(rec.as_object().unwrap()).unwrap();
        let text = Value::Object(signed).to_string();
        kiwi_proto::crypto::seal_with(key, &text, &member_record::record_ad(room)).unwrap()
    }

    fn saved_for(rooms: &[&str]) -> Store {
        let store = Store::memory().unwrap();
        let ash = unverified("ash-pk", "x");
        for room in rooms {
            store.record_set(room, "ash-pk", &ash).unwrap();
            store.roster_keep(room, std::slice::from_ref(&ash)).unwrap();
        }
        store
    }

    fn still_saved(store: &Store, home: &Path, room: &str) -> bool {
        let record = store.record_get(home, room, "ash-pk").unwrap().is_some();
        assert_eq!(record, store.roster_kept(room).unwrap().is_some());
        record
    }

    fn config(home: &Path, text: &str) {
        std::fs::write(home.join("config.json"), text).unwrap();
    }

    #[test]
    fn members_of_channels_left_before_go_once_and_nothing_else_does() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let store = saved_for(&["here", "aside", "left"]);
        store.put_doc("prefs", "left", &json!({"a": 1})).unwrap();
        store
            .log_append("left", &[json!({"seq": 1, "body": "hi"})])
            .unwrap();
        config(
            h,
            r#"{"channels":{"a":{"roomId":"here"}},"aside":{"b":{"roomId":"aside"}}}"#,
        );
        assert_eq!(store.drop_left_members(h).unwrap(), 1);
        assert!(still_saved(&store, h, "here") && still_saved(&store, h, "aside"));
        assert!(!still_saved(&store, h, "left"));
        assert!(store.doc("prefs", "left").unwrap().is_some());
        assert_eq!(store.log_last("left").unwrap(), 1);
        config(h, r#"{"channels":{}}"#);
        assert_eq!(store.drop_left_members(h).unwrap(), 0, "only once");
        assert!(still_saved(&store, h, "here"));
    }

    #[test]
    fn no_members_go_while_config_cannot_be_read_whole_and_a_later_start_tries_again() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let store = saved_for(&["left"]);
        assert_eq!(store.drop_left_members(h).unwrap(), 0, "no file");
        for text in [
            "",
            "{",
            "[]",
            "{}",
            r#"{"channels":[]}"#,
            r#"{"channels":{"a":{"roomId":"here"},"b":{}}}"#,
            r#"{"channels":{"a":7}}"#,
            r#"{"channels":{"a":{"roomId":""}}}"#,
            r#"{"channels":{},"aside":7}"#,
            r#"{"channels":{},"aside":{"b":{"relay":"https://x"}}}"#,
        ] {
            config(h, text);
            assert_eq!(store.drop_left_members(h).unwrap(), 0, "{text}");
            assert!(still_saved(&store, h, "left"), "{text}");
        }
        config(h, r#"{"channels":{},"aside":null}"#);
        assert_eq!(store.drop_left_members(h).unwrap(), 1);
        assert!(!still_saved(&store, h, "left"));
    }

    #[test]
    fn a_channel_that_is_being_joined_keeps_its_members() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let store = saved_for(&["joining"]);
        config(h, r#"{"channels":{}}"#);
        let ash = Identity::generate("ash");
        super::super::key_files::save_identity(h, "joining", &ash).unwrap();
        assert_eq!(store.drop_left_members(h).unwrap(), 0);
        assert!(still_saved(&store, h, "joining"));

        let store = saved_for(&["joining"]);
        let left = json!({"channels": {}, "left": {"joining": [ash.pk]}});
        config(h, &left.to_string());
        assert_eq!(
            store.drop_left_members(h).unwrap(),
            1,
            "that key's member left"
        );
        assert!(!still_saved(&store, h, "joining"));
    }

    #[tokio::test]
    async fn reads_records_and_keeps_the_newest() {
        let owner = Identity::generate("owner");
        let wren = Identity::generate("wren");
        let key = kiwi_proto::crypto::new_channel_key();
        let mut a = Access {
            relay: "http://127.0.0.1:9".into(),
            room: "ROOM".into(),
            owner_pk: owner.pk.clone(),
            epoch: 0,
            keys: json!({"0": key}).as_object().cloned().unwrap(),
            id: wren.clone(),
        };
        let dir = tempfile::tempdir().unwrap();
        let store = Store::memory().unwrap();
        let row = |at| json!({"pk": wren.pk, "xpk": wren.xpk, "rec": sealed_record(&owner, &key, "ROOM", &wren, at), "e": 0, "active": 1});
        let got = members(&mut a, &store, dir.path(), &[row(10)], false).await;
        assert_eq!(got.len(), 1);
        assert_eq!(
            (got[0].name.as_str(), got[0].at, got[0].active),
            ("wren", 10, true)
        );

        // The relay serves an older record: the remembered one stands.
        let got = members(&mut a, &store, dir.path(), &[row(5)], false).await;
        assert_eq!(got[0].at, 10);

        // A record nobody can read, still active: listed as unverified.
        let stranger = Identity::generate("x");
        let bad =
            json!({"pk": stranger.pk, "xpk": stranger.xpk, "rec": "garbage", "e": 0, "active": 1});
        let got = members(&mut a, &store, dir.path(), &[bad], false).await;
        assert!(got[0].unverified && got[0].name.starts_with("unverified-"));
    }
}
