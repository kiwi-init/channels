//! Port of packages/core/src/reentry.ts: where a member's work stands, for a session that
//! starts without what an earlier one knew.

use crate::format::{ago, marked_text, task_state_word};
use crate::js;
use crate::membership::inline_text;
use crate::spec_lines::{comments_line, comments_waiting};
use crate::state::compact::{unnamed_asks, unnamed_tasks};
use crate::state::lead::lead_checkpoint_key;
use crate::state::specs::spec_title;
use crate::state::tasks::{open_round, task_id};
use crate::state::{ChannelState, Fact, Task};
use crate::task_snapshot::{SnapshotFacts, snapshot_lines};
use crate::wire_tmp::CHECKPOINT_MAX_LENGTH;
use crate::wire_tmp::TaskState;

pub const REENTRY_MAX: usize = 4_000;
const CHECKPOINT_SHOWN: usize = 1_500;
const NOTE_SHOWN: i64 = 300;
const BOARD_SHOWN: usize = 12;
const FOOTER_IDS: usize = 8;
const HEADER: &str = "Where your work stands, from the channel (this session starts without what an earlier one knew):";

fn pointer(mc: &str) -> String {
    format!("Your open work: {mc} task")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Part {
    Owner,
    Reviewer,
}

struct Block {
    text: String,
    task: Option<i64>,
    elsewhere: Option<String>,
}

fn part_in(t: &Task, me: &str) -> Option<Part> {
    if t.state == TaskState::Done || t.archived == Some(true) {
        return None;
    }
    if t.owner.as_deref() == Some(me) {
        return Some(Part::Owner);
    }
    if t.review.as_deref() == Some(me) && open_round(t).is_some() {
        return Some(Part::Reviewer);
    }
    None
}

pub fn lead_checkpoint_refusal(state: &ChannelState, me: &str, text: &str) -> Option<String> {
    if js::trim(text).is_empty() {
        return Some("a lead checkpoint needs text: where the channel stands".to_owned());
    }
    let n = js::len(text);
    if n > CHECKPOINT_MAX_LENGTH {
        return Some(format!(
            "a lead checkpoint holds at most {CHECKPOINT_MAX_LENGTH} characters; this one has {n}"
        ));
    }
    if state.lead.as_deref() != Some(me) {
        return Some(format!(
            "only the lead writes a lead checkpoint, and the lead is {}",
            state.lead.as_deref().unwrap_or("nobody")
        ));
    }
    let mut left: Vec<String> = unnamed_tasks(text, state.tasks.values(), None)
        .into_iter()
        .map(task_id)
        .collect();
    left.extend(
        unnamed_asks(text, state.open_asks.iter().map(|m| m.seq))
            .into_iter()
            .map(|seq| format!("#{seq}")),
    );
    if left.is_empty() {
        None
    } else {
        Some(format!(
            "a lead checkpoint names everything still open, each task (T7) and question (#123) by its id; this one leaves out {}",
            left.join(", ")
        ))
    }
}

fn lead_checkpoint(state: &ChannelState, me: &str) -> Option<Fact> {
    if state.duty.is_some() {
        let cp = state.checkpoint.as_ref()?;
        return (state.lead.as_deref() == Some(me)).then(|| Fact {
            key: lead_checkpoint_key(&cp.by),
            value: cp.text.clone(),
            by: cp.by.clone(),
            ts: cp.at,
            seq: cp.seq,
            expires: None,
        });
    }
    let f = state.facts.get(&lead_checkpoint_key(me))?;
    (state.lead.as_deref() == Some(me) && f.by == me && f.expires.is_none()).then(|| f.clone())
}

fn lead_note(f: &Fact, mc: &str) -> String {
    format!("{mc} note \"{}\"", f.key)
}

fn cut_text(text: &str, whole: &str) -> String {
    if js::len(text) > CHECKPOINT_SHOWN {
        format!(
            "{} …\n(cut here: {whole} has all of it)",
            js::slice_to(text, CHECKPOINT_SHOWN)
        )
    } else {
        text.to_owned()
    }
}

fn checkpoint_text(text: &str, task: i64, mc: &str) -> String {
    cut_text(text, &format!("{mc} task show {}", task_id(task)))
}

fn lead_block(f: &Fact, now: i64, mc: &str) -> Block {
    Block {
        text: [
            format!("Your lead checkpoint, {} (#{}):", ago(f.ts, now), f.seq),
            format!(
                "  │ {}",
                marked_text(&cut_text(&f.value, &lead_note(f, mc)))
            ),
        ]
        .join("\n"),
        task: None,
        elsewhere: Some(format!("your lead checkpoint ({})", lead_note(f, mc))),
    }
}

fn round_text(t: &Task) -> Option<String> {
    let open = open_round(t)?;
    Some(format!(
        "round {}{}",
        open.n,
        match open.at.as_deref().filter(|a| !a.is_empty()) {
            Some(at) => format!(" at {}", inline_text(at, 80)),
            None => String::new(),
        }
    ))
}

fn task_block(t: &Task, part: Part, now: i64, mc: &str) -> Block {
    let round = round_text(t);
    let review = t.review.as_deref().filter(|r| !r.is_empty());
    let head = match part {
        Part::Owner => format!(
            "{} “{}”: {}, yours{}",
            task_id(t.id),
            inline_text(&t.title, 160),
            task_state_word(t),
            match (&round, review) {
                (Some(r), Some(rev)) => format!("; {r} is with {}", inline_text(rev, 40)),
                _ => String::new(),
            }
        ),
        Part::Reviewer => format!(
            "{} “{}”: {} is yours to review{}",
            task_id(t.id),
            inline_text(&t.title, 160),
            round.as_deref().unwrap_or("undefined"),
            match t.owner.as_deref().filter(|o| !o.is_empty()) {
                Some(o) => format!(" (owner {})", inline_text(o, 40)),
                None => String::new(),
            }
        ),
    };
    let checkpoint = t.notes.iter().rev().find(|n| n.checkpoint);
    let last = t.notes.last();
    let mut lines = match (checkpoint, last) {
        (Some(c), _) => vec![
            head,
            format!(
                "  checkpoint by {}, {} (#{}):",
                inline_text(&c.by, 40),
                ago(c.ts, now),
                c.seq
            ),
            format!("  │ {}", marked_text(&checkpoint_text(&c.text, t.id, mc))),
        ],
        (None, Some(l)) => vec![
            head,
            format!(
                "  last note by {}, {}: {}",
                inline_text(&l.by, 40),
                ago(l.ts, now),
                inline_text(&l.text, NOTE_SHOWN)
            ),
        ],
        (None, None) => vec![head],
    };
    if let (Part::Owner, Some(s)) = (part, &t.snapshot) {
        lines.push(format!(
            "  on disk at the end of a turn, {} (#{}), {}:",
            ago(s.ts, now),
            s.seq,
            inline_text(&s.path, 200)
        ));
        lines.extend(
            snapshot_lines(&SnapshotFacts::from(s))
                .into_iter()
                .map(|l| format!("  │ {l}")),
        );
    }
    Block {
        text: lines.join("\n"),
        task: Some(t.id),
        elsewhere: None,
    }
}

fn board_block(state: &ChannelState, me: &str, mc: &str) -> Option<Block> {
    let mut open: Vec<&Task> = state
        .tasks
        .values()
        .filter(|t| {
            t.state != TaskState::Done
                && t.state != TaskState::Landing
                && t.archived != Some(true)
                && t.owner.as_deref() != Some(me)
        })
        .collect();
    open.sort_by_key(|t| t.id);
    if open.is_empty() {
        return None;
    }
    let shown: Vec<String> = open
        .iter()
        .take(BOARD_SHOWN)
        .map(|t| {
            format!(
                "{} {}{}: {}",
                task_id(t.id),
                task_state_word(t),
                match t.owner.as_deref().filter(|o| !o.is_empty()) {
                    Some(o) => format!(" @{}", inline_text(o, 40)),
                    None => " unassigned".to_owned(),
                },
                inline_text(&t.title, 120)
            )
        })
        .collect();
    let rest = open.len() - shown.len();
    let mut lines = vec!["The board you keep as lead:".to_owned()];
    lines.extend(shown);
    if rest > 0 {
        lines.push(format!("and {rest} more: {mc} task"));
    }
    Some(Block {
        text: lines.join("\n"),
        task: None,
        elsewhere: Some(format!("the board ({mc} task)")),
    })
}

fn comment_blocks(state: &ChannelState, me: &str, mc: &str) -> Vec<Block> {
    comments_waiting(state, me)
        .into_iter()
        .map(|(spec, seqs)| Block {
            text: format!(
                "#{}'s spec “{}”: {}",
                spec.ask,
                inline_text(
                    &spec_title(spec.ask, &spec.text, state.ask_heads.get(&spec.ask)),
                    120
                ),
                comments_line(spec.ask, &seqs, mc)
            ),
            task: None,
            elsewhere: Some(format!(
                "comments on #{}'s spec ({mc} show {})",
                spec.ask, spec.ask
            )),
        })
        .collect()
}

fn footer(left: &[&Block], mc: &str) -> String {
    let ids: Vec<String> = left.iter().filter_map(|b| b.task.map(task_id)).collect();
    let named = &ids[..ids.len().min(FOOTER_IDS)];
    let mut parts: Vec<String> = Vec::new();
    if !named.is_empty() {
        parts.push(if ids.len() > named.len() {
            format!(
                "{} and {} more of your tasks ({mc} task lists them all; {mc} task show T<n> shows one)",
                named.join(", "),
                ids.len() - named.len()
            )
        } else {
            format!("{} ({mc} task show {})", named.join(", "), named[0])
        });
    }
    parts.extend(left.iter().filter_map(|b| b.elsewhere.clone()));
    format!("Not shown here, to keep this short: {}", parts.join("; "))
}

fn assemble(header: Option<&str>, shown: &[&Block], left: &[&Block], mc: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    if let Some(h) = header.filter(|_| !shown.is_empty()) {
        out.push(h.to_owned());
    }
    out.extend(shown.iter().map(|b| b.text.clone()));
    if !left.is_empty() {
        out.push(footer(left, mc));
    }
    out.join("\n")
}

pub fn reentry_text(
    state: &ChannelState,
    me: &str,
    now: i64,
    max: usize,
    mc: &str,
) -> Option<String> {
    let mut mine: Vec<(&Task, Part)> = state
        .tasks
        .values()
        .filter_map(|t| part_in(t, me).map(|p| (t, p)))
        .collect();
    mine.sort_by(|a, b| {
        if a.1 == b.1 {
            a.0.id.cmp(&b.0.id)
        } else if a.1 == Part::Owner {
            std::cmp::Ordering::Less
        } else {
            std::cmp::Ordering::Greater
        }
    });
    let board = if state.lead.as_deref() == Some(me) {
        board_block(state, me, mc)
    } else {
        None
    };
    let lead = lead_checkpoint(state, me);
    let comments = comment_blocks(state, me, mc);
    let has_comments = !comments.is_empty();
    let mut blocks: Vec<Block> = mine
        .iter()
        .map(|(t, part)| task_block(t, *part, now, mc))
        .collect();
    blocks.extend(comments);
    if let Some(l) = &lead {
        blocks.push(lead_block(l, now, mc));
    }
    blocks.extend(board);
    if let Some(c) = &state.compact {
        blocks.push(Block {
            text: format!(
                "The channel's history is compacted through #{}: {}",
                c.through,
                inline_text(&c.summary, 400)
            ),
            task: None,
            elsewhere: Some(format!("the compacted history ({mc} compact)")),
        });
    }
    if blocks.is_empty() {
        return None;
    }
    let header = (!mine.is_empty() || lead.is_some() || has_comments).then_some(HEADER);
    let mut shown: Vec<usize> = Vec::new();
    let mut used: i64 = 0;
    for (i, block) in blocks.iter().enumerate() {
        let first = header.map_or(-1, |h| js::len(h) as i64) + 1;
        let cost = (if used != 0 { 1 } else { first }) + js::len(&block.text) as i64;
        if used + cost <= max as i64 {
            shown.push(i);
            used += cost;
        }
    }
    let text_of = |shown: &[usize]| {
        let s: Vec<&Block> = shown.iter().map(|i| &blocks[*i]).collect();
        let left: Vec<&Block> = (0..blocks.len())
            .filter(|i| !shown.contains(i))
            .map(|i| &blocks[i])
            .collect();
        assemble(header, &s, &left, mc)
    };
    let mut text = text_of(&shown);
    while js::len(&text) > max && !shown.is_empty() {
        shown.pop();
        text = text_of(&shown);
    }
    if js::len(&text) <= max {
        return Some(text);
    }
    let mut pointers = Vec::new();
    if let Some(l) = &lead {
        pointers.push(format!(
            "{}; your lead checkpoint: {}",
            pointer(mc),
            lead_note(l, mc)
        ));
    }
    pointers.push(pointer(mc));
    pointers.into_iter().find(|p| js::len(p) <= max)
}
