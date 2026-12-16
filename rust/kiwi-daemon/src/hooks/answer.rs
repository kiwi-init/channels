//! The hooks' answers that read the channel: port of src/hooks/answer.ts. A seat's
//! unread messages go to the agent within the hook's budget, through the seat's
//! session in the daemon; what was shown moves its cursor.

use crate::session::state::Session;
use crate::store::Store;
use kiwi_core::agent_state::Delivery;
use kiwi_core::js;

pub const MAX_CONTEXT: usize = 6_000;
pub const HOOK_CONTEXT_MAX: usize = 9_500;
pub const CLIP_MIN: usize = 1_000;

/// One unread line to hand over: its text, its seq (0 for a doc wake) and the length of
/// its head, which a clipped line must keep.
pub struct Line {
    pub line: String,
    pub seq: i64,
    pub head: usize,
}

fn more_note(rest: usize, mc: &str) -> String {
    format!("… {rest} more unread: they come next, or run `{mc} listen --now`")
}

/// How many whole lines fit in `max` (joined by newlines).
fn whole(lines: &[&str], max: usize) -> usize {
    let (mut count, mut size) = (0, 0);
    for line in lines {
        let next = size + usize::from(count > 0) + js::len(line);
        if next > max {
            break;
        }
        size = next;
        count += 1;
    }
    count
}

/// answer.ts handOver: as many unread lines as fit in `max`, with a note for the rest;
/// a first line too long on its own is clipped (keeping its head) when enough is left.
pub fn hand_over(unread: &[Line], max: usize, mc: &str) -> (usize, String) {
    let total = unread.len();
    let lines: Vec<&str> = unread.iter().map(|u| u.line.as_str()).collect();
    let Some(first) = unread.first() else {
        return (0, String::new());
    };
    if whole(&lines, max) == total {
        return (total, lines.join("\n"));
    }
    let note_all = more_note(total, mc);
    let count = whole(&lines, max.saturating_sub(1 + js::len(&note_all)));
    if count > 0 {
        let mut out: Vec<String> = lines[..count].iter().map(|l| l.to_string()).collect();
        out.push(more_note(total - count, mc));
        return (count, out.join("\n"));
    }
    let cut = format!(
        "(#{} is cut here: {mc} show {} --raw has all of it)",
        first.seq, first.seq
    );
    let after: Vec<String> = if total > 1 {
        vec![more_note(total - 1, mc)]
    } else {
        vec![]
    };
    let used = 2 + 1 + js::len(&cut) + after.iter().map(|a| 1 + js::len(a)).sum::<usize>();
    let room = max as i64 - used as i64;
    if room >= (first.head + CLIP_MIN) as i64 {
        let mut out = vec![
            format!("{} …", js::slice_to(&first.line, room as usize)),
            cut,
        ];
        out.extend(after);
        return (1, out.join("\n"));
    }
    (
        0,
        if js::len(&note_all) <= max {
            note_all
        } else {
            String::new()
        },
    )
}

/// answer.ts withHanded.
pub fn with_handed(text: &str, note: Option<&str>) -> String {
    match note {
        Some(n) if !text.is_empty() => format!("{text}\n{n}"),
        _ => text.to_string(),
    }
}

/// What unreadText found: the text, and how many messages it showed.
pub struct UnreadText {
    pub text: String,
    pub messages: usize,
    pub shown_seqs: Vec<i64>,
}

/// answer.ts unreadText: this seat's unread messages as delivered lines, within `max`.
/// What was shown is committed (the cursor moves past it) before returning.
pub async fn unread_text(
    s: &mut Session,
    store: &Store,
    mc: &str,
    max: usize,
    d: &Delivery,
    now: i64,
) -> Result<UnreadText, crate::session::relay_api::Refusal> {
    let u = s.unread(store, now, d).await?;
    let me = s.me().to_string();
    let state = &u.state;
    let waits = kiwi_core::format::handed_note(state, &me, mc, &[], now);
    let lines: Vec<Line> = u
        .messages
        .iter()
        .map(|m| {
            let trust = state.trust.get(&m.seq).copied();
            Line {
                line: kiwi_core::format::delivered_message(m, mc, trust, Some(state), Some(&me)),
                seq: m.seq,
                head: js::len(&kiwi_core::format::message_head(
                    m,
                    trust,
                    Some(state),
                    Some(&me),
                )) + 2,
            }
        })
        .collect();
    let room = max.saturating_sub(waits.as_ref().map(|w| js::len(w) + 1).unwrap_or(0));
    let (count, text) = hand_over(&lines, room, mc);
    let shown: Vec<i64> = u.messages.iter().take(count).map(|m| m.seq).collect();
    let rest = u.messages.len() - shown.len();
    if rest == 0 {
        s.commit(store, &u, None).await;
    } else if let Some(last) = shown.last() {
        s.commit(store, &u, Some(*last)).await;
    }
    let note = kiwi_core::format::handed_note(state, &me, mc, &shown, now);
    Ok(UnreadText {
        text: with_handed(&text, note.as_deref()),
        messages: shown.len(),
        shown_seqs: shown,
    })
}

/// The prompt hook's head line.
pub fn prompt_head(alias: &str) -> String {
    format!("New Kiwi Channels messages for you ({alias}):")
}

/// answer.ts seatBudget: the context budget split across the seats one hook serves.
pub fn seat_budget(seats: usize) -> usize {
    (HOOK_CONTEXT_MAX / seats.max(1)).saturating_sub(2)
}

/// The prompt answer for one seat: its unread messages under the prompt head, or None.
pub async fn prompt(
    s: &mut Session,
    store: &Store,
    mc: &str,
    budget: usize,
    d: &Delivery,
    now: i64,
) -> Option<String> {
    let head = prompt_head(&s.alias);
    let max = MAX_CONTEXT.min(budget).saturating_sub(js::len(&head) + 1);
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

#[cfg(test)]
mod tests {
    use super::*;

    fn line(s: &str, seq: i64) -> Line {
        Line {
            line: s.into(),
            seq,
            head: 5,
        }
    }

    #[test]
    fn hands_over_what_fits() {
        let all = [line("aaaa", 1), line("bbbb", 2)];
        assert_eq!(hand_over(&all, 100, "kiwi"), (2, "aaaa\nbbbb".into()));
        let (a, b) = ("a".repeat(100), "b".repeat(100));
        let long = [line(&a, 1), line(&b, 2)];
        let (n, t) = hand_over(&long, 100 + 1 + js::len(&more_note(2, "kiwi")), "kiwi");
        assert_eq!(n, 1);
        assert_eq!(t, format!("{a}\n{}", more_note(1, "kiwi")));
        assert_eq!(hand_over(&[], 10, "kiwi"), (0, String::new()));
    }

    #[test]
    fn clips_a_long_first_line() {
        let long = "x".repeat(3_000);
        let (n, t) = hand_over(&[line(&long, 7)], 2_000, "kiwi");
        assert_eq!(n, 1);
        assert!(t.ends_with("(#7 is cut here: kiwi show 7 --raw has all of it)"));
        assert!(js::len(&t) <= 2_000);
    }

    #[test]
    fn budgets_split_across_seats() {
        assert_eq!(seat_budget(1), 9_498);
        assert_eq!(seat_budget(2), 4_748);
    }
}
