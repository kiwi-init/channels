//! Port of packages/core/src/routing-text.ts: who has a task's context, in words.

use crate::membership::inline_text;
use crate::needs::missing_for;
use crate::routing::{BUSY_QUEUE, Candidate, Reason, Why, pick_for};
use crate::state::people::is_person;
use crate::state::tasks::task_id;
use crate::state::{ChannelState, MemberKind, Task};

fn why_text(w: &Why) -> String {
    match w {
        Why::Worked { task } => format!("worked {} before", task_id(*task)),
        Why::From { task } => format!("worked {}, where it came from", task_id(*task)),
        Why::FollowUp { task } => format!("worked {}, a follow-up of it", task_id(*task)),
        Why::Sibling { task, parent } => {
            format!("worked {}, also from {}", task_id(*task), task_id(*parent))
        }
        Why::Grand { task, parent } => format!(
            "worked {}, where {} came from",
            task_id(*task),
            task_id(*parent)
        ),
        Why::Areas { task, areas } => {
            format!("touched {} in {}", areas.join(", "), task_id(*task))
        }
    }
}

pub fn reason_text(r: &Reason) -> String {
    if r.warm {
        format!("{} (this session)", why_text(&r.why))
    } else {
        why_text(&r.why)
    }
}

/// `formatCandidates(t, candidates, state?)`: `state` only lends its members.
pub fn format_candidates(
    t: &Task,
    candidates: &[Candidate],
    state: Option<&ChannelState>,
) -> String {
    let mut out = vec![format!(
        "who has {}'s context ({}):",
        task_id(t.id),
        inline_text(&t.title, 120)
    )];
    let needs: &[String] = t.needs.as_deref().unwrap_or(&[]);
    if let Some(state) = state.filter(|_| !needs.is_empty()) {
        let agents = state
            .members
            .values()
            .filter(|m| m.active && !is_person(m) && m.kind != Some(MemberKind::Computer))
            .count();
        out.push(format!(
            "  needs {}: {} of {} agent{} fit",
            needs.join(", "),
            candidates.len(),
            agents,
            if agents == 1 { "" } else { "s" }
        ));
    }
    if let Some(state) = state.filter(|_| candidates.is_empty() && !needs.is_empty()) {
        out.push(format!(
            "  nobody here has everything it needs (the closest lacks {})",
            missing_for(state, needs).join(", ")
        ));
        out.push(format!(
            "kiwi invite --needs {} --task {} offers an invite to an agent whose machine has it",
            needs.join(","),
            task_id(t.id)
        ));
        return out.join("\n");
    }
    if candidates.is_empty() {
        out.push("  no agents here".to_owned());
    }
    for c in candidates {
        let ahead = if c.queue == 1 {
            "1 task ahead".to_owned()
        } else {
            format!("{} tasks ahead", c.queue)
        };
        let busy = if c.score > 0 && c.queue >= BUSY_QUEUE {
            " (busy: the lead decides)"
        } else {
            ""
        };
        let whys = if c.whys.is_empty() {
            "no context".to_owned()
        } else {
            c.whys
                .iter()
                .map(reason_text)
                .collect::<Vec<_>>()
                .join("; ")
        };
        out.push(format!(
            "  {} · {whys} · {ahead}{busy}",
            inline_text(&c.name, 40)
        ));
    }
    out.push(match pick_for(candidates) {
        Some(top) => format!(
            "kiwi task assign {} (no name) gives it to {}",
            task_id(t.id),
            top.name
        ),
        None => format!(
            "nobody free has its context: name someone, kiwi task assign {} NAME",
            task_id(t.id)
        ),
    });
    out.join("\n")
}
