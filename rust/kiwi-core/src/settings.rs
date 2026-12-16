//! Port of packages/core/src/client/settings.ts: reading the floors out of the channel's
//! settings (`rooms()` and `guard()`), the fold's `rooms_floor` and `guard_floor`.
//!
//! The settings are an object the owner signs and seals. The caller opens it and checks it
//! is the owner's (`what` "channel-settings", this room, the owner's `pk` and signature, not
//! older than settings already seen); these read the opened object, `Value::Null` for none.
//!
//! One difference: TypeScript tests a room's `id` with `ROOM_ID_RE.test`, which turns a
//! non-text id into text first (`123`, `null`, and a missing id as "undefined", all pass)
//! and keeps the entry with that id; here an entry without a text id is dropped.

use serde_json::Value;

use crate::js;
use crate::member_record::integer;
use crate::state::repos::repos_of;
use crate::state::types::{CharterFloor, FloorRoom, GuardFloor, HoldFloor, ReposFloor, RoomsFloor};
use crate::wire::{MAX_CHARTER, MAX_ROOM_NAME, room_id_ok, truthy};

const MAX_HOLD_NOTE: usize = 500;

/// `rooms()`: the rooms the owner's settings list, from `since` on.
pub fn rooms(settings: &Value) -> Option<RoomsFloor> {
    let r = settings.get("rooms")?;
    if !truthy(Some(r)) {
        return None;
    }
    let list = r.get("list")?.as_array()?;
    let since = integer(r.get("since"))?;
    let list = list
        .iter()
        .filter_map(|x| {
            let id = x.get("id")?.as_str()?;
            let name = x.get("name")?.as_str()?;
            room_id_ok(id).then(|| FloorRoom {
                id: id.to_string(),
                name: Value::String(js::slice_to(name, MAX_ROOM_NAME).to_string()),
            })
        })
        .collect();
    Some(RoomsFloor { list, since })
}

/// `guard()`: the charter, hold and repos the owner's settings set, each from its `since`
/// on; None when they set none of them.
pub fn guard(settings: &Value) -> Option<GuardFloor> {
    if !truthy(Some(settings)) {
        return None;
    }
    let c = settings.get("charter").filter(|c| truthy(Some(c)));
    let charter = c.and_then(|c| {
        let text = match c.get("text")? {
            Value::Null => None,
            Value::String(t) => Some(js::slice_to(t, MAX_CHARTER).to_string()),
            _ => return None,
        };
        Some(CharterFloor {
            text,
            since: integer(c.get("since"))?,
        })
    });
    let h = settings.get("hold").filter(|h| truthy(Some(h)));
    let hold = h.and_then(|h| {
        Some(HoldFloor {
            on: h.get("on")?.as_bool()?,
            note: h
                .get("note")
                .and_then(Value::as_str)
                .map(|n| js::slice_to(n, MAX_HOLD_NOTE).to_string()),
            since: integer(h.get("since"))?,
        })
    });
    let r = settings.get("repos").filter(|r| truthy(Some(r)));
    let repos = r.and_then(|r| {
        let list = r.get("list")?.as_array()?;
        Some(ReposFloor {
            list: repos_of(list).into_iter().map(Value::String).collect(),
            since: integer(r.get("since"))?,
        })
    });
    if charter.is_none() && hold.is_none() && repos.is_none() {
        return None;
    }
    Some(GuardFloor {
        charter,
        hold,
        repos: repos.map(Some),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn rooms_keep_only_well_formed_entries_with_names_cut_to_size() {
        let s = json!({"rooms": {"list": [
            {"id": "general", "name": "General"},
            {"id": "Bad", "name": "x"},
            {"id": "r1", "name": 3},
            null,
            {"id": "r2", "name": "n".repeat(50)},
        ], "since": 4}});
        let got = rooms(&s).unwrap();
        assert_eq!(got.since, 4);
        assert_eq!(
            got.list.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            ["general", "r2"]
        );
        assert_eq!(got.list[1].name, json!("n".repeat(40)));
        assert_eq!(rooms(&json!({"rooms": {"list": [], "since": 1.5}})), None);
        assert_eq!(rooms(&json!({"rooms": {"list": {}, "since": 1}})), None);
        assert_eq!(rooms(&json!({})), None);
        assert_eq!(rooms(&Value::Null), None);
    }

    #[test]
    fn guard_reads_each_floor_on_its_own() {
        let s = json!({
            "charter": {"text": null, "since": 3},
            "hold": {"on": "yes", "since": 2},
            "repos": {"list": ["a/b", "A/B", "nope", 4], "since": 9},
        });
        let g = guard(&s).unwrap();
        assert_eq!(
            g.charter,
            Some(CharterFloor {
                text: None,
                since: 3
            })
        );
        assert_eq!(g.hold, None);
        assert_eq!(
            g.repos,
            Some(Some(ReposFloor {
                list: vec![json!("a/b")],
                since: 9
            }))
        );
        let g = guard(&json!({"hold": {"on": true, "note": "n".repeat(600), "since": 1}})).unwrap();
        assert_eq!(g.hold.unwrap().note.unwrap().len(), 500);
        assert_eq!(g.repos, None);
        assert_eq!(guard(&json!({"charter": {"text": 5, "since": 1}})), None);
        assert_eq!(guard(&Value::Null), None);
    }
}
