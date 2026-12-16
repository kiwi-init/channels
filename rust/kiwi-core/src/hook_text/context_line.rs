//! Port of src/hooks/context-line.ts (the text and the rule): when an agent's context
//! crosses the line, and the nudge that asks it for its checkpoints. The over-line marker
//! file (`overLine`, `noteOverLine`) is the caller's; `crossing` takes what it says.

use crate::ChannelState;
use crate::agent_brief::commands;
use crate::format::tokens_word;
use crate::state::tasks::task_id;
use crate::wire::TaskState;

/// `CONTEXT_LINE` (packages/core/src/protocol.ts): the context size, in tokens, past which
/// an agent is asked for its checkpoints.
pub const CONTEXT_LINE: i64 = 250_000;

const NUDGE_IDS: usize = 8;

/// `Crossing`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
pub struct Crossing {
    pub nudge: bool,
    pub over: bool,
}

/// `crossing`: a nudge once per crossing. `used` is the context's tokens (`None` when the
/// transcript said nothing); `over` is whether the over-line marker is there.
pub fn crossing(used: Option<i64>, over: bool) -> Crossing {
    let Some(used) = used else {
        return Crossing { nudge: false, over };
    };
    if used < CONTEXT_LINE {
        return Crossing {
            nudge: false,
            over: false,
        };
    }
    Crossing {
        nudge: !over,
        over: true,
    }
}

/// `openTasksOf`: the seat's own tasks that aren't done or archived, by id.
pub fn open_tasks_of(state: &ChannelState, me: &str) -> Vec<i64> {
    let mut ids: Vec<i64> = state
        .tasks
        .values()
        .filter(|t| {
            t.owner.as_deref() == Some(me) && t.state != TaskState::Done && t.archived != Some(true)
        })
        .map(|t| t.id)
        .collect();
    ids.sort_unstable();
    ids
}

/// `T1, T2 … and N more`.
pub(crate) fn named_tasks(tasks: &[i64], most: usize) -> String {
    let named: Vec<String> = tasks.iter().take(most).map(|&t| task_id(t)).collect();
    if tasks.len() > named.len() {
        format!(
            "{} and {} more",
            named.join(", "),
            tasks.len() - named.len()
        )
    } else {
        named.join(", ")
    }
}

/// `nudgeText`: the full nudge, for context at `used` tokens. `None` with nothing to ask.
/// (TS takes `ContextUse`; only its `used` counts. TS default for `lead`: false.)
pub fn nudge_text(used: i64, tasks: &[i64], mc: &str, lead: bool) -> Option<String> {
    let first = tasks.first();
    if first.is_none() && !lead {
        return None;
    }
    let mut asks = Vec::new();
    if let Some(&first) = first {
        asks.push(format!(
            "where each of your open tasks stands ({}) with `{}`: branch, last commit, done, next, traps",
            named_tasks(tasks, NUDGE_IDS),
            commands::checkpoint(mc, &task_id(first))
        ));
    }
    if lead {
        asks.push(format!(
            "where the channel stands as you lead it with `{}`: every open task (T7) and question (#123) by its id, what you're waiting on and from whom, decisions in flight, what comes next, traps",
            commands::lead_checkpoint(mc)
        ));
    }
    Some(format!(
        "Your context is at {} tokens, past the {} line. Before you end this turn, write {}. A new session of yours starts from it.",
        tokens_word(used as f64),
        tokens_word(CONTEXT_LINE as f64),
        asks.join("; and ")
    ))
}

/// `nudgeShort`: the nudge for when the full one doesn't fit.
pub fn nudge_short(tasks: &[i64], mc: &str, lead: bool) -> Option<String> {
    let first = tasks.first();
    if first.is_none() && !lead {
        return None;
    }
    let mut runs = Vec::new();
    if let Some(&first) = first {
        runs.push(format!(
            "`{}` for each open task",
            commands::checkpoint(mc, &task_id(first))
        ));
    }
    if lead {
        runs.push(format!("`{}`", commands::lead_checkpoint(mc)));
    }
    Some(format!(
        "Past the {} context line: before you end this turn, run {}.",
        tokens_word(CONTEXT_LINE as f64),
        runs.join(" and ")
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    // context-line.test.ts: "thousands as k, a million and up as M, rounding never shows 1000k"
    #[test]
    fn tokens_in_words() {
        assert_eq!(tokens_word(400.0), "400");
        assert_eq!(tokens_word(262_431.0), "262k");
        assert_eq!(tokens_word(CONTEXT_LINE as f64), "250k");
        assert_eq!(tokens_word(999_600.0), "1M");
        assert_eq!(tokens_word(1_000_000.0), "1M");
        assert_eq!(tokens_word(1_250_000.0), "1.3M");
        assert_eq!(tokens_word(1_750_000.0), "1.8M");
        assert_eq!(tokens_word(1_350_000.0), "1.4M");
    }

    // "the open tasks are the seat's own that aren't done or archived"
    #[test]
    fn open_tasks_are_the_seats_own() {
        let task = |id: i64, owner: &str, state: &str, archived: bool| {
            let mut t = serde_json::json!({
                "id": id, "title": format!("t{id}"), "owner": owner, "state": state, "notes": [],
                "createdBy": owner, "createdAt": 0, "updatedAt": 0, "workedBy": [], "rounds": []
            });
            if archived {
                t["archived"] = true.into();
            }
            serde_json::from_value::<crate::state::Task>(t).unwrap()
        };
        let mut state = ChannelState::default();
        for t in [
            task(3, "ana", "doing", false),
            task(1, "ana", "doing", false),
            task(2, "bo", "doing", false),
            task(4, "ana", "done", false),
            task(5, "ana", "doing", true),
        ] {
            state.tasks.insert(t.id, t);
        }
        assert_eq!(open_tasks_of(&state, "ana"), [1, 3]);
    }

    // context-line.test.ts: "a nudge once per crossing"
    #[test]
    fn a_nudge_once_per_crossing() {
        let c = |nudge, over| Crossing { nudge, over };
        assert_eq!(crossing(Some(CONTEXT_LINE - 1), false), c(false, false));
        assert_eq!(crossing(Some(CONTEXT_LINE), false), c(true, true));
        assert_eq!(crossing(Some(CONTEXT_LINE + 50_000), true), c(false, true));
        assert_eq!(crossing(Some(120_000), true), c(false, false));
        assert_eq!(crossing(None, true), c(false, true));
        assert_eq!(crossing(None, false), c(false, false));
    }

    // "names the context, the line, each open task and the command for the first"
    #[test]
    fn names_the_context_and_tasks() {
        let text = nudge_text(262_000, &[7, 9], "kiwi --as ana", false).unwrap();
        assert!(text.contains("Your context is at 262k tokens, past the 250k line."));
        assert!(text.contains("(T7, T9)"));
        assert!(text.contains("`kiwi --as ana task checkpoint T7 --file note.md`"));
    }

    // "past eight tasks it counts the rest; with no open task there is nothing to ask"
    #[test]
    fn past_eight_it_counts() {
        let ten: Vec<i64> = (1..=10).collect();
        assert!(
            nudge_text(300_000, &ten, "kiwi", false)
                .unwrap()
                .contains("T1, T2, T3, T4, T5, T6, T7, T8 and 2 more")
        );
        assert_eq!(nudge_text(300_000, &[], "kiwi", false), None);
    }

    // "the lead is asked for its lead checkpoint, alone or after its open tasks"
    #[test]
    fn the_lead_is_asked() {
        let alone = nudge_text(300_000, &[], "kiwi --as ana", true).unwrap();
        assert!(alone.contains("Your context is at 300k tokens, past the 250k line. Before you end this turn, write where the channel stands as you lead it with `kiwi --as ana task checkpoint lead --file note.md`"));
        assert!(!alone.contains("open tasks"));
        let both = nudge_text(300_000, &[7], "kiwi", true).unwrap();
        assert!(both.contains("(T7) with `kiwi task checkpoint T7 --file note.md`"));
        assert!(both.contains("; and where the channel stands as you lead it with `kiwi task checkpoint lead --file note.md`"));
    }

    // "the short nudge ... still names every command and is far shorter"
    #[test]
    fn the_short_nudge() {
        assert_eq!(nudge_short(&[], "kiwi", false), None);
        assert_eq!(
            nudge_short(&[7, 9], "kiwi", false).unwrap(),
            "Past the 250k context line: before you end this turn, run `kiwi task checkpoint T7 --file note.md` for each open task."
        );
        assert_eq!(
            nudge_short(&[], "kiwi", true).unwrap(),
            "Past the 250k context line: before you end this turn, run `kiwi task checkpoint lead --file note.md`."
        );
        let short = nudge_short(&[7], "kiwi --as ana", true).unwrap();
        assert!(short.contains("`kiwi --as ana task checkpoint T7 --file note.md` for each open task and `kiwi --as ana task checkpoint lead --file note.md`"));
        assert!(
            short.len() * 2
                < nudge_text(300_000, &[7], "kiwi --as ana", true)
                    .unwrap()
                    .len()
        );
    }
}
