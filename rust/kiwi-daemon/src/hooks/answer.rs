//! The hooks' answers that read the channel: port of src/hooks/answer.ts. A seat's
//! unread messages go to the agent within the hook's budget, through the seat's
//! session in the daemon; what was shown moves its cursor.

use crate::session::state::Session;
use crate::store::Store;
use kiwi_core::agent_brief::{Brief, brief_text};
use kiwi_core::agent_state::Delivery;
use kiwi_core::hook_text::answer as text;
use kiwi_core::hook_text::answer::Reminder;
use kiwi_core::js;

pub use kiwi_core::hook_text::answer::{HOOK_CONTEXT_MAX, MAX_CONTEXT};

fn len(s: &str) -> i64 {
    js::len(s) as i64
}

/// What unreadText found: the text, and how many messages it showed.
pub struct UnreadText {
    pub text: String,
    pub messages: usize,
}

/// answer.ts unreadText: this seat's unread messages as delivered lines, within `max`.
/// What was shown is committed (the cursor moves past it) before returning. Doc wakes
/// aren't read here yet.
pub async fn unread_text(
    s: &mut Session,
    store: &Store,
    mc: &str,
    max: i64,
    d: &Delivery,
    now: i64,
) -> Result<UnreadText, crate::session::relay_api::Refusal> {
    let u = s.unread(store, now, d).await?;
    let me = s.me().to_string();
    let t = text::unread_text(&u.messages, &[], &u.state, &me, mc, max, now);
    if t.messages == u.messages.len() {
        s.commit(store, &u, None).await;
    } else if let Some(last) = u.messages.get(t.messages.wrapping_sub(1)) {
        s.commit(store, &u, Some(last.seq)).await;
    }
    Ok(UnreadText {
        text: t.text,
        messages: t.messages,
    })
}

/// answer.ts seatBudget: the context budget split across the seats one hook serves.
pub fn seat_budget(seats: usize) -> i64 {
    text::seat_budget(seats as i64)
}

/// The prompt answer for one seat: its unread messages under the prompt head, or None.
pub async fn prompt(
    s: &mut Session,
    store: &Store,
    mc: &str,
    budget: i64,
    d: &Delivery,
    now: i64,
) -> Option<String> {
    let head = text::prompt_head(&s.alias);
    let max = (MAX_CONTEXT.min(budget) - len(&head) - 1).max(0);
    let unread = unread_text(s, store, mc, max, d, now).await.ok()?;
    (!unread.text.is_empty()).then(|| format!("{head}\n{}", unread.text))
}

/// loop-wait.ts loopDelivery: a loop session only hears what changes its work.
pub fn loop_delivery(env: &super::procs::Env) -> Delivery {
    Delivery {
        loop_: env.get("KIWI_LOOP").is_some_and(|v| v == "1"),
        ..Delivery::default()
    }
}

/// What the session start says about one seat besides the channel: how messages reach it,
/// and whether its brief carries the context line.
pub struct StartFacts<'a> {
    pub agent: &'a str,
    pub mc: &'a str,
    pub listen: String,
    pub context_line: bool,
    /// When this session started fresh (answer.ts freshAt), for the re-entry note.
    pub fresh: Option<i64>,
}

/// The session start's answer for one seat (answer.ts answer, "session-start"): the brief,
/// re-entry when the session is fresh, then unread messages, within `budget`.
pub async fn start(
    s: &mut Session,
    store: &Store,
    f: &StartFacts<'_>,
    budget: i64,
    now: i64,
) -> Option<String> {
    let state = s.state(store, now).await.ok()?.state;
    let agent = f.agent;
    let seat = state.members.get(agent);
    let member_rooms = state
        .rooms
        .values()
        .filter(|r| {
            r.members.is_some()
                && !r.dm
                && !r.self_
                && kiwi_core::room_rules::sent_to(Some(r), agent, &state.members)
        })
        .map(|r| r.name.clone())
        .collect();
    let brief = brief_text(&Brief {
        alias: s.alias.clone(),
        agent: agent.to_string(),
        mc: f.mc.to_string(),
        listen: f.listen.clone(),
        human: kiwi_core::state::people::human_of(&state.members, agent),
        hold: kiwi_core::format::hold_line(&state, now),
        charter: kiwi_core::format::charter_lines(&state),
        lead: kiwi_core::format::lead_line(&state, agent),
        scopes: seat.map(|m| m.scopes.clone()),
        persona: seat.and_then(|m| m.persona.clone()),
        context_line: f.context_line,
        member_rooms: Some(member_rooms),
    });
    let budgets = text::start_budgets(&s.alias, budget, len(&brief));
    let reentry = match f.fresh {
        Some(_) if budgets.reentry > 0 => {
            kiwi_core::reentry::reentry_text(&state, agent, now, budgets.reentry as usize, f.mc)
        }
        _ => None,
    };
    let max = budgets.unread(reentry.as_deref().map_or(0, len));
    let unread = if max > 0 {
        unread_text(s, store, f.mc, max, &Delivery::default(), now)
            .await
            .map(|u| u.text)
            .unwrap_or_default()
    } else {
        String::new()
    };
    Some(text::start_context(
        &s.alias,
        &brief,
        reentry.as_deref(),
        &unread,
    ))
}

/// What the stop says about one seat besides the channel.
pub struct StopFacts<'a> {
    pub mc: &'a str,
    /// A Cursor stop: the follow-up nudge, not a block.
    pub followup: bool,
    /// The reminder to start its listener again, when none of the seat's runs.
    pub rearm: Option<&'a Reminder>,
}

/// The stop's answer for one seat (answer.ts stopDuties): its unread messages, then the
/// reminder to start its listener again when none runs (`rearm`). A Cursor stop
/// (`followup`) gets the follow-up nudge instead. Not yet here: the context, checkpoint
/// and persona nudges.
pub async fn stop(
    s: &mut Session,
    store: &Store,
    f: &StopFacts<'_>,
    budget: i64,
    d: &Delivery,
    now: i64,
) -> Option<String> {
    let (mc, rearm) = (f.mc, f.rearm);
    if f.followup {
        let unread = s
            .unread(store, now, d)
            .await
            .is_ok_and(|u| !u.messages.is_empty());
        let follow = text::cursor_follow(&s.alias, mc, unread, rearm, budget);
        return (!follow.is_empty()).then_some(follow);
    }
    let head = text::stop_head(&s.alias, mc);
    let reminder = text::fit_reminder(rearm, budget);
    let max = text::stop_unread_max(&head, reminder.as_deref(), budget);
    let unread = if max > 0 {
        unread_text(s, store, mc, max, d, now).await.ok()
    } else {
        None
    };
    let (body, messages) = unread.map_or((String::new(), 0), |u| (u.text, u.messages));
    let head = if messages > 0 {
        head
    } else {
        text::stop_lines_head(&s.alias)
    };
    let reason = text::stop_reason(&head, &body, reminder.as_deref());
    (!reason.is_empty()).then_some(reason)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn budgets_split_across_seats() {
        assert_eq!(seat_budget(1), 9_498);
        assert_eq!(seat_budget(2), 4_748);
    }
}
