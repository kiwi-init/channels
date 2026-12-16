//! Port of src/hooks/checkpoint-ask.ts (the text): what a checkpoint request says at the
//! turn boundary, and the mark that keeps it from being shown twice. The mark file
//! (`owedShown`, `noteOwedShown`) is the caller's.

use crate::agent_brief::commands;
use crate::hook_text::context_line::named_tasks;
use crate::state::checkpoint_asks::Owed;
use crate::state::tasks::task_id;

const NAMED_TASKS: usize = 8;

/// `owedMark`: what was owed when the request was shown: `seq:tasks:lead`.
pub fn owed_mark(owed: &Owed) -> String {
    let tasks: Vec<String> = owed.tasks.iter().map(i64::to_string).collect();
    format!(
        "{}:{}:{}",
        owed.ask.seq,
        tasks.join(","),
        if owed.lead { "lead" } else { "" }
    )
}

fn asker(owed: &Owed) -> String {
    if owed
        .ask
        .occurrence
        .as_deref()
        .is_some_and(|o| !o.is_empty())
    {
        format!("The daily checkpoint request (#{})", owed.ask.seq)
    } else {
        format!("{} (#{})", owed.ask.by, owed.ask.seq)
    }
}

/// `owedText`: the request, naming each missing task and the command for the first.
/// `None` when nothing is owed.
pub fn owed_text(owed: &Owed, mc: &str) -> Option<String> {
    let first = owed.tasks.first();
    if first.is_none() && !owed.lead {
        return None;
    }
    let mut asks = Vec::new();
    if let Some(&first) = first {
        asks.push(format!(
            "where each of {} stands with `{}`: branch, last commit, done, next, traps",
            named_tasks(&owed.tasks, NAMED_TASKS),
            commands::checkpoint(mc, &task_id(first))
        ));
    }
    if owed.lead {
        asks.push(format!(
            "where the channel stands as you lead it with `{}`",
            commands::lead_checkpoint(mc)
        ));
    }
    Some(format!(
        "{} asks for your checkpoints. Before you end this turn, write {}. It shows as saved once each one is stored.",
        asker(owed),
        asks.join("; and ")
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::CheckpointAsk;

    fn ask() -> CheckpointAsk {
        CheckpointAsk {
            seq: 40,
            at: 1,
            by: "jon".into(),
            asks: vec![],
            unreachable: vec![],
            occurrence: None,
        }
    }

    fn owed(ask: &CheckpointAsk, tasks: &[i64], lead: bool) -> Option<String> {
        owed_text(
            &Owed {
                ask,
                tasks: tasks.to_vec(),
                lead,
            },
            "kiwi",
        )
    }

    // checkpoint-ask-hook.test.ts: "names each missing task, the command for the first, and who asked"
    #[test]
    fn names_each_missing_task() {
        let a = ask();
        let text = owed(&a, &[3, 5], false).unwrap();
        assert!(text.contains("jon (#40) asks for your checkpoints"));
        assert!(text.contains("T3, T5"));
        assert!(text.contains("`kiwi task checkpoint T3 --file note.md`"));
        assert!(!text.contains("task checkpoint lead"));
    }

    // "a lead owes its channel checkpoint, alone or after its tasks"
    #[test]
    fn a_lead_owes_its_checkpoint() {
        let a = ask();
        assert!(
            owed(&a, &[], true)
                .unwrap()
                .contains("`kiwi task checkpoint lead --file note.md`")
        );
        let both = owed(&a, &[7], true).unwrap();
        assert!(both.contains("T7"));
        assert!(both.contains("task checkpoint lead"));
    }

    // "the daily request says so; past eight tasks it counts the rest; with nothing owed there's no text"
    #[test]
    fn daily_and_counts() {
        let daily = CheckpointAsk {
            occurrence: Some("2026-11-16T18:00".into()),
            ..ask()
        };
        assert!(
            owed(&daily, &[1], false)
                .unwrap()
                .contains("The daily checkpoint request (#40)")
        );
        let a = ask();
        let ten: Vec<i64> = (1..=10).collect();
        assert!(owed(&a, &ten, false).unwrap().contains("T8 and 2 more"));
        assert_eq!(owed(&a, &[], false), None);
    }

    // "the same missing set isn't shown twice ..." / "a new request with the same tasks is a new mark"
    #[test]
    fn marks() {
        let a = ask();
        let both = owed_mark(&Owed {
            ask: &a,
            tasks: vec![3, 5],
            lead: false,
        });
        let one = owed_mark(&Owed {
            ask: &a,
            tasks: vec![5],
            lead: false,
        });
        assert_eq!(both, "40:3,5:");
        assert_ne!(one, both);
        let next = CheckpointAsk { seq: 41, ..ask() };
        assert_ne!(
            owed_mark(&Owed {
                ask: &next,
                tasks: vec![3],
                lead: false
            }),
            owed_mark(&Owed {
                ask: &a,
                tasks: vec![3],
                lead: false
            })
        );
    }
}
