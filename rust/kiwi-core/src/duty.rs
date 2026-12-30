//! Port of packages/core/src/duty.ts: who is off duty as lead (`offDutyLeads`), who wrote a
//! reply's parent (`parentAuthor`), and whether a message names an off-duty lead
//! (`namesOffDutyLead`), and the lead hand-over and standby events (`handEvent`,
//! `standbyEvent`, `standbyRefusal`), and the hand-over lines (`takenOverLines`, `offDutyLines`,
//! `handLines`, `heldSteps`).

use std::collections::HashSet;

use crate::changes::mentions_of;
use crate::clock::{clock_of, nudges_due};
use crate::format::ago;
use crate::js;
use crate::lead_lines::duty_lines;
use crate::membership::inline_text;
use crate::room_rules::sent_here;
use crate::state::ChannelState;
use crate::state::asks::handed_to;
use crate::state::compact::HANDOVER_OPEN;
use crate::state::rooms::OUTSIDE_ROOM;
use crate::state::types::{DutyNote, LandingStep, Place, StepProgress, Task};
use crate::steps::{hold_of, span_text, step_text};
use crate::wire::{Message, TaskState};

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

fn section(title: &str, rows: &[String]) -> Vec<String> {
    let head = if rows.is_empty() {
        format!("  {title}: none")
    } else {
        format!("  {title}:")
    };
    std::iter::once(head)
        .chain(rows.iter().map(|r| format!("    {r}")))
        .collect()
}

pub struct HeldStep<'a> {
    pub task: &'a Task,
    pub step: &'a LandingStep,
    pub reason: &'a str,
    pub by: &'a str,
    pub seq: i64,
}

/// `heldSteps(state)`: the open steps on open tasks that are held, oldest hold first.
pub fn held_steps(state: &ChannelState) -> Vec<HeldStep<'_>> {
    let mut out = Vec::new();
    for task in state.tasks.values() {
        if task.state == TaskState::Done || task.archived == Some(true) {
            continue;
        }
        for step in task.steps.iter().flatten() {
            if !matches!(step.progress, StepProgress::Open { .. }) {
                continue;
            }
            if let Some((reason, by, seq)) = hold_of(step) {
                out.push(HeldStep {
                    task,
                    step,
                    reason,
                    by,
                    seq,
                });
            }
        }
    }
    out.sort_by_key(|h| h.seq);
    out
}

fn hold_line(h: &HeldStep) -> String {
    format!(
        "T{} step {}, held by {} (#{}): {}",
        h.task.id,
        inline_text(&step_text(&h.step.id, &h.step.words), 80),
        inline_text(h.by, 40),
        h.seq,
        inline_text(h.reason, 120)
    )
}

fn lead_steps(state: &ChannelState, me: &str, now: i64) -> Vec<String> {
    let due: HashSet<i64> = nudges_due(state, now)
        .into_iter()
        .filter(|d| d.step == 2 && d.to.as_deref() == Some(me))
        .map(|d| d.task)
        .collect();
    state
        .tasks
        .values()
        .filter(|t| t.state != TaskState::Done && t.archived != Some(true))
        .filter_map(|t| {
            let clock = clock_of(state, t, now);
            let quiet = clock.as_ref().map_or(String::new(), |c| {
                format!(
                    ", quiet {} with {}",
                    span_text(c.quiet),
                    inline_text(&c.mover, 40)
                )
            });
            let title = inline_text(&t.title, 80);
            match &clock {
                Some(c) if c.paged && c.step == 2 => {
                    Some(format!("T{} {title}{quiet}: told to the Lead", t.id))
                }
                _ if due.contains(&t.id) => {
                    Some(format!("T{} {title}{quiet}: the Lead's step is due", t.id))
                }
                _ => None,
            }
        })
        .collect()
}

/// `takenOverLines(state, me, now)`: what the lead on duty finds when they take over.
pub fn taken_over_lines(state: &ChannelState, me: &str, now: i64) -> Vec<String> {
    let mut lines = vec!["Taken over as the lead on duty:".to_string()];
    lines.push(match &state.checkpoint {
        Some(cp) => format!(
            "  checkpoint by {}, {} (#{}): {}",
            inline_text(&cp.by, 40),
            ago(cp.at, now),
            cp.seq,
            inline_text(&cp.text, 300)
        ),
        None => "  checkpoint: none yet".to_string(),
    });
    let handed = handed_to(state, me);
    let handed_text = if handed.is_empty() {
        "none".to_string()
    } else {
        handed
            .iter()
            .map(|h| format!("#{}", h.ask.seq))
            .collect::<Vec<_>>()
            .join(", ")
    };
    lines.push(format!("  decisions handed to the Lead: {handed_text}"));
    let open: HashSet<i64> = state.open_asks.iter().map(|a| a.seq).collect();
    let owned: Vec<String> = state
        .lead_owned
        .iter()
        .filter(|(seq, _)| open.contains(*seq))
        .map(|(seq, o)| {
            let to: Vec<String> = o.to.iter().map(|n| inline_text(n, 40)).collect();
            format!(
                "#{seq} to {}, asked by {}",
                to.join(", "),
                inline_text(&o.author, 40)
            )
        })
        .collect();
    lines.extend(section(
        "asks the Lead put to people, not answered yet",
        &owned,
    ));
    lines.extend(section(
        "the clock's steps for the Lead",
        &lead_steps(state, me, now),
    ));
    let holds: Vec<String> = held_steps(state).iter().map(hold_line).collect();
    lines.extend(section("holds", &holds));
    let tasks: Vec<String> = state
        .tasks
        .values()
        .filter(|t| t.archived != Some(true) && HANDOVER_OPEN.contains(&t.state))
        .map(|t| {
            format!(
                "T{} {}: {}, {}",
                t.id,
                inline_text(&t.title, 80),
                t.state.as_str(),
                t.owner
                    .as_deref()
                    .map_or("no owner".to_string(), |o| inline_text(o, 40))
            )
        })
        .collect();
    lines.extend(section("tasks in flight", &tasks));
    lines
}

fn duty_note_seq(n: &DutyNote) -> i64 {
    match n {
        DutyNote::Answer { seq, .. }
        | DutyNote::Hold { seq, .. }
        | DutyNote::Unhold { seq, .. }
        | DutyNote::Ticked { seq, .. }
        | DutyNote::Closed { seq, .. } => *seq,
    }
}

fn said_to(state: &ChannelState, me: &str, room: Option<&str>, said: &str) -> String {
    match room {
        None => String::new(),
        Some(room) if !sent_here(state, room, me) => format!(": {OUTSIDE_ROOM}"),
        Some(_) if said.is_empty() => String::new(),
        Some(_) => format!(": {said}"),
    }
}

/// `offDutyLines(state, me, since, until)`: what happened while the lead was off duty.
pub fn off_duty_lines(state: &ChannelState, me: &str, since: i64, until: i64) -> Vec<String> {
    let notes: Vec<&DutyNote> = state
        .off_duty
        .iter()
        .flat_map(|o| o.notes.iter())
        .filter(|n| {
            let seq = duty_note_seq(n);
            seq > since && seq <= until
        })
        .collect();
    let mut answered = Vec::new();
    let mut holds = Vec::new();
    let mut closed: Vec<(i64, String)> = Vec::new();
    let mut ticked: Vec<(i64, i64)> = Vec::new();
    for n in &notes {
        match n {
            DutyNote::Answer {
                ask,
                by,
                seq,
                said,
                room,
            } => answered.push(format!(
                "#{ask}, answered by {} (#{seq}){}",
                inline_text(by, 40),
                said_to(state, me, room.as_deref(), said)
            )),
            DutyNote::Hold {
                task,
                step,
                by,
                seq,
                reason,
            } => holds.push(format!(
                "T{task} {step} held by {}: {} (#{seq})",
                inline_text(by, 40),
                inline_text(reason, 120)
            )),
            DutyNote::Unhold {
                task,
                step,
                by,
                seq,
            } => holds.push(format!(
                "T{task} {step} lifted by {} (#{seq})",
                inline_text(by, 40)
            )),
            DutyNote::Closed { task, title, .. } => {
                let text = format!("T{task} {}", inline_text(title, 80));
                match closed.iter_mut().find(|(t, _)| t == task) {
                    Some(slot) => slot.1 = text,
                    None => closed.push((*task, text)),
                }
            }
            DutyNote::Ticked { ask, boxes, .. } => {
                match ticked.iter_mut().find(|(a, _)| a == ask) {
                    Some(slot) => slot.1 += boxes,
                    None => ticked.push((*ask, *boxes)),
                }
            }
        }
    }
    let closed_rows: Vec<String> = closed.into_iter().map(|(_, text)| text).collect();
    let specs: Vec<String> = ticked
        .into_iter()
        .map(|(ask, n)| {
            format!(
                "spec #{ask}: {n} {} ticked",
                if n == 1 { "box" } else { "boxes" }
            )
        })
        .collect();
    let mut lines = vec![format!("While off duty (#{since} to #{until}):")];
    lines.extend(section("asks answered", &answered));
    lines.extend(section("holds placed or lifted", &holds));
    lines.extend(section("tasks closed", &closed_rows));
    lines.extend(section("specs ticked", &specs));
    lines
}

/// `handLines(after, me, name, seq, now)`: the duty, the take-over, and the off-duty notes after a hand-over.
pub fn hand_lines(after: &ChannelState, me: &str, name: &str, seq: i64, now: i64) -> Vec<String> {
    let mut lines = duty_lines(after);
    let lead = after.lead.as_deref().unwrap_or(name);
    lines.extend(taken_over_lines(after, lead, now));
    let left = after.off_duty.as_ref().and_then(|o| {
        o.left
            .iter()
            .find(|(who, _)| who == name)
            .map(|(_, at)| *at)
    });
    if let Some(left) = left.filter(|l| *l < seq) {
        lines.extend(off_duty_lines(after, me, left, seq));
    }
    lines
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
    fn an_answer_in_a_members_only_room_is_read_by_its_members_alone() {
        let answer = |seq: i64, said: &str, room: Option<&str>| {
            serde_json::from_value::<DutyNote>(json!({
                "kind": "answer", "ask": 3, "by": "spare", "seq": seq, "said": said, "room": room,
            }))
            .unwrap()
        };
        let mut s = handed("lead", "lead", &["lead"]);
        for room in [
            json!({ "id": "general", "name": "general", "createdBy": null, "at": 0 }),
            json!({ "id": "hut", "name": "hut", "createdBy": "jon", "at": 0,
                "members": [{ "name": "spare", "pk": "s" }] }),
        ] {
            let id = room["id"].as_str().unwrap().to_owned();
            s.rooms.insert(id, serde_json::from_value(room).unwrap());
        }
        s.off_duty.as_mut().unwrap().notes = vec![
            answer(6, "under the blue pot", Some("hut")),
            answer(7, "eu-west-3", Some("general")),
            answer(8, "from an older snapshot", None),
        ];
        let answers = |me: &str| hand_lines(&s, me, "lead", 9, 0).join("\n");
        let line = |seq: i64, said: &str| format!("#3, answered by spare (#{seq}){said}\n");
        for (me, hut) in [
            ("spare", ": under the blue pot"),
            ("zed", ": from a room you are not in"),
        ] {
            let lines = answers(me);
            assert!(lines.contains(&line(6, hut)), "{me}: {lines}");
            assert!(lines.contains(&line(7, ": eu-west-3")), "{me}: {lines}");
            assert!(lines.contains(&line(8, "")), "{me}: {lines}");
        }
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
