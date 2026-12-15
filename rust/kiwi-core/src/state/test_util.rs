//! Small builders for the ported unit tests.

use serde_json::json;

use crate::state::types::{Member, Task};
use crate::wire_tmp::Message;

/// An active member of the given kind ("human", "agent" or "computer").
pub fn member(name: &str, kind: &str) -> Member {
    serde_json::from_value(json!({
        "name": name, "kind": kind, "pk": format!("pk-{name}"), "scopes": [],
        "owner": false, "joined": 0, "active": true, "lastSeen": 0, "messages": 0,
    }))
    .unwrap()
}

/// A task with an owner and a state.
pub fn task(id: i64, owner: &str, state: &str) -> Task {
    serde_json::from_value(json!({
        "id": id, "title": format!("task {id}"), "state": state, "owner": owner,
        "createdBy": owner, "createdAt": 0, "updatedAt": 0, "notes": [], "workedBy": [], "rounds": [],
    }))
    .unwrap()
}

/// A message from JSON, with the fields every message carries filled in.
pub fn message(fields: serde_json::Value) -> Message {
    let mut m =
        json!({ "v": 1, "id": "x", "kind": "msg", "body": "", "ts": 0, "seq": 0, "sigOk": true });
    for (k, v) in fields.as_object().unwrap() {
        m[k] = v.clone();
    }
    serde_json::from_value(m).unwrap()
}
