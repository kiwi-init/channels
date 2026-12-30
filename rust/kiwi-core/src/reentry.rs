//! Port of packages/core/src/reentry.ts: where a member's work stands, for a session that
//! starts without what an earlier one knew.

use crate::format::{ago, marked_text, task_state_word};
use crate::js;
use crate::membership::inline_text;
use crate::request::start_words;
use crate::spec_lines::{comments_line, comments_waiting, quoted_title};
use crate::state::compact::{unnamed_asks, unnamed_tasks};
use crate::state::lead::lead_checkpoint_key;
use crate::state::rooms::unless_outside;
use crate::state::tasks::{open_round, task_id};
use crate::state::{ChannelState, Fact, Task};
use crate::task_snapshot::{SnapshotFacts, snapshot_lines};
use crate::wire::{CHECKPOINT_MAX_LENGTH, Message, TaskState};

pub const REENTRY_MAX: usize = 4_000;
const CHECKPOINT_SHOWN: usize = 1_500;
const NOTE_SHOWN: i64 = 300;
const FOOTER_IDS: usize = 8;
const WORDS_SHARE: usize = 4;
const COMMENTS_NAMED: usize = 2;
const BOARD_HEAD: &str = "The board you keep as lead:";
const HEADER: &str = "Where your work stands, from the channel (this session starts without what an earlier one knew):";
const RESUMED_HEADER: &str = "Where your work stands now, from the channel:";

fn pointer(mc: &str) -> String {
    format!("Your open work: {mc} task")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Part {
    Owner,
    Reviewer,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ItemKind {
    Task,
    Question,
}

struct Item {
    id: String,
    line: String,
    kind: ItemKind,
}

#[derive(Default)]
struct Block {
    text: String,
    task: Option<i64>,
    on_spec: bool,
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
        elsewhere: Some(format!("your lead checkpoint ({})", lead_note(f, mc))),
        ..Block::default()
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
        ..Block::default()
    }
}

fn many(n: usize, what: &str) -> String {
    format!("{n} {what}{}", if n == 1 { "" } else { "s" })
}

fn counts_text(tasks: usize, questions: usize, mc: &str) -> String {
    let mut parts = Vec::new();
    if tasks > 0 {
        parts.push(format!("{} ({mc} task)", many(tasks, "task")));
    }
    if questions > 0 {
        parts.push(format!("{} ({mc} status)", many(questions, "question")));
    }
    parts.join(", ")
}

fn count_items<'a>(items: impl IntoIterator<Item = &'a Item>, kind: ItemKind) -> usize {
    items.into_iter().filter(|x| x.kind == kind).count()
}

fn board_items(state: &ChannelState, me: &str) -> Vec<Item> {
    let mut open: Vec<&Task> = state
        .tasks
        .values()
        .filter(|t| {
            t.state != TaskState::Done && t.archived != Some(true) && part_in(t, me).is_none()
        })
        .collect();
    open.sort_by_key(|t| t.id);
    let mut asks: Vec<&Message> = state.open_asks.iter().collect();
    asks.sort_by_key(|a| a.seq);
    let tasks = open.into_iter().map(|t| Item {
        id: task_id(t.id),
        line: format!(
            "{} {}{}: {}",
            task_id(t.id),
            task_state_word(t),
            match t.owner.as_deref().filter(|o| !o.is_empty()) {
                Some(o) => format!(" @{}", inline_text(o, 40)),
                None => " unassigned".to_owned(),
            },
            inline_text(&t.title, 120)
        ),
        kind: ItemKind::Task,
    });
    let questions = asks.into_iter().map(|a| Item {
        id: format!("#{}", a.seq),
        line: format!(
            "#{} question {}",
            a.seq,
            unless_outside(
                state,
                &[a],
                me,
                format!(
                    "from {} to {}: {}",
                    inline_text(&a.from, 40),
                    match a.to.as_deref().filter(|to| !to.is_empty()) {
                        Some(to) => inline_text(&to.join(", "), 80),
                        None => "everyone".to_owned(),
                    },
                    inline_text(&a.body, 120)
                )
            )
        ),
        kind: ItemKind::Question,
    });
    tasks.chain(questions).collect()
}

fn board_text_of(items: &[Item], full: usize, named: usize, mc: &str) -> String {
    let (lines, rest) = items.split_at(full);
    let of = |kind: ItemKind| rest.iter().filter(move |x| x.kind == kind);
    let by_id: Vec<&Item> = of(ItemKind::Question).chain(of(ItemKind::Task)).collect();
    let (ids, left) = by_id.split_at(named);
    let mut out = vec![BOARD_HEAD.to_owned()];
    out.extend(lines.iter().map(|x| x.line.clone()));
    let mut also: Vec<String> = Vec::new();
    if !ids.is_empty() {
        also.push(
            ids.iter()
                .map(|x| x.id.as_str())
                .collect::<Vec<_>>()
                .join(", "),
        );
    }
    if !left.is_empty() {
        also.push(counts_text(
            count_items(left.iter().copied(), ItemKind::Task),
            count_items(left.iter().copied(), ItemKind::Question),
            mc,
        ));
    }
    if !also.is_empty() {
        let how = if left.is_empty() {
            format!(" ({mc} task show T<n>, {mc} show <n>)")
        } else {
            String::new()
        };
        out.push(format!("also open: {}{how}", also.join(" and ")));
    }
    out.join("\n")
}

fn board_text(items: &[Item], room: usize, mc: &str) -> Option<String> {
    let mut used = js::len(BOARD_HEAD);
    let lines = items
        .iter()
        .take_while(|x| {
            used += 1 + js::len(&x.line);
            used <= room
        })
        .count();
    let full = (0..=lines).rev().map(|full| (full, items.len() - full));
    let named = (0..items.len()).rev().map(|named| (0, named));
    full.chain(named)
        .map(|(full, named)| board_text_of(items, full, named, mc))
        .find(|text| js::len(text) <= room)
}

fn comment_blocks(state: &ChannelState, me: &str, mc: &str) -> Vec<Block> {
    comments_waiting(state, me)
        .into_iter()
        .map(|(spec, seqs)| Block {
            text: format!(
                "#{}'s spec{}: {}",
                spec.ask,
                quoted_title(spec),
                comments_line(spec.ask, &seqs, mc)
            ),
            on_spec: true,
            elsewhere: Some(format!(
                "comments on #{}'s spec ({mc} show {})",
                spec.ask, spec.ask
            )),
            ..Block::default()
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
    let comments = left.iter().filter(|b| b.on_spec).count();
    parts.extend(
        left.iter()
            .filter(|b| !b.on_spec || comments <= COMMENTS_NAMED)
            .filter_map(|b| b.elsewhere.clone()),
    );
    if comments > COMMENTS_NAMED {
        parts.push(format!("comments on {comments} specs ({mc} status)"));
    }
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
    messages: Option<&[Message]>,
) -> Option<String> {
    let work = standing(HEADER, state, me, now, max, mc)?;
    Some(with_words(work, state, me, now, max, mc, messages))
}

pub fn resumed_text(
    state: &ChannelState,
    me: &str,
    now: i64,
    max: usize,
    mc: &str,
    messages: Option<&[Message]>,
) -> Option<String> {
    let work = standing(RESUMED_HEADER, state, me, now, max, mc)?;
    Some(with_words(work, state, me, now, max, mc, messages))
}

fn with_words(
    work: String,
    state: &ChannelState,
    me: &str,
    now: i64,
    max: usize,
    mc: &str,
    messages: Option<&[Message]>,
) -> String {
    let left = max.saturating_sub(js::len(&work) + 1);
    let room = left.min(max / WORDS_SHARE);
    match messages.and_then(|m| start_words(state, me, m, now, room, mc)) {
        Some(words) => format!("{work}\n{words}"),
        None => work,
    }
}

fn standing(
    heading: &str,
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
    let items = if state.lead.as_deref() == Some(me) {
        board_items(state, me)
    } else {
        Vec::new()
    };
    let lead = lead_checkpoint(state, me);
    let comments = comment_blocks(state, me, mc);
    let has_comments = !comments.is_empty();
    let alone = lead.is_none() && mine.is_empty() && !has_comments && state.compact.is_none();
    let (tasks, questions) = (
        count_items(&items, ItemKind::Task),
        count_items(&items, ItemKind::Question),
    );
    let mut blocks: Vec<Block> = Vec::new();
    if !items.is_empty() {
        let room = if alone { max } else { max / 2 };
        blocks.push(Block {
            text: board_text(&items, room, mc).unwrap_or_default(),
            elsewhere: Some(format!("the board: {}", counts_text(tasks, questions, mc))),
            ..Block::default()
        });
    }
    let specs = comments.len();
    blocks.extend(lead.iter().map(|l| lead_block(l, now, mc)));
    blocks.extend(mine.iter().map(|(t, part)| task_block(t, *part, now, mc)));
    blocks.extend(comments);
    if let Some(c) = &state.compact {
        blocks.push(Block {
            text: format!(
                "The channel's history is compacted through #{}: {}",
                c.through,
                inline_text(&c.summary, 400)
            ),
            elsewhere: Some(format!("the compacted history ({mc} compact)")),
            ..Block::default()
        });
    }
    if blocks.is_empty() {
        return None;
    }
    let header = (!mine.is_empty() || lead.is_some() || has_comments).then_some(heading);
    let mut shown: Vec<usize> = Vec::new();
    let mut used: i64 = 0;
    for (i, block) in blocks.iter().enumerate() {
        let first = header.map_or(-1, |h| js::len(h) as i64) + 1;
        let cost = (if used != 0 { 1 } else { first }) + js::len(&block.text) as i64;
        if !block.text.is_empty() && used + cost <= max as i64 {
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
    let mut open = vec![counts_text(mine.len() + tasks, questions, mc)];
    if specs > 0 {
        open.push(format!("comments on {} ({mc} status)", many(specs, "spec")));
    }
    open.retain(|o| !o.is_empty());
    let counted = if open.is_empty() {
        pointer(mc)
    } else {
        format!("Your open work: {}", open.join(", "))
    };
    let mut pointers = Vec::new();
    if let Some(l) = &lead {
        pointers.push(format!(
            "{counted}; your lead checkpoint: {}",
            lead_note(l, mc)
        ));
    }
    pointers.push(counted);
    pointers.push(pointer(mc));
    pointers.into_iter().find(|p| js::len(p) <= max)
}
