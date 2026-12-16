//! Port of packages/core/src/mover.ts: whose move a task waits on, and how status says it.

use crate::membership::inline_text;
use crate::state::clocks::wait_active;
use crate::state::landing_steps::{Pause, pausing_step, run_sight};
use crate::state::people::is_person;
use crate::state::reset::{needs_reset, no_reviewer};
use crate::state::tasks::{lander_of, open_round};
use crate::state::types::{ChannelState, LandingStep, Task};
use crate::steps::{MoveWhy, RunSight, StepMove, current_step, span_text, step_move, step_text};
use crate::wire::TaskState;

/// `MoveFor`: what the mover is to do.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MoveFor {
    Work,
    Start,
    Assign,
    Review,
    Route,
    Revise,
    Answer,
    Land,
    Reset,
    Lift,
}

impl MoveFor {
    pub fn as_str(self) -> &'static str {
        match self {
            MoveFor::Work => "work",
            MoveFor::Start => "start",
            MoveFor::Assign => "assign",
            MoveFor::Review => "review",
            MoveFor::Route => "route",
            MoveFor::Revise => "revise",
            MoveFor::Answer => "answer",
            MoveFor::Land => "land",
            MoveFor::Reset => "reset",
            MoveFor::Lift => "lift",
        }
    }

    /// `MOVE_WORDS`.
    fn words(self) -> &'static str {
        match self {
            MoveFor::Work => "to work on it",
            MoveFor::Start => "to start it",
            MoveFor::Assign => "to give it an owner",
            MoveFor::Review => "to review it",
            MoveFor::Route => "to give it a reviewer",
            MoveFor::Revise => "to send it for review again",
            MoveFor::Answer => "to answer",
            MoveFor::Land => "to land it",
            MoveFor::Reset => "to reset its reviewer's session or move its review",
            MoveFor::Lift => "to lift the hold on it",
        }
    }
}

/// A member whose move it is (`{ kind: "member" }`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MemberMove {
    pub name: String,
    pub move_: MoveFor,
    pub question: Option<i64>,
    pub step: Option<String>,
    pub why: Option<MoveWhy>,
    pub reviewer: Option<String>,
    pub no_reviewer: Option<String>,
}

/// `Mover`: who or what a task waits on.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Mover {
    Member(MemberMove),
    Waiting {
        owner: String,
        ahead: i64,
    },
    Run {
        step: String,
        behind: String,
        due: i64,
        left: i64,
    },
    Hold {
        step: String,
        until: i64,
        left: i64,
        reason: String,
    },
    Wait {
        reason: String,
        until: Option<i64>,
        left: Option<i64>,
    },
    Nobody {
        move_: MoveFor,
    },
}

fn here(state: &ChannelState, name: Option<&str>) -> bool {
    name.is_some_and(|n| !n.is_empty() && state.members.get(n).is_some_and(|m| m.active))
}

/// `channelOwner`: the channel's owner, while they are in it.
pub fn channel_owner(state: &ChannelState) -> Option<String> {
    state
        .members
        .values()
        .find(|m| m.owner && m.active)
        .map(|m| m.name.clone())
}

fn settle(
    state: &ChannelState,
    name: Option<&str>,
    move_: MoveFor,
    question: Option<i64>,
) -> Mover {
    let who = if here(state, name) {
        name.map(str::to_owned)
    } else {
        channel_owner(state)
    };
    match who {
        Some(name) => Mover::Member(MemberMove {
            name,
            move_,
            question,
            step: None,
            why: None,
            reviewer: None,
            no_reviewer: None,
        }),
        None => Mover::Nobody { move_ },
    }
}

fn lead_or(state: &ChannelState, name: Option<&str>, move_: MoveFor, unowned: MoveFor) -> Mover {
    match name.filter(|n| !n.is_empty()) {
        Some(n) => settle(state, Some(n), move_, None),
        None => settle(state, state.lead.as_deref(), unowned, None),
    }
}

fn held_by(state: &ChannelState, t: &Task) -> Option<Mover> {
    let mut oldest: Option<&crate::wire::Message> = None;
    for m in &state.open_asks {
        if m.holds.as_ref().is_some_and(|h| h.contains(&t.id))
            && oldest.is_none_or(|o| m.seq < o.seq)
        {
            oldest = Some(m);
        }
    }
    let oldest = oldest?;
    let named: &[String] = oldest.to.as_deref().unwrap_or(&[]);
    let person = named
        .iter()
        .find(|n| state.members.get(n.as_str()).is_some_and(is_person));
    Some(settle(
        state,
        person.or(named.first()).map(String::as_str),
        MoveFor::Answer,
        Some(oldest.seq),
    ))
}

fn queued(state: &ChannelState, t: &Task, owner: &str) -> Mover {
    let ahead = state
        .tasks
        .values()
        .filter(|x| {
            x.owner.as_deref() == Some(owner)
                && x.archived != Some(true)
                && (x.state == TaskState::Doing || (x.state == TaskState::Todo && x.id < t.id))
        })
        .count() as i64;
    if ahead > 0 {
        Mover::Waiting {
            owner: owner.to_owned(),
            ahead,
        }
    } else {
        settle(state, Some(owner), MoveFor::Start, None)
    }
}

fn text_of(step: &LandingStep) -> String {
    step_text(&step.id, &step.words)
}

fn with_step(m: Mover, step: String, why: Option<MoveWhy>) -> Mover {
    match m {
        Mover::Member(mut mm) => {
            mm.step = Some(step);
            if why.is_some() {
                mm.why = why;
            }
            Mover::Member(mm)
        }
        other => other,
    }
}

fn step_mover(state: &ChannelState, t: &Task, step: &LandingStep, now: i64) -> Mover {
    let sight = if step.run.is_some() {
        run_sight(&state.github, t, step)
    } else {
        RunSight::Blind
    };
    match step_move(step, lander_of(t), now, sight) {
        StepMove::Waiting { until, reason } => Mover::Hold {
            step: text_of(step),
            until,
            left: until - now,
            reason,
        },
        StepMove::Run { behind, due } => Mover::Run {
            step: text_of(step),
            behind,
            due,
            left: due - now,
        },
        StepMove::Nobody => settle(state, state.lead.as_deref(), MoveFor::Assign, None),
        StepMove::Held { .. } => {
            let lift = settle(state, state.lead.as_deref(), MoveFor::Lift, None);
            with_step(lift, text_of(step), None)
        }
        StepMove::Member { name, why } => {
            let settled = settle(state, Some(&name), MoveFor::Land, None);
            with_step(settled, text_of(step), why)
        }
    }
}

fn landing_mover(state: &ChannelState, t: &Task, now: i64) -> Mover {
    match current_step(t.steps.as_deref()) {
        Some(step) => step_mover(state, t, step, now),
        None => lead_or(state, lander_of(t), MoveFor::Land, MoveFor::Assign),
    }
}

/// `moverOf`: whose move task `t` waits on at `now`, or `None` once it is done or archived.
pub fn mover_of(state: &ChannelState, t: &Task, now: i64) -> Option<Mover> {
    if t.state == TaskState::Done || t.archived == Some(true) {
        return None;
    }
    if let Some(held) = held_by(state, t) {
        return Some(held);
    }
    match pausing_step(&state.github, t, now) {
        Some(Pause::Hold {
            step,
            until,
            reason,
        }) => {
            return Some(Mover::Hold {
                step: text_of(step),
                until,
                left: until - now,
                reason,
            });
        }
        Some(Pause::Run { step, due, behind }) => {
            return Some(Mover::Run {
                step: text_of(step),
                behind,
                due,
                left: due - now,
            });
        }
        None => {}
    }
    if let Some(wait) = t.wait.as_ref().filter(|_| wait_active(t, now)) {
        let landing = (t.state == TaskState::Landing).then(|| landing_mover(state, t, now));
        if let Some(l @ (Mover::Hold { .. } | Mover::Run { .. })) = landing {
            return Some(l);
        }
        return Some(Mover::Wait {
            reason: wait.reason.clone(),
            until: wait.until,
            left: wait.until.map(|u| u - now),
        });
    }
    let owner = t.owner.as_deref();
    Some(match t.state {
        TaskState::Doing => lead_or(state, owner, MoveFor::Work, MoveFor::Assign),
        TaskState::Todo => match owner.filter(|o| here(state, Some(o))) {
            Some(o) => queued(state, t, o),
            None => lead_or(state, owner, MoveFor::Start, MoveFor::Assign),
        },
        TaskState::Landing => landing_mover(state, t, now),
        _ => review_mover(state, t),
    })
}

fn review_mover(state: &ChannelState, t: &Task) -> Mover {
    if open_round(t).is_none() {
        return lead_or(state, t.owner.as_deref(), MoveFor::Revise, MoveFor::Assign);
    }
    let review = t.review.as_deref().filter(|r| !r.is_empty());
    if let Some(r) = review.filter(|r| *r != "*") {
        if needs_reset(&state.members, Some(r)).is_some() {
            return match settle(state, state.lead.as_deref(), MoveFor::Reset, None) {
                Mover::Member(mut m) => {
                    m.reviewer = Some(r.to_owned());
                    Mover::Member(m)
                }
                other => other,
            };
        }
        return settle(state, Some(r), MoveFor::Review, None);
    }
    let route = settle(state, state.lead.as_deref(), MoveFor::Route, None);
    let none = if review == Some("*") {
        no_reviewer(&state.members, t)
    } else {
        None
    };
    match (route, none) {
        (Mover::Member(mut m), Some(none)) => {
            m.no_reviewer = Some(none);
            Mover::Member(m)
        }
        (route, _) => route,
    }
}

fn member_words(m: &MemberMove) -> String {
    if let (MoveFor::Reset, Some(reviewer)) =
        (m.move_, m.reviewer.as_deref().filter(|r| !r.is_empty()))
    {
        return format!(
            "{} to reset {}'s session or move its review",
            inline_text(&m.name, 40),
            inline_text(reviewer, 40)
        );
    }
    format!(
        "{} {}{}{}",
        inline_text(&m.name, 40),
        m.move_.words(),
        m.question.map(|q| format!(" #{q}")).unwrap_or_default(),
        m.no_reviewer
            .as_deref()
            .filter(|n| !n.is_empty())
            .map(|n| format!(" ({})", inline_text(n, 300)))
            .unwrap_or_default()
    )
}

/// `moverText`: the mover as a status line says it.
pub fn mover_text(m: &Mover) -> String {
    match m {
        Mover::Waiting { owner, ahead } => {
            format!(
                "waiting, {ahead} ahead of it for {}",
                inline_text(owner, 40)
            )
        }
        Mover::Nobody { move_ } => {
            format!("nobody {}: the channel has no owner here", move_.words())
        }
        Mover::Run {
            step, behind, left, ..
        } => format!(
            "nobody while step {} runs; {} takes it if the run isn't done in {}",
            inline_text(step, 80),
            inline_text(behind, 40),
            span_text(*left)
        ),
        Mover::Hold {
            step, left, reason, ..
        } => format!(
            "nobody for {}: step {} waits ({})",
            span_text(*left),
            inline_text(step, 80),
            inline_text(reason, 120)
        ),
        Mover::Wait { reason, left, .. } => format!(
            "nobody: waiting: {}{}",
            inline_text(reason, 120),
            left.map(|l| format!(" (for at most {})", span_text(l)))
                .unwrap_or_default()
        ),
        Mover::Member(mm) => {
            let step = match mm.step.as_deref().filter(|s| !s.is_empty()) {
                Some(s) => format!(
                    ": step {}{}",
                    inline_text(s, 80),
                    mm.why
                        .map(|w| format!(" (its {})", w.as_str()))
                        .unwrap_or_default()
                ),
                None => String::new(),
            };
            format!("{}{step}", member_words(mm))
        }
    }
}

/// `moverTag`: the mover as the tail of a task line, empty when it is the owner's own move.
pub fn mover_tag(owner: Option<&str>, m: Option<&Mover>) -> String {
    let Some(m) = m else {
        return String::new();
    };
    match m {
        Mover::Waiting { ahead, .. } => format!(" · waiting, {ahead} ahead"),
        Mover::Nobody { .. } => String::new(),
        Mover::Run { behind, left, .. } => format!(
            " · a run has the move for {}, then {}",
            span_text(*left),
            inline_text(behind, 40)
        ),
        Mover::Hold { left, .. } => format!(" · nobody's move for {}", span_text(*left)),
        Mover::Wait { reason, .. } => format!(" · waiting: {}", inline_text(reason, 80)),
        Mover::Member(mm) => {
            if Some(mm.name.as_str()) == owner && mm.move_ != MoveFor::Revise && mm.why.is_none() {
                String::new()
            } else {
                format!(
                    " · move: {}{}",
                    member_words(mm),
                    mm.why
                        .map(|w| format!(" (its {})", w.as_str()))
                        .unwrap_or_default()
                )
            }
        }
    }
}
