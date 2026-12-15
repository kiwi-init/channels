//! Port of packages/core/src/state/lead.ts.

use crate::js;
use crate::state::compact::{HANDOVER_OPEN, unnamed_asks, unnamed_tasks};
use crate::state::types::{ChannelState, Task};
use crate::wire_tmp::{CHECKPOINT_MAX_LENGTH, TaskState};

const PREFIX: &str = "lead checkpoint/";

pub fn handover_checkpoint_refusal<'a>(
    text: Option<&str>,
    tasks: impl IntoIterator<Item = &'a Task>,
    open_asks: impl IntoIterator<Item = i64>,
    open: Option<&[TaskState]>,
) -> Option<String> {
    let text = match text {
        Some(t) if !js::trim(t).is_empty() => t,
        _ => {
            return Some(
                "the lead on duty hands over with a checkpoint: where the channel stands (kiwi lead hand NAME --file checkpoint.md)"
                    .into(),
            );
        }
    };
    let len = js::len(text);
    if len > CHECKPOINT_MAX_LENGTH {
        return Some(format!(
            "a handover checkpoint holds at most {CHECKPOINT_MAX_LENGTH} characters; this one has {len}"
        ));
    }
    let left: Vec<String> = unnamed_tasks(text, tasks, open)
        .into_iter()
        .map(|id| format!("T{id}"))
        .chain(
            unnamed_asks(text, open_asks)
                .into_iter()
                .map(|seq| format!("#{seq}")),
        )
        .collect();
    if left.is_empty() {
        None
    } else {
        Some(format!(
            "a handover checkpoint names everything still open, each task (T7) and question (#123) by its id; this one leaves out {}",
            left.join(", ")
        ))
    }
}

/// Reads `tasks` and `openAsks`.
pub fn sender_checkpoint_refusal(text: Option<&str>, state: &ChannelState) -> Option<String> {
    handover_checkpoint_refusal(
        text,
        state.tasks.values(),
        state.open_asks.iter().map(|m| m.seq),
        Some(HANDOVER_OPEN),
    )
}

pub fn lead_checkpoint_key(name: &str) -> String {
    format!("{PREFIX}{name}")
}

pub fn lead_checkpoint_key_refusal(key: &str, from: &str, ttl: Option<i64>) -> Option<String> {
    let rest = key.strip_prefix(PREFIX)?;
    if key != lead_checkpoint_key(from) {
        let who = if rest.is_empty() { "nobody" } else { rest };
        return Some(format!("only {who} writes {key}"));
    }
    ttl.map(|_| "a lead checkpoint never expires".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wire_tmp::Message;
    use serde_json::json;

    fn task(id: i64, state: &str) -> Task {
        serde_json::from_value(json!({
            "id": id, "title": format!("task {id}"), "state": state, "createdBy": "jow",
            "createdAt": 1, "updatedAt": 1, "notes": [], "workedBy": [], "rounds": [],
        }))
        .unwrap()
    }

    fn ask(seq: i64) -> Message {
        serde_json::from_value(json!({
            "v": 1, "id": format!("q{seq}"), "from": "jow", "kind": "ask",
            "body": "Ship 2.0 today?", "seq": seq, "sigOk": true,
        }))
        .unwrap()
    }

    fn channel(tasks: &[(i64, &str)], asks: &[i64]) -> ChannelState {
        ChannelState {
            tasks: tasks.iter().map(|&(id, st)| (id, task(id, st))).collect(),
            open_asks: asks.iter().map(|&s| ask(s)).collect(),
            ..Default::default()
        }
    }

    // lead-duty-printout.test.ts: the sender's checkpoint names every task in flight,
    // landing ones too, and leaves out the done
    #[test]
    fn a_checkpoint_names_every_task_in_flight() {
        let before = channel(
            &[
                (1, "todo"),
                (2, "doing"),
                (3, "review"),
                (4, "landing"),
                (5, "done"),
            ],
            &[],
        );
        let refused = sender_checkpoint_refusal(Some("nothing named"), &before).unwrap();
        assert!(refused.contains("leaves out T1, T2, T3, T4"));
        assert!(!refused.contains("T5"));
        assert_eq!(
            sender_checkpoint_refusal(Some("T1 T2 T3 T4"), &before),
            None
        );
        assert_eq!(
            handover_checkpoint_refusal(Some("T1 T2 T3"), before.tasks.values(), [], None),
            None
        );
    }

    // lead-duty-printout.test.ts: "a checkpoint missing two tasks and one question is
    // refused with all three ids in one message; a complete one is accepted"
    #[test]
    fn a_checkpoint_missing_tasks_and_a_question_is_refused() {
        let s = channel(&[(1, "doing"), (2, "doing")], &[3]);
        assert_eq!(
            sender_checkpoint_refusal(Some("where we stand"), &s).as_deref(),
            Some(
                "a handover checkpoint names everything still open, each task (T7) and question (#123) by its id; this one leaves out T1, T2, #3"
            )
        );
        assert_eq!(
            sender_checkpoint_refusal(Some("T1 and T2 are being built; #3 waits for jow."), &s),
            None
        );
        assert!(
            sender_checkpoint_refusal(Some("  "), &s)
                .unwrap()
                .starts_with("the lead on duty")
        );
    }

    #[test]
    fn only_the_lead_writes_its_checkpoint() {
        assert_eq!(lead_checkpoint_key_refusal("other", "ann", Some(1)), None);
        assert_eq!(
            lead_checkpoint_key_refusal("lead checkpoint/ann", "ann", None),
            None
        );
        assert_eq!(
            lead_checkpoint_key_refusal("lead checkpoint/ann", "ann", Some(5)).as_deref(),
            Some("a lead checkpoint never expires")
        );
        assert_eq!(
            lead_checkpoint_key_refusal("lead checkpoint/", "ann", None).as_deref(),
            Some("only nobody writes lead checkpoint/")
        );
    }
}
