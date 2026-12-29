//! `formatTasks` (packages/core/src/format.ts): the task board that `kiwi task` prints. The
//! line helpers mirror format.rs's private `task_line` and `grouped_lines`, which stay there.

use crate::clock::{clock_of, quiet_text};
use crate::js;
use crate::membership::inline_text;
use crate::mover::{mover_of, mover_tag};
use crate::prs::landing_waits;
use crate::state::asks::ask_groups;
use crate::state::tasks::task_id;
use crate::state::types::{ChannelState, Task};
use crate::status::{status_of, status_word};
use crate::wire::TaskState;

/// `formatTasks`: the open tasks (or all, with `all`), only those owned by `owner` when given,
/// grouped by the ask they serve. A warning comes first while a retired review check is still
/// required somewhere.
pub fn format_tasks(
    state: &ChannelState,
    check: &str,
    all: bool,
    owner: Option<&str>,
    now: i64,
    me: Option<&str>,
) -> String {
    let tasks: Vec<&Task> = state
        .tasks
        .values()
        .filter(|t| all || (t.state != TaskState::Done && t.archived != Some(true)))
        .filter(|t| owner.is_none_or(|o| t.owner.as_deref() == Some(o)))
        .collect();
    let warning = crate::format::review_rule_warning(state, check);
    if tasks.is_empty() {
        return match warning {
            Some(w) => format!("{w}\nno tasks"),
            None => "no tasks".to_owned(),
        };
    }
    let mut lines: Vec<String> = warning.into_iter().collect();
    lines.extend(grouped_lines(state, &tasks, me, "", now));
    lines.join("\n")
}

fn grouped_lines(
    state: &ChannelState,
    tasks: &[&Task],
    me: Option<&str>,
    indent: &str,
    now: i64,
) -> Vec<String> {
    ask_groups(state, tasks)
        .into_iter()
        .flat_map(|g| {
            let mut out = vec![format!(
                "{indent}{}",
                crate::format::ask_line(state, g.head, me)
            )];
            out.extend(
                g.tasks
                    .into_iter()
                    .map(|t| format!("{indent}{}", task_line(state, t, now))),
            );
            out
        })
        .collect()
}

/// `taskLine`: one task as the board lists it.
fn task_line(state: &ChannelState, t: &Task, now: i64) -> String {
    let owner = match (
        t.owner.as_deref().filter(|o| !o.is_empty()),
        t.left_by.as_deref().filter(|l| !l.is_empty()),
    ) {
        (Some(o), _) => format!(" @{}", inline_text(o, 40)),
        (None, Some(l)) => format!(" ({} left)", inline_text(l, 40)),
        _ => String::new(),
    };
    let review = match t.review.as_deref().filter(|r| !r.is_empty()) {
        Some(r) if t.state != TaskState::Done && t.state != TaskState::Landing => {
            format!(" [{}]", review_phrase(r))
        }
        _ => String::new(),
    };
    let stage = crate::stage::stage_of(state, t);
    let evidence = if stage.pr.is_some() || stage.declared {
        format!(" · {}", crate::stage::stage_text(state, &stage))
    } else {
        String::new()
    };
    let waits = landing_waits(t)
        .filter(|w| !w.is_empty())
        .map(|w| format!(" · {w}"))
        .unwrap_or_default();
    let status = status_of(state, t);
    let word = status_word(status.status, status.release.as_deref());
    let mover = mover_of(state, t, now);
    let quiet = clock_of(state, t, now)
        .and_then(|c| quiet_text(&c, state.quiet_ms))
        .map(|q| format!(" · {q}"))
        .unwrap_or_default();
    format!(
        "  {} {}{owner} {}{review}{evidence}{waits}{}{quiet}",
        pad_end(&task_id(t.id), 5),
        pad_end(&word, 9),
        inline_text(&t.title, 200),
        mover_tag(t.owner.as_deref(), mover.as_ref()),
    )
}

fn pad_end(s: &str, n: usize) -> String {
    let len = js::len(s);
    if len >= n {
        s.to_owned()
    } else {
        format!("{s}{}", " ".repeat(n - len))
    }
}

/// `reviewPhrase`: who a task's review is asked of.
fn review_phrase(review: &str) -> String {
    if review == "*" {
        "review by anyone who hasn't worked on it".to_owned()
    } else {
        format!("review by {}", inline_text(review, 40))
    }
}
