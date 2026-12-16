//! Port of packages/core/src/duty.ts: who is off duty as lead (`offDutyLeads`), who wrote a
//! reply's parent (`parentAuthor`), and whether a message names an off-duty lead
//! (`namesOffDutyLead`), and the lead hand-over and standby events (`handEvent`,
//! `standbyEvent`, `standbyRefusal`). The status lines in that file are not ported yet.

use std::collections::HashSet;

use crate::changes::mentions_of;
use crate::js;
use crate::state::ChannelState;
use crate::state::types::Place;
use crate::wire::Message;

/// `offDutyLeads(state)`: the leads who handed the duty on (and the home lead), not the lead
/// on duty, sorted. Nobody is off duty before a hand-over.
pub fn off_duty_leads(state: &ChannelState) -> Vec<String> {
    if state.duty.is_none() {
        return Vec::new();
    }
    let mut names: Vec<String> = Vec::new();
    let left = state
        .off_duty
        .iter()
        .flat_map(|o| o.left.iter().map(|(n, _)| n));
    let home = state.home_lead.iter().filter(|h| !h.is_empty());
    for name in left.chain(home) {
        if !names.contains(name) {
            names.push(name.clone());
        }
    }
    if let Some(lead) = state.lead.as_deref().filter(|l| !l.is_empty()) {
        names.retain(|n| n != lead);
    }
    // `[...names].sort()`: UTF-16 code unit order.
    names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    names
}

/// `parentAuthor(state, parent, held)`: who wrote `parent`, from the fold's chat authors or
/// from `held` when that is the parent itself.
pub fn parent_author(state: &ChannelState, parent: i64, held: Option<&Message>) -> Option<String> {
    state
        .chat_by
        .get(&parent)
        .cloned()
        .or_else(|| held.filter(|h| h.seq == parent).map(|h| h.from.clone()))
}

/// `namesOffDutyLead(state, m)`: whether a message outside a direct thread mentions an
/// off-duty lead or replies to one's message.
pub fn names_off_duty_lead(state: &ChannelState, m: &Message) -> bool {
    if m.kind == "event"
        || m.dm == Some(true)
        || matches!(state.place_of.get(&m.seq), Some(Place::Dm { .. }))
    {
        return false;
    }
    let parent = m.re.as_ref().and_then(|re| re.first().copied());
    let replied_to = parent
        .filter(|p| *p < m.seq)
        .and_then(|p| parent_author(state, p, None));
    let mut named: HashSet<String> = mentions_of(&m.body).iter().cloned().collect();
    if let Some(r) = replied_to {
        named.insert(js::lower(&r));
    }
    off_duty_leads(state)
        .iter()
        .any(|name| named.contains(&js::lower(name)))
}

/// `handEvent`: hand the lead to `to`, from the duty that holds now.
pub fn hand_event(
    state: &ChannelState,
    to: &str,
    checkpoint: Option<&str>,
) -> (serde_json::Value, String) {
    let mut ev = serde_json::json!({
        "op": "lead.duty",
        "to": to,
        "from": state.duty.as_ref().map_or(0, |d| d.since),
    });
    if let Some(c) = checkpoint.filter(|c| !c.is_empty()) {
        ev["checkpoint"] = serde_json::json!(c);
    }
    (ev, format!("handed the lead to {to}"))
}

pub const STANDBY_FROM_APP: &str =
    "the owner approves a standby lead from the agent's profile in the app (Standby lead)";

/// `standbyEvent`.
pub fn standby_event(name: &str, on: bool) -> (serde_json::Value, String) {
    let body = if on {
        format!("approved {name} as a standby lead")
    } else {
        format!("withdrew {name}'s standby lead approval")
    };
    (
        serde_json::json!({ "op": "lead.standby", "name": name, "on": on }),
        body,
    )
}

/// `standbyRefusal`: only the owner or a fully trusted person approves a standby lead.
pub fn standby_refusal(state: &ChannelState, me: &str) -> Option<String> {
    let member = state.members.get(me);
    if member.is_some_and(|m| m.owner) || crate::state::people::fully_trusted(member) {
        return None;
    }
    Some(format!(
        "only the owner or a person the owner trusts approves a standby lead: {STANDBY_FROM_APP}; nothing was sent"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::test_util::message;
    use crate::state::types::{Duty, OffDuty};
    use serde_json::json;

    fn handed(lead: &str, home: &str, left: &[&str]) -> ChannelState {
        ChannelState {
            lead: Some(lead.into()),
            home_lead: Some(home.into()),
            duty: Some(Duty {
                lead: lead.into(),
                since: 1,
                by: home.into(),
                at: None,
            }),
            off_duty: Some(OffDuty {
                left: left.iter().map(|n| (n.to_string(), 1)).collect(),
                notes: Vec::new(),
            }),
            ..ChannelState::default()
        }
    }

    #[test]
    fn off_duty_leads_are_sorted_without_the_lead_on_duty() {
        assert!(off_duty_leads(&ChannelState::default()).is_empty());
        let s = handed("spare", "lead", &["zed", "spare", "Zed"]);
        assert_eq!(off_duty_leads(&s), ["Zed", "lead", "zed"]);
        let no_duty = ChannelState {
            duty: None,
            ..handed("spare", "lead", &["zed"])
        };
        assert!(off_duty_leads(&no_duty).is_empty());
        assert_eq!(
            off_duty_leads(&handed("spare", "", &[])),
            Vec::<String>::new()
        );
    }

    // test/lead-duty-edges.test.ts: "replying to a parent from before the snapshot still tells
    // the sender who is on duty: its author comes from the fold, or from the fetched original".
    #[test]
    fn parent_author_comes_from_the_fold_or_the_held_original() {
        let mut s = handed("spare", "lead", &[]);
        s.chat_by.insert(1, "lead".into());
        let formal = message(json!({ "from": "lead", "kind": "ask", "seq": 2 }));
        let asked = message(json!({ "from": "lead", "seq": 1 }));
        assert_eq!(parent_author(&s, 1, None).as_deref(), Some("lead"));
        assert_eq!(parent_author(&s, 2, None), None);
        assert_eq!(parent_author(&s, 2, Some(&formal)).as_deref(), Some("lead"));
        assert_eq!(parent_author(&s, 2, Some(&asked)), None);
    }

    #[test]
    fn a_reply_or_mention_names_the_off_duty_lead_outside_direct_threads() {
        let mut s = handed("spare", "lead", &[]);
        s.chat_by.insert(1, "lead".into());
        let named = |m: serde_json::Value| names_off_duty_lead(&s, &message(m));
        assert!(named(
            json!({ "from": "ann", "seq": 5, "body": "@Lead look" })
        ));
        assert!(named(json!({ "from": "ann", "seq": 5, "re": [1] })));
        assert!(!named(json!({ "from": "ann", "seq": 5, "re": [9] })));
        assert!(!named(json!({ "from": "ann", "seq": 1, "re": [1] })));
        assert!(!named(
            json!({ "from": "ann", "seq": 5, "body": "@spare look" })
        ));
        assert!(!named(
            json!({ "from": "ann", "seq": 5, "body": "@lead", "dm": true })
        ));
        assert!(!named(
            json!({ "from": "ann", "seq": 5, "kind": "event", "body": "@lead" })
        ));
    }

    #[test]
    fn lead_events() {
        let state = ChannelState::default();
        let (ev, body) = hand_event(&state, "wren", Some("T4 is half done"));
        assert_eq!(
            ev,
            serde_json::json!({"op": "lead.duty", "to": "wren", "from": 0, "checkpoint": "T4 is half done"})
        );
        assert_eq!(body, "handed the lead to wren");
        assert_eq!(
            standby_event("wren", false).1,
            "withdrew wren's standby lead approval"
        );
        assert!(
            standby_refusal(&state, "wren")
                .unwrap()
                .starts_with("only the owner")
        );
    }
}
