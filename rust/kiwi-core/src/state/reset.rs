//! Port of packages/core/src/state/reset.ts.

use crate::js;
use crate::serde_util::OMap;
use crate::state::shims_c::is_person;
use crate::state::tasks::task_id;
use crate::state::types::{Member, ResetMark, Role, Task};
use crate::wire_tmp::session_print;

/// A `{ kind: "needs" }` reset mark.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Needs<'a> {
    pub verdict: i64,
    pub session: &'a str,
}

pub fn needs_reset<'a>(members: &'a OMap<String, Member>, name: Option<&str>) -> Option<Needs<'a>> {
    let name = name.filter(|n| !n.is_empty())?;
    match &members.get(name)?.reset {
        Some(ResetMark::Needs { verdict, session }) => Some(Needs {
            verdict: *verdict,
            session,
        }),
        _ => None,
    }
}

fn since(name: &str, mark: Needs) -> String {
    format!(
        "{name} needs a fresh session since verdict #{}",
        mark.verdict
    )
}

/// What `resetRefusal` reads off the event. `review`: `None` leaves it, `Some(None)` is null.
#[derive(Clone, Copy, Debug, Default)]
pub struct ResetEv<'a> {
    pub claim: bool,
    pub review: Option<Option<&'a str>>,
    pub judging: bool,
}

pub fn reset_refusal(
    members: &OMap<String, Member>,
    task: &Task,
    ev: ResetEv,
    from: &str,
    review: Option<&str>,
    state: Option<&str>,
) -> Option<String> {
    let id = task_id(task.id);
    let giver = if ev.claim || ev.judging {
        needs_reset(members, Some(from))
    } else {
        None
    };
    if let Some(giver) = giver {
        return Some(if ev.claim {
            format!(
                "{}: it takes {id}'s review from a new session",
                since(from, giver)
            )
        } else {
            format!(
                "{}: it gives {id}'s verdict from a new session, or the lead moves the review",
                since(from, giver)
            )
        });
    }
    let moved = ev.review.flatten().map(js::trim).filter(|m| !m.is_empty());
    if let Some(moved) = moved {
        if moved != "*" {
            if let Some(named) = needs_reset(members, Some(moved)) {
                return Some(format!(
                    "{}: {id}'s review goes to someone else until it rejoins from a new session",
                    since(moved, named)
                ));
            }
        }
    }
    let review = review.filter(|r| !r.is_empty());
    if let (Some("review"), Some(review)) = (state, review) {
        if review != "*" {
            if let Some(reviewer) = needs_reset(members, Some(review)) {
                return Some(format!(
                    "{}: {id} opens no round for it until it rejoins from a new session",
                    since(review, reviewer)
                ));
            }
        }
    }
    None
}

pub fn add_reset_refusal(members: &OMap<String, Member>, review: Option<&str>) -> Option<String> {
    let named = review
        .map(js::trim)
        .filter(|n| !n.is_empty() && *n != "*")?;
    let mark = needs_reset(members, Some(named))?;
    Some(format!(
        "{}: a new task's review goes to someone else until it rejoins from a new session",
        since(named, mark)
    ))
}

pub fn no_reviewer(members: &OMap<String, Member>, task: &Task) -> Option<String> {
    let mut why = Vec::new();
    for m in members.values() {
        if !m.active || is_person(m) || m.persona.as_ref().map(|p| p.role) != Some(Role::Reviewer) {
            continue;
        }
        if let Some(mark) = needs_reset(members, Some(&m.name)) {
            why.push(since(&m.name, mark));
        } else if task.owner.as_deref() == Some(m.name.as_str())
            || task.worked_by.iter().any(|n| n == &m.name)
        {
            why.push(format!("{} has worked on it", m.name));
        } else {
            return None;
        }
    }
    (!why.is_empty()).then(|| format!("no reviewer can take it: {}", why.join(", ")))
}

fn session_of(m: &Member) -> Option<&str> {
    m.card.as_ref()?.card.session.as_deref()
}

pub fn mark_reset(on: bool, giver: &mut Member, verdict: i64) {
    let session = session_of(giver).map(str::to_owned);
    if !on || giver.reset == Some(ResetMark::Waived) || !session_print(session.as_deref()) {
        return;
    }
    if let Some(session) = session {
        giver.reset = Some(ResetMark::Needs { verdict, session });
    }
}

pub fn shared_with(members: &OMap<String, Member>, name: &str) -> Vec<String> {
    let session = members.get(name).and_then(session_of);
    if !session_print(session) {
        return vec![];
    }
    members
        .iter()
        .filter(|(other, m)| other.as_str() != name && m.active && session_of(m) == session)
        .map(|(other, _)| other.clone())
        .collect()
}

pub fn reset_line(review_reset: bool, members: &OMap<String, Member>, name: &str) -> String {
    let mark = members.get(name).and_then(|m| m.reset.as_ref());
    let shares = shared_with(members, name);
    let parts = [
        match mark {
            Some(ResetMark::Needs { verdict, .. }) => format!(
                "needs a fresh session since verdict #{verdict}: reviews nothing until it rejoins from a new session"
            ),
            _ => String::new(),
        },
        if mark == Some(&ResetMark::Waived) && review_reset {
            "may review from one session (waived)".to_owned()
        } else {
            String::new()
        },
        if shares.is_empty() {
            String::new()
        } else {
            let at: Vec<String> = shares.iter().map(|x| format!("@{x}")).collect();
            format!(
                "shares a session with {}: resetting it resets them too",
                at.join(", ")
            )
        },
    ];
    parts
        .into_iter()
        .filter(|p| !p.is_empty())
        .collect::<Vec<_>>()
        .join(" · ")
}

/// `clearOnCard`: `session` is the card's session when it is a string.
pub fn clear_on_card(member: &mut Member, session: Option<&str>) {
    if let Some(ResetMark::Needs { session: was, .. }) = &member.reset {
        if session_print(session) && session != Some(was.as_str()) {
            member.reset = None;
        }
    }
}
