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
