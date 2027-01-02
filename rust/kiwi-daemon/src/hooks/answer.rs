//! The hooks' answers that read the channel: port of src/hooks/answer.ts. A seat's
//! unread messages go to the agent within the hook's budget, through the seat's
//! session in the daemon; what was shown moves its cursor.

use super::marks::{Marks, context_used};
use crate::doc_wakes::DocWakes;
use crate::said::terminal;
use crate::session::state::{Session, View};
use crate::store::Store;
use kiwi_core::agent_brief::{Brief, brief_text};
use kiwi_core::agent_state::Delivery;
use kiwi_core::hook_text::answer as text;
use kiwi_core::hook_text::answer::Reminder;
use kiwi_core::hook_text::{context_line, persona_line};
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
/// The words of a scheduled task that is due come first, its pending doc wakes last. What was
/// shown is committed (the cursor moves past it, the doc wakes are told) before returning.
pub async fn unread_text(
    s: &mut Session,
    store: &Store,
    mc: &str,
    max: i64,
    d: &Delivery,
    now: i64,
    session: Option<&str>,
) -> Result<UnreadText, crate::session::relay_api::Refusal> {
    let u = s.unread(store, now, d).await?;
    let me = s.me().to_string();
    let wakes = DocWakes::new(&s.home, &s.alias, &me);
    let docs = wakes.pending();
    let gone = u.gone.map(crate::session::behind::gone_note);
    let max = max - gone.as_deref().map_or(0, |g| len(g) + 1);
    if gone.is_some() && max <= 0 {
        return Ok(UnreadText {
            text: String::new(),
            messages: 0,
        });
    }
    let to = kiwi_core::request::Reader {
        state: &u.state,
        me: &me,
        now,
        mc,
    };
    let words = terminal::ready(store, s, &u.state, now);
    let words = terminal::fit(&words, mc, max);
    let max = words.room_under(max).max(0);
    let t = text::unread_text(&u.messages, &u.linked, &docs, &to, max);
    words.took(store);
    if t.messages == u.messages.len() {
        s.commit(store, &u, None).await;
    } else if let Some(last) = u.messages.get(t.messages.wrapping_sub(1)) {
        s.commit(store, &u, Some(last.seq)).await;
    }
    let seqs: Vec<i64> = u.messages[..t.messages].iter().map(|m| m.seq).collect();
    crate::session::resolve::note_heard(&s.home, session, &s.alias, &me, &seqs);
    let shown: Vec<String> = docs[..t.docs].iter().map(|w| w.block.clone()).collect();
    let _ = wakes.tell(&shown);
    Ok(UnreadText {
        text: joined_lines(gone, words.above(&t.text)),
        messages: t.messages,
    })
}

fn joined_lines(gone: Option<String>, text: String) -> String {
    match gone {
        Some(gone) if text.is_empty() => gone,
        Some(gone) => format!("{gone}\n{text}"),
        None => text,
    }
}

/// answer.ts seatBudget: the context budget split across the seats one hook serves.
pub fn seat_budget(seats: usize) -> i64 {
    text::seat_budget(seats as i64)
}

/// The session a hook answers in, for what it remembers between turns and reads from the
/// harness.
pub struct Turn<'a> {
    pub home: &'a std::path::Path,
    pub session: Option<&'a str>,
    pub harness: Option<&'a str>,
    /// The harness's transcript (`transcript_path`), for how full the context is.
    pub transcript: Option<&'a str>,
    /// The stop hook already blocked once this turn.
    pub stop_active: bool,
    pub context_line: bool,
}

impl Turn<'_> {
    fn marks<'b>(&'b self, s: &'b Session) -> Option<Marks<'b>> {
        Some(Marks {
            home: self.home,
            alias: &s.alias,
            agent: s.me(),
            session: self.session?,
        })
    }
}

/// answer.ts personaNews: the agent's personality, when it changed since this session was
/// last told; told now.
async fn persona_news(
    s: &mut Session,
    store: &Store,
    t: &Turn<'_>,
    mc: &str,
    max: i64,
    now: i64,
) -> Option<String> {
    t.session?;
    let state = s.state(store, now).await.ok()?.state;
    let persona = state.members.get(s.me()).and_then(|m| m.persona.clone());
    let marks = t.marks(s)?;
    let text =
        persona_line::persona_change(marks.persona_told().as_deref(), persona.as_ref(), mc, max)?;
    marks.note_persona_told(&persona_line::persona_mark(persona.as_ref()));
    Some(text)
}

/// answer.ts contextNudge: once per crossing of the context line, ask the agent to hand
/// its work over before the context runs out.
async fn context_nudge(
    s: &mut Session,
    store: &Store,
    t: &Turn<'_>,
    mc: &str,
    budget: i64,
    now: i64,
) -> Option<String> {
    if !t.context_line || !matches!(t.harness, Some("claude" | "codex")) {
        return None;
    }
    let file = t.transcript.filter(|f| !f.is_empty())?;
    let marks = t.marks(s)?;
    let used = context_used(std::path::Path::new(file), t.harness == Some("codex"));
    let over = marks.over_line();
    let next = context_line::crossing(used, over);
    if !next.over && over {
        marks.note_over_line(false, 0);
    }
    let used = used?;
    if !next.nudge || t.stop_active {
        return None;
    }
    let state = s.state(store, now).await.ok()?.state;
    let me = s.me().to_string();
    let tasks = context_line::open_tasks_of(&state, &me);
    let lead = state.lead.as_deref() == Some(me.as_str());
    let text = text::context_nudge_text(used, &tasks, mc, lead, budget)?;
    if let Some(marks) = t.marks(s) {
        marks.note_over_line(true, state.head);
    }
    Some(text)
}

/// answer.ts checkpointNudge: the checkpoint the seat owes, once per request and session.
async fn checkpoint_nudge(
    s: &mut Session,
    store: &Store,
    t: &Turn<'_>,
    mc: &str,
    budget: i64,
    now: i64,
) -> Option<String> {
    let state = s.state(store, now).await.ok()?.state;
    let marks = Marks {
        home: t.home,
        alias: &s.alias,
        agent: s.me(),
        session: t.session.unwrap_or("none"),
    };
    let (text, mark) = text::checkpoint_nudge(
        &state,
        s.me(),
        now,
        marks.owed_shown().as_deref(),
        mc,
        budget,
    )?;
    marks.note_owed_shown(&mark);
    Some(text)
}

fn joined(parts: &[Option<&str>]) -> String {
    parts
        .iter()
        .flatten()
        .copied()
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn room(text: Option<&str>) -> i64 {
    text.map_or(0, |t| len(t) + 2)
}

/// The prompt answer for one seat (answer.ts, "prompt"): its personality when it changed,
/// then its unread messages under the prompt head; None when there's neither.
pub async fn prompt(
    s: &mut Session,
    store: &Store,
    t: &Turn<'_>,
    mc: &str,
    budget: i64,
    d: &Delivery,
    now: i64,
) -> Option<String> {
    let head = text::prompt_head(&s.alias);
    let persona = persona_news(s, store, t, mc, MAX_CONTEXT.min(budget), now).await;
    let max = (MAX_CONTEXT.min(budget) - len(&head) - 1 - room(persona.as_deref())).max(0);
    let unread = unread_text(s, store, mc, max, d, now, t.session)
        .await
        .map(|u| u.text)
        .unwrap_or_default();
    let unread = (!unread.is_empty()).then(|| format!("{head}\n{unread}"));
    let text = joined(&[persona.as_deref(), unread.as_deref()]);
    (!text.is_empty()).then_some(text)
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
    t: &Turn<'_>,
    f: &StartFacts<'_>,
    budget: i64,
    now: i64,
) -> Option<String> {
    let View { messages, state } = s.state(store, now).await.ok()?;
    let agent = f.agent;
    let seat = state.members.get(agent);
    let persona_now = seat.and_then(|m| m.persona.clone());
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
    let brief = match s.missing_private() {
        Some(missing) => format!("{brief}\n{missing}"),
        None => brief,
    };
    let budgets = text::start_budgets(&s.alias, budget, len(&brief));
    let said = match budgets.reentry > 0 {
        true => s.start_messages(&messages, &state).await,
        false => messages,
    };
    let reentry = match f.fresh {
        Some(_) if budgets.reentry > 0 => kiwi_core::reentry::reentry_text(
            &state,
            agent,
            now,
            budgets.reentry as usize,
            f.mc,
            Some(&said),
        ),
        None if budgets.reentry > 0 && state.lead.as_deref() == Some(agent) => {
            kiwi_core::reentry::resumed_text(
                &state,
                agent,
                now,
                budgets.reentry as usize,
                f.mc,
                Some(&said),
            )
        }
        _ => None,
    };
    let max = budgets.unread(reentry.as_deref().map_or(0, len));
    let unread = if max > 0 {
        unread_text(s, store, f.mc, max, &Delivery::default(), now, t.session)
            .await
            .map(|u| u.text)
            .unwrap_or_default()
    } else {
        String::new()
    };
    if let Some(marks) = t.marks(s) {
        marks.note_persona_told(&persona_line::persona_mark(persona_now.as_ref()));
    }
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

/// The stop's answer for one seat (answer.ts stopDuties): the context and checkpoint
/// nudges, the personality when it changed, its unread messages, and the reminder to start
/// its listener again when none runs (`rearm`). A Cursor stop (`followup`) gets the
/// follow-up nudge instead.
pub async fn stop(
    s: &mut Session,
    store: &Store,
    t: &Turn<'_>,
    f: &StopFacts<'_>,
    budget: i64,
    d: &Delivery,
    now: i64,
) -> Option<String> {
    let (mc, rearm) = (f.mc, f.rearm);
    if f.followup {
        let unread = s.unread(store, now, d).await.is_ok_and(|u| u.has_news())
            || !DocWakes::new(&s.home, &s.alias, s.me())
                .pending()
                .is_empty();
        let follow = text::cursor_follow(&s.alias, mc, unread, rearm, budget);
        return (!follow.is_empty()).then_some(follow);
    }
    let stop_head = text::stop_head(&s.alias, mc);
    let nudge = context_nudge(s, store, t, mc, budget, now).await;
    let owed = checkpoint_nudge(s, store, t, mc, budget - room(nudge.as_deref()), now).await;
    let nudged = room(nudge.as_deref()) + room(owed.as_deref());
    let persona = persona_news(s, store, t, mc, budget - nudged, now).await;
    let rearm = text::fit_reminder(rearm, budget - nudged - room(persona.as_deref()));
    let reminder = joined(&[nudge.as_deref(), owed.as_deref(), rearm.as_deref()]);
    let reminder = (!reminder.is_empty()).then_some(reminder);
    let above = joined(&[persona.as_deref(), reminder.as_deref()]);
    let max = text::stop_unread_max(
        &stop_head,
        (!above.is_empty()).then_some(above.as_str()),
        budget,
    );
    let unread = if max > 0 {
        unread_text(s, store, mc, max, d, now, t.session).await.ok()
    } else {
        None
    };
    let (body, messages) = unread.map_or((String::new(), 0), |u| (u.text, u.messages));
    let head = if messages > 0 {
        stop_head
    } else {
        text::stop_lines_head(&s.alias)
    };
    let reason = text::stop_reason(&head, &body, reminder.as_deref());
    let reason = joined(&[
        persona.as_deref(),
        (!reason.is_empty()).then_some(reason.as_str()),
    ]);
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
