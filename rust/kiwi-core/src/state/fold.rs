//! Port of packages/core/src/state/fold.ts.
//!
//! The fold: messages in relay order become `ChannelState`. The TS `cursor()` closure
//! is the `Cursor` struct here; its closures are methods. Each message is one `step`,
//! with the same order of checks and the same rejection strings. A step that would
//! throw in TS (a field read on a value of the wrong type) returns `Err(Malformed)`,
//! which marks the message forged and "malformed message", as the TS catch does.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;

use serde_json::{Value, json};

use crate::checks::{CheckAsk, choice_in};
use crate::js;
use crate::membership::inline_value;
use crate::permission::permission_answer_in;
use crate::personality::carried_persona;
use crate::prs::{pr_links, tasks_named_by};
use crate::room_rules::{in_room, root_of, shut_to};
use crate::scopes::{can_post, refusal, scopes_of};
use crate::serde_util::{OMap, OSet};
use crate::state::asks::{
    AskLookup, ask_head_of, ask_of_message, ask_words_in, file_task, file_unfiled, gone_heads,
    mark_issues, pack_asks, read_handed_over, unpack_asks, with_room,
};
use crate::state::assignments::{event_counts, message_counts};
use crate::state::authors::{pack_authors, unpack_authors};
use crate::state::checks::{
    CheckMessage, answer_checks, check_from, close_check, open_check, replace_refusal,
};
use crate::state::clocks::{
    ClockView, Mark, Nudge, NudgeWho, QUIET_MS, TickMark, Wake, nudge, rolled, ticked, timed_step,
    wait_ended_by, wake_got,
};
use crate::state::duty_notes::{DELETED, kept_off_duty, newly_ticked, said_in, said_now};
use crate::state::github::{
    link_safe, merged_before_from, merged_before_of, pr_key, releases_from, repo_key, run_key,
};
use crate::state::landing_steps::{
    StepMark, check_answered, check_closed, check_step, migrate_checks, question_answered,
    question_watched, seed_steps,
};
use crate::state::lead::handover_checkpoint_refusal;
use crate::state::leases::settle;
use crate::state::older_edits::{pack_edits, unpack_edits};
use crate::state::people::{
    AskShape, LEAD, MAIN_LEAD_ONLY, ON_HOLD, allowed_on_hold, answers_ask, answers_lead_ask,
    answers_lead_owned, answers_shape, escalation_targets, is_lead_role, is_person, same_author,
};
use crate::state::places::{
    NewRoom, RoomThen, Whereabouts, pack_places, place_of_message, room_of_new, summarize,
    unpack_places,
};
use crate::state::repos::repos_of;
use crate::state::rooms::{named_by_number, room_name, spec_room, spec_room_id};
use crate::state::specs::{
    SpecEvent, cancelled_with_spec, closes_on_its_own, fold_spec, note_spec_comment, spec_gate,
    with_title_only,
};
use crate::state::tasks::{
    FromWho, ReviewMark, back_to_review, check_change_refusal, close_cancelled,
    landing_touched_by_ask, landing_touched_by_close, task_id,
};
use crate::state::types::*;
use crate::steps::steps_of_then;
use crate::wire::{
    EVENT_OPS_VERSION, FOLD_RULES, GENERAL_ROOM, GITHUB_CLOSED_KEEP_MS, HANDOVER_CHECKPOINT_OPS,
    MAX_GOAL_NAME, MAX_ROOMS, Message, POWERS, Power, TaskState, Trust, WakeGot, WakeSeen,
    editable, ignored, is_overlay, overlaid, power_change, room_id_ok, truthy,
};

const CLOCK_BLIND_OPS: [&str; 24] = [
    "hello",
    "card",
    "picture.set",
    "react",
    "msg.edit",
    "msg.delete",
    "fact.set",
    "fact.del",
    "lease.take",
    "lease.free",
    "doc.open",
    "turn",
    "spec.set",
    "spec.ready",
    "spec.unready",
    "spec.approve",
    "spec.result",
    "spec.delete",
    "ask.name",
    "ask.close",
    "github.rules",
    "github.release",
    "compact",
    "compact.propose",
];

const STALE_MS: i64 = 24 * 3_600_000;
const SENT_WINDOW_MS: i64 = 2 * STALE_MS;
const KEEP_SEQS: i64 = 5_000;
const SENT_CAP: usize = 3_000;
const RUN_RULES: i64 = 25;
const STEP_RULES: i64 = 27;
const ISSUE_MARK_RULES: i64 = 40;
const NOT_IN_ROOM: &str =
    "a reaction, an edit or a deletion in a members-only room is for a message in that room";
const CHECK_IN_ROOM: &str =
    "a check is asked where everybody can see it, not in a members-only room";
const PASSED_ASKS_KEPT: usize = 500;

/// The tasks a step mark closed, kept for `closedNote` in order.
#[derive(Default)]
pub(crate) struct Closings(std::cell::RefCell<Vec<(i64, String, i64)>>);

impl Closings {
    pub(crate) fn note(&self, t: &Task, seq: i64) {
        self.0.borrow_mut().push((t.id, t.title.clone(), seq));
    }
}

/// `step_mark!(closed, mark, seq, by, at)`: a `StepMark` whose `closed` collects into
/// `closed`, for `Cursor::closed_notes` once the mark is done.
macro_rules! step_mark {
    ($closed:ident, $mark:ident, $seq:expr, $by:expr, $at:expr) => {
        let $closed = $crate::state::fold::Closings::default();
        let note = |t: &Task, s: i64| $closed.note(t, s);
        let $mark = StepMark {
            seq: $seq,
            by: $by,
            at: $at,
            closed: &note,
        };
    };
}
pub(crate) use step_mark;

/// The spec event `foldSpec` reads, from a loose event: a missing `text` is "", a
/// missing or ill-typed `v` matches no version, and a verdict other than "accepted" or
/// "back" reads as "dropped" (what TS records for it).
fn spec_event(op: &str, ask: i64, ev: &Ev) -> SpecEvent {
    let v = ev.i64("v").unwrap_or(i64::MIN);
    match op {
        "spec.set" => SpecEvent::Set {
            ask,
            text: ev.str("text").unwrap_or("").to_owned(),
            v: ev.i64("v"),
        },
        "spec.ready" => SpecEvent::Ready { ask, v },
        "spec.unready" => SpecEvent::Unready { ask, v },
        "spec.approve" => SpecEvent::Approve { ask, v },
        "spec.delete" => SpecEvent::Delete { ask, why: None },
        _ => SpecEvent::Result {
            ask,
            verdict: match ev.str("verdict") {
                Some("accepted") => crate::wire::SpecVerdict::Accepted,
                Some("back") => crate::wire::SpecVerdict::Back,
                _ => crate::wire::SpecVerdict::Dropped,
            },
            note: ev.str("note").map(str::to_owned),
            v: ev.i64("v"),
        },
    }
}

fn closed_long_ago(at: i64, hw: i64) -> bool {
    hw - at > GITHUB_CLOSED_KEEP_MS
}

/// A step that TS would have thrown on.
#[derive(Debug)]
pub struct Malformed;

pub type Step<T = ()> = Result<T, Malformed>;

/// `String(x)` for an optional event field (`undefined` when missing).
pub fn jsv(v: Option<&Value>) -> String {
    crate::format::tpl(v)
}

/// A loose reader over an event's JSON, mirroring JavaScript property reads: a missing
/// field is `None`, and a field of another type reads as `None` too.
#[derive(Clone, Copy)]
pub struct Ev<'a>(pub &'a Value);

impl<'a> Ev<'a> {
    pub fn op(&self) -> &'a str {
        self.0.get("op").and_then(Value::as_str).unwrap_or("")
    }
    /// The raw field: `None` when missing, `Some(Null)` when null.
    pub fn get(&self, k: &str) -> Option<&'a Value> {
        self.0.get(k)
    }
    /// `k in ev`.
    pub fn has(&self, k: &str) -> bool {
        self.0.get(k).is_some()
    }
    pub fn str(&self, k: &str) -> Option<&'a str> {
        self.0.get(k).and_then(Value::as_str)
    }
    /// A text field TS calls a string method on: missing or null is `None`, any
    /// other non-string throws.
    pub fn text(&self, k: &str) -> Step<Option<&'a str>> {
        match self.0.get(k) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(s)) => Ok(Some(s)),
            Some(_) => Err(Malformed),
        }
    }
    pub fn i64(&self, k: &str) -> Option<i64> {
        let v = self.0.get(k)?;
        v.as_i64().or_else(|| {
            v.as_f64()
                .filter(|f| f.fract() == 0.0 && f.abs() < 9.0e15)
                .map(|f| f as i64)
        })
    }
    pub fn f64(&self, k: &str) -> Option<f64> {
        self.0.get(k).and_then(Value::as_f64)
    }
    pub fn bool(&self, k: &str) -> Option<bool> {
        self.0.get(k).and_then(Value::as_bool)
    }
    pub fn is_null(&self, k: &str) -> bool {
        matches!(self.0.get(k), Some(Value::Null))
    }
    /// `!!ev[k]`.
    pub fn truthy(&self, k: &str) -> bool {
        truthy(self.0.get(k))
    }
    /// `ev[k] === undefined`.
    pub fn undef(&self, k: &str) -> bool {
        self.0.get(k).is_none()
    }
    /// A typed sub-value (`StepEdit`, `CheckArtifact`, …); a shape TS would choke on throws.
    pub fn typed<T: serde::de::DeserializeOwned>(&self, k: &str) -> Step<Option<T>> {
        match self.0.get(k) {
            None => Ok(None),
            Some(v) => serde_json::from_value(v.clone())
                .map(Some)
                .map_err(|_| Malformed),
        }
    }
}

/// Fields of a message that ride in `rest` until kiwi-proto's typed Message lands.
pub trait MsgX {
    fn rest_field(&self, k: &str) -> Option<&Value>;
    fn permission(&self) -> Option<&Value>;
    fn has_perm(&self) -> bool;
    fn has_settled(&self) -> bool;
    fn check(&self) -> Option<CheckAsk>;
}

impl MsgX for Message {
    fn rest_field(&self, k: &str) -> Option<&Value> {
        self.rest.get(k)
    }
    fn permission(&self) -> Option<&Value> {
        self.rest.get("permission").filter(|p| truthy(Some(p)))
    }
    fn has_perm(&self) -> bool {
        truthy(self.rest.get("perm"))
    }
    fn has_settled(&self) -> bool {
        truthy(self.rest.get("settled"))
    }
    fn check(&self) -> Option<CheckAsk> {
        let c = self.rest.get("check").filter(|c| truthy(Some(c)))?;
        serde_json::from_value(c.clone()).ok()
    }
}

fn is_ask(m: &Message) -> bool {
    m.kind == "ask" || m.kind == "blocking"
}

pub fn starts_after(base: Option<&FoldBase>) -> i64 {
    base.map_or(-1, |b| b.n)
}

pub fn is_question(m: &Message) -> bool {
    is_ask(m) && m.permission().is_none()
}

/// `idHash(id)`: a 53-bit hash of a message id (cyrb53).
pub fn id_hash(id: &str) -> i64 {
    let mut a: u32 = 0xdead_beef;
    let mut b: u32 = 0x41c6_ce57;
    for c in id.encode_utf16() {
        let c = u32::from(c);
        a = (a ^ c).wrapping_mul(2_654_435_761);
        b = (b ^ c).wrapping_mul(1_597_334_677);
    }
    a = (a ^ (a >> 16)).wrapping_mul(2_246_822_507) ^ (b ^ (b >> 13)).wrapping_mul(3_266_489_909);
    b = (b ^ (b >> 16)).wrapping_mul(2_246_822_507) ^ (a ^ (a >> 13)).wrapping_mul(3_266_489_909);
    (4_294_967_296_i64 * i64::from(2_097_151 & b)) + i64::from(a)
}

/// `card(t)`: a long-closed task as a base keeps it.
fn card(t: &Task) -> Task {
    let mut c = t.clone();
    c.detail = None;
    c.from = None;
    c.areas = None;
    c.touched = None;
    c.source = None;
    c.posters = None;
    c.past = None;
    c.notes = Vec::new();
    let cut = c.rounds.len().saturating_sub(1);
    c.rounds = c.rounds.split_off(cut);
    c
}

fn earlier_parent(m: &Message) -> Option<i64> {
    let parent = *m.re.as_ref()?.first()?;
    (parent < m.seq).then_some(parent)
}

fn touch(task: Option<&mut Task>, name: &str, at: i64) {
    let Some(task) = task else { return };
    let was = task
        .touched
        .as_ref()
        .and_then(|t| t.get(name))
        .copied()
        .unwrap_or(0);
    if was < at {
        task.touched
            .get_or_insert_with(Default::default)
            .insert(name.to_owned(), at);
    }
}

fn task_from(t: &BaseTask, stepless: bool) -> Task {
    let mut task = t.task.clone();
    if stepless
        && t.then.as_deref().is_some_and(|x| !x.is_empty())
        && task.steps.is_none()
        && task.state != TaskState::Done
    {
        seed_steps(&mut task, &steps_of_then(t.then.as_deref().unwrap()), true);
    }
    task
}

#[derive(Clone, Debug)]
pub(crate) struct Floor {
    pk: String,
    scopes: Vec<Scope>,
    since: i64,
}

#[derive(Clone, Debug)]
pub(crate) struct RoleFloor {
    name: String,
    pk: String,
    role: Option<String>,
    about: Option<Option<String>>,
    since: i64,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct GuardFloors {
    charter: Option<CharterFloor>,
    hold: Option<HoldFloor>,
    repos: Option<ReposFloor>,
}

/// `seq` None is Infinity.
fn below(since: i64, seq: Option<i64>) -> bool {
    seq.is_none_or(|s| since < s)
}

pub(crate) fn set_role_in(
    members: &mut OMap<String, Member>,
    lead: Option<String>,
    target: &str,
    role: Option<&str>,
    about: Option<Option<&str>>,
) -> Option<String> {
    let leads = is_lead_role(role);
    let mut next = lead.clone();
    if leads {
        if let Some(l) = lead.as_deref().filter(|l| !l.is_empty()) {
            if l != target {
                if let Some(was) = members.get_mut(l) {
                    was.role = None;
                }
            }
        }
        next = Some(target.to_owned());
    } else if lead.as_deref() == Some(target) {
        next = None;
    }
    let Some(t) = members.get_mut(target) else {
        return next;
    };
    t.role = if leads {
        Some(LEAD.to_owned())
    } else {
        role.filter(|r| !r.is_empty()).map(str::to_owned)
    };
    if let Some(about) = about {
        t.about = about.filter(|a| !a.is_empty()).map(str::to_owned);
    }
    next
}

fn drain_floors(
    floors: &mut VecDeque<Floor>,
    scopes_by_key: &mut OMap<String, Vec<Scope>>,
    seq: Option<i64>,
) {
    while floors.front().is_some_and(|f| below(f.since, seq)) {
        let f = floors.pop_front().unwrap();
        scopes_by_key.insert(f.pk, f.scopes);
    }
}

fn drain_role_floors(
    floors: &mut VecDeque<RoleFloor>,
    members: &mut OMap<String, Member>,
    lead: Option<String>,
    seq: Option<i64>,
) -> Option<String> {
    let mut next = lead;
    while floors.front().is_some_and(|f| below(f.since, seq)) {
        let f = floors.pop_front().unwrap();
        if members.get(&f.name).is_some_and(|t| t.pk == f.pk) {
            next = set_role_in(
                members,
                next,
                &f.name,
                f.role.as_deref(),
                f.about.as_ref().map(|a| a.as_deref()),
            );
        }
    }
    next
}

#[allow(clippy::too_many_arguments)]
fn drain_guard(
    floors: &mut GuardFloors,
    charter: &mut Option<Charter>,
    hold: &mut Option<Hold>,
    repos: &mut Vec<String>,
    seq: Option<i64>,
    owner_name: &str,
) {
    if floors.charter.as_ref().is_some_and(|f| below(f.since, seq)) {
        let f = floors.charter.take().unwrap();
        *charter = f.text.filter(|t| !t.is_empty()).map(|text| Charter {
            text,
            by: owner_name.to_owned(),
            at: charter.as_ref().map_or(0, |c| c.at),
        });
    }
    if floors.hold.as_ref().is_some_and(|f| below(f.since, seq)) {
        let f = floors.hold.take().unwrap();
        *hold = f.on.then(|| Hold {
            note: f.note.filter(|n| !n.is_empty()),
            by: owner_name.to_owned(),
            at: hold.as_ref().map_or(0, |h| h.at),
        });
    }
    if floors.repos.as_ref().is_some_and(|f| below(f.since, seq)) {
        let f = floors.repos.take().unwrap();
        *repos = repos_of(&f.list);
    }
}

fn empower(m: &mut Member, [adds, answers, manages]: [Option<bool>; 3]) {
    if m.kind != Some(MemberKind::Human) || m.owner {
        return;
    }
    m.adds_agents = adds;
    m.answers_decisions = answers;
    m.manages_agents = manages;
}

/// What `finalize` settles: the cursor's own maps (the fold) or copies (fold-on).
pub(crate) struct Finishing {
    pub members: OMap<String, Member>,
    pub tasks: OMap<i64, Task>,
    pub facts: OMap<String, Fact>,
    pub leases: OMap<String, Lease>,
    pub scopes_by_key: OMap<String, Vec<Scope>>,
    pub floors: VecDeque<Floor>,
    pub role_floors: VecDeque<RoleFloor>,
    pub lead: Option<String>,
    pub guards: GuardFloors,
    pub charter: Option<Charter>,
    pub hold: Option<Hold>,
    pub repos: Vec<String>,
}

/// The fold in progress. Port of the TS `cursor()` closure: its variables are fields,
/// its inner functions methods.
pub struct Cursor {
    pub(crate) now: i64,
    pub(crate) forward: HashSet<i64>,
    pub(crate) base_rules: Option<Option<i64>>,
    pub(crate) base_asks_list: Vec<Arc<Message>>,
    pub(crate) after: i64,
    pub(crate) members: OMap<String, Member>,
    pub(crate) signed: HashSet<String>,
    pub(crate) persona_lead: OMap<String, PersonaLead>,
    pub(crate) powers: OMap<String, PowerFlags>,
    pub(crate) record_of: HashMap<String, RosterMember>,
    pub(crate) duty: Option<Duty>,
    pub(crate) checkpoint: Option<LeadCheckpoint>,
    pub(crate) duty_left: OMap<String, i64>,
    pub(crate) duty_notes: Vec<DutyNote>,
    pub(crate) standbys: OMap<String, Standby>,
    pub(crate) lead_asks: OMap<i64, LeadAsk>,
    pub(crate) lead_owned: OMap<i64, LeadOwned>,
    pub(crate) scopes_by_key: OMap<String, Vec<Scope>>,
    pub(crate) floors: VecDeque<Floor>,
    pub(crate) role_floors: VecDeque<RoleFloor>,
    pub(crate) scope_sets: OMap<String, ScopeSet>,
    pub(crate) role_sets: OMap<String, RoleSet>,
    pub(crate) gone: OMap<String, i64>,
    pub(crate) nicknames: OMap<String, Nickname>,
    pub(crate) lead: Option<String>,
    pub(crate) guards: GuardFloors,
    pub(crate) owner_name: String,
    pub(crate) keys_by_name: HashMap<String, HashSet<String>>,
    pub(crate) tasks: OMap<i64, Task>,
    pub(crate) facts: OMap<String, Fact>,
    pub(crate) docs: OMap<String, String>,
    pub(crate) leases: OMap<String, Lease>,
    pub(crate) reactions: OMap<i64, OMap<String, Reaction>>,
    pub(crate) react_seqs: OSet<i64>,
    pub(crate) chat_by: OMap<i64, String>,
    pub(crate) edits: OMap<i64, Edit>,
    pub(crate) older_edits: OMap<i64, i64>,
    edits_then: bool,
    pub(crate) deleted: OMap<i64, i64>,
    pub(crate) skipped: bool,
    pub(crate) trust: OMap<i64, Trust>,
    pub(crate) rejected: OMap<i64, String>,
    pub(crate) sent: HashMap<String, i64>,
    pub(crate) sent_at: HashMap<String, i64>,
    pub(crate) queue: OMap<String, String>,
    pub(crate) sent_floors: OMap<String, i64>,
    pub(crate) old: OMap<i64, i64>,
    pub(crate) hw: i64,
    pub(crate) places_before: Vec<(Place, i64, i64)>,
    pub(crate) answered: OMap<i64, OSet<String>>,
    pub(crate) closed_asks: HashSet<i64>,
    pub(crate) base_asks: HashSet<i64>,
    pub(crate) askers: HashMap<i64, String>,
    pub(crate) decisions: HashSet<i64>,
    pub(crate) settled_by: HashMap<i64, HashSet<String>>,
    pub(crate) holding: Vec<Arc<Message>>,
    pub(crate) holds_of: OMap<i64, Vec<i64>>,
    pub(crate) timed: OSet<i64>,
    pub(crate) perm_replies: HashMap<i64, Vec<Arc<Message>>>,
    pub(crate) perm_by_seq: HashMap<i64, Arc<Message>>,
    pub(crate) thread_of: OMap<i64, i64>,
    pub(crate) thread_people: OMap<i64, OSet<String>>,
    pub(crate) ask_heads: OMap<i64, AskHead>,
    pub(crate) specs: OMap<i64, Spec>,
    pub(crate) checks: OMap<i64, CheckState>,
    pub(crate) questions: OMap<i64, StepQuestion>,
    pub(crate) passed_asks: OMap<i64, String>,
    pub(crate) specs_only: Option<i64>,
    pub(crate) head: i64,
    pub(crate) rooms: OMap<String, Room>,
    pub(crate) rooms_since: i64,
    pub(crate) secret: OMap<String, SecretRoom>,
    pub(crate) room_of: OMap<i64, String>,
    rooms_kept_after: i64,
    room_unknown: OMap<i64, ()>,
    older: OMap<i64, Whereabouts>,
    pub(crate) place_of: OMap<i64, Place>,
    pub(crate) line_left: Vec<(i64, i64)>,
    // FoldCtx fields the events write.
    pub(crate) charter: Option<Charter>,
    pub(crate) compact: Option<Compact>,
    pub(crate) compact_proposal: Option<Compact>,
    pub(crate) repos: Vec<String>,
    pub(crate) github: GithubState,
    pub(crate) hold: Option<Hold>,
    pub(crate) github_write: Option<i64>,
    pub(crate) branch_prefix: Option<String>,
    pub(crate) quiet_ms: i64,
    pub(crate) review_reset: bool,
    pub(crate) numbered: Option<i64>,
    pub(crate) tap_to_answer: bool,
    pub(crate) main_lead_only: bool,
    pub(crate) checkpoint_daily: Option<CheckpointDaily>,
    pub(crate) checkpoint_asks: Vec<CheckpointAsk>,
    pub(crate) landing: Option<String>,
    pub(crate) landing_steps: Option<Vec<StepSpec>>,
    pub(crate) seen: HashSet<i64>,
    pub(crate) doubled: HashSet<i64>,
    pub(crate) stepped_asks: Vec<Arc<Message>>,
    ask_at: HashMap<i64, Arc<Message>>,
    seats_of: HashMap<String, Vec<RosterMember>>,
    lead_seats: Vec<RosterMember>,
    step_key: String,
    listed: HashSet<String>,
}

/// `fold(messages, roster, now, roomsFloor, guardFloor)`.
pub fn fold(
    messages: &[Message],
    roster: &Roster,
    now: i64,
    rooms_floor: Option<&RoomsFloor>,
    guard_floor: Option<&GuardFloor>,
) -> ChannelState {
    fold_with_base(messages, roster, now, rooms_floor, guard_floor, None, None)
}

/// `fold(..., given, keep)`: resume after a base, and hand the base for the next fold to `keep`.
pub fn fold_with_base(
    messages: &[Message],
    roster: &Roster,
    now: i64,
    rooms_floor: Option<&RoomsFloor>,
    guard_floor: Option<&GuardFloor>,
    given: Option<&FoldBase>,
    keep: Option<&mut dyn FnMut(FoldBase)>,
) -> ChannelState {
    folding(
        messages,
        roster,
        now,
        rooms_floor,
        guard_floor,
        given,
        keep,
        true,
    )
}

#[allow(clippy::too_many_arguments)]
fn folding(
    messages: &[Message],
    roster: &Roster,
    now: i64,
    rooms_floor: Option<&RoomsFloor>,
    guard_floor: Option<&GuardFloor>,
    given: Option<&FoldBase>,
    keep: Option<&mut dyn FnMut(FoldBase)>,
    look_ahead: bool,
) -> ChannelState {
    let mut c = Cursor::new(
        messages,
        roster,
        rooms_floor,
        guard_floor,
        given,
        look_ahead,
    );
    c.finish(now, keep)
}

impl Cursor {
    /// `cursor(messages, roster, roomsFloor, guardFloor, given, lookAhead)`: set up, then step
    /// every message.
    pub fn new(
        messages: &[Message],
        roster: &Roster,
        rooms_floor: Option<&RoomsFloor>,
        guard_floor: Option<&GuardFloor>,
        given: Option<&FoldBase>,
        look_ahead: bool,
    ) -> Cursor {
        let now = 0;
        let from = given.cloned();
        let after = starts_after(given);
        let ahead = |since: i64| since >= after;
        let mut members: OMap<String, Member> = OMap::new();
        let signed: HashSet<String> = roster
            .iter()
            .filter(|r| r.persona.is_some() && r.kind != Some(MemberKind::Computer))
            .map(|r| r.name.clone())
            .collect();
        let mut by_active: Vec<&RosterMember> = roster.iter().collect();
        by_active.sort_by_key(|r| i32::from(r.active));
        for r in by_active {
            if r.kind == Some(MemberKind::Computer) {
                continue;
            }
            let human_not_owner = r.kind == Some(MemberKind::Human) && !r.owner;
            members.insert(
                r.name.clone(),
                Member {
                    name: r.name.clone(),
                    kind: r.kind,
                    display: r.display.clone(),
                    sponsor: r.sponsor.clone(),
                    pk: r.pk.clone(),
                    color: r.color.clone(),
                    picture: None,
                    scopes: scopes_of(r.owner, r.scopes.as_deref()),
                    card: None,
                    runs: r.runs.clone(),
                    persona: r.persona.clone(),
                    adds_agents: (r.adds_agents.unwrap_or(false) && human_not_owner)
                        .then_some(true),
                    answers_decisions: (r.answers_decisions.unwrap_or(false) && human_not_owner)
                        .then_some(true),
                    manages_agents: (r.manages_agents.unwrap_or(false) && human_not_owner)
                        .then_some(true),
                    owner: r.owner,
                    joined: r.at,
                    active: r.active,
                    last_seen: r.at,
                    messages: 0,
                    ops: None,
                    reset: None,
                    turn: None,
                    role: r.role.clone(),
                    about: r.about.clone(),
                },
            );
        }
        let by_joined =
            |members: &OMap<String, Member>, keep: &dyn Fn(&Member) -> bool| -> Vec<String> {
                let mut list: Vec<&Member> = members.values().filter(|m| keep(m)).collect();
                list.sort_by_key(|m| m.joined);
                list.into_iter().map(|m| m.name.clone()).collect()
            };
        let mut worn: HashSet<String> = HashSet::new();
        for name in by_joined(&members, &|x| x.active && is_person(x)) {
            let m = members.get_mut(&name).unwrap();
            if let Some(c) = m.color.clone().filter(|c| !c.is_empty()) {
                if worn.contains(&c) {
                    m.color = None;
                } else {
                    worn.insert(c);
                }
            }
        }
        let mut lead: Option<String> = None;
        for name in by_joined(&members, &|x| x.active && is_lead_role(x.role.as_deref())) {
            let m = members.get_mut(&name).unwrap();
            if lead.is_some() {
                m.role = None;
            } else {
                m.role = Some(LEAD.to_owned());
                lead = Some(m.name.clone());
            }
        }
        if let Some(from) = &from {
            let prior: HashMap<&str, &BaseMember> =
                from.members.iter().map(|p| (p.name.as_str(), p)).collect();
            lead = from.lead.clone();
            for name in by_joined(&members, &|_| true) {
                let m = members.get_mut(&name).unwrap();
                let Some(p) = prior.get(name.as_str()) else {
                    if m.active && is_lead_role(m.role.as_deref()) {
                        if lead
                            .as_deref()
                            .is_some_and(|l| !l.is_empty() && l != m.name)
                        {
                            m.role = None;
                        } else {
                            m.role = Some(LEAD.to_owned());
                            lead = Some(m.name.clone());
                        }
                    }
                    continue;
                };
                m.role = p.role.clone();
                m.about = p.about.clone();
                m.color = p.color.clone();
                if p.picture.is_some() {
                    m.picture = p.picture.clone();
                }
                if p.card.is_some() {
                    m.card = p.card.clone();
                }
                m.last_seen = m.last_seen.max(p.last_seen);
                m.messages = p.messages;
                if p.ops.is_some() {
                    m.ops = p.ops.clone();
                }
                if p.reset.is_some() {
                    m.reset = p.reset.clone();
                }
            }
        }
        let owner_name = members
            .values()
            .find(|x| x.owner)
            .map_or_else(|| "owner".to_owned(), |x| x.name.clone());
        let guards = GuardFloors {
            charter: guard_floor
                .and_then(|g| g.charter.clone())
                .filter(|f| ahead(f.since)),
            hold: guard_floor
                .and_then(|g| g.hold.clone())
                .filter(|f| ahead(f.since)),
            repos: guard_floor
                .and_then(|g| g.repos.clone().flatten())
                .filter(|f| ahead(f.since)),
        };
        let mut keys_by_name: HashMap<String, HashSet<String>> = HashMap::new();
        for r in roster {
            keys_by_name
                .entry(r.name.clone())
                .or_default()
                .insert(r.pk.clone());
        }
        let seats: Vec<RosterMember> = roster
            .iter()
            .filter(|r| r.kind != Some(MemberKind::Computer))
            .cloned()
            .collect();
        let mut persona_lead: OMap<String, PersonaLead> = match from.as_ref() {
            Some(FoldBase {
                lead_keys: Some(keys),
                ..
            }) => keys.iter().cloned().collect(),
            Some(FoldBase {
                persona_leads: Some(names),
                ..
            }) => names
                .iter()
                .flat_map(|(name, was)| {
                    seats
                        .iter()
                        .filter(move |r| r.name == *name)
                        .map(move |r| (r.pk.clone(), *was))
                })
                .collect(),
            _ => OMap::new(),
        };
        let mut powers: OMap<String, PowerFlags> = from
            .as_ref()
            .and_then(|f| f.powers.clone())
            .unwrap_or_default()
            .into_iter()
            .collect();
        struct LeadChange {
            seq: i64,
            pk: String,
            was: Option<bool>,
        }
        struct PowerChange {
            seq: i64,
            pk: String,
            power: Power,
            was: Option<bool>,
        }
        let mut lead_changes: Vec<LeadChange> = Vec::new();
        let mut power_changes: Vec<PowerChange> = Vec::new();
        if look_ahead {
            for m in messages {
                let Some(ev) = m.ev.as_ref().map(Ev) else {
                    continue;
                };
                if m.seq > after
                    && ev.op() == "scope.set"
                    && !ev.undef("wasLead")
                    && !persona_lead.contains_key(&jsv(ev.get("pk")))
                {
                    lead_changes.push(LeadChange {
                        seq: m.seq,
                        pk: jsv(ev.get("pk")),
                        was: ev.bool("wasLead"),
                    });
                }
            }
            for m in messages {
                let Some(ev) = m.ev.as_ref().map(Ev) else {
                    continue;
                };
                if m.seq <= after || ev.op() != "power.set" {
                    continue;
                }
                let (power, _) = power_change(ev.0);
                let pk = jsv(ev.get("pk"));
                if powers
                    .get(&pk)
                    .and_then(|p| p.get(power_name(power)))
                    .is_none()
                {
                    power_changes.push(PowerChange {
                        seq: m.seq,
                        pk,
                        power,
                        was: ev.bool("was"),
                    });
                }
            }
        }
        if !lead_changes.is_empty() || !power_changes.is_empty() {
            let accepted = folding(
                messages,
                roster,
                now,
                rooms_floor,
                guard_floor,
                given,
                None,
                false,
            );
            let took = |seq: i64| {
                accepted.trust.get(&seq) == Some(&Trust::Verified)
                    && !accepted.rejected.contains_key(&seq)
            };
            for c in &lead_changes {
                if !persona_lead.contains_key(&c.pk) && took(c.seq) {
                    if let Some(was) = c.was {
                        persona_lead.insert(c.pk.clone(), PersonaLead::Is(was));
                    }
                }
            }
            for c in &power_changes {
                let name = power_name(c.power);
                if powers.get(&c.pk).and_then(|p| p.get(name)).is_none() && took(c.seq) {
                    let entry = powers.entry(c.pk.clone()).or_default();
                    if let Some(was) = c.was {
                        entry.insert(name.to_owned(), was);
                    }
                }
            }
        }
        let mut record_of: HashMap<String, RosterMember> = HashMap::new();
        for r in roster {
            record_of.insert(r.pk.clone(), r.clone());
        }
        let lead_seats: Vec<RosterMember> = seats
            .iter()
            .filter(|r| signed.contains(&r.name))
            .cloned()
            .collect();
        let mut seats_of: HashMap<String, Vec<RosterMember>> = HashMap::new();
        for r in seats {
            seats_of.entry(r.name.clone()).or_default().push(r);
        }
        let mut c = Cursor {
            now,
            forward: HashSet::new(),
            base_rules: None,
            base_asks_list: Vec::new(),
            after,
            members,
            signed,
            persona_lead,
            powers,
            record_of,
            duty: None,
            checkpoint: None,
            duty_left: OMap::new(),
            duty_notes: Vec::new(),
            standbys: OMap::new(),
            lead_asks: OMap::new(),
            lead_owned: OMap::new(),
            scopes_by_key: OMap::new(),
            floors: VecDeque::new(),
            role_floors: VecDeque::new(),
            scope_sets: OMap::new(),
            role_sets: OMap::new(),
            gone: OMap::new(),
            nicknames: OMap::new(),
            lead,
            guards,
            owner_name,
            keys_by_name,
            tasks: OMap::new(),
            facts: OMap::new(),
            docs: OMap::new(),
            leases: OMap::new(),
            reactions: OMap::new(),
            react_seqs: OSet::default(),
            chat_by: OMap::new(),
            edits: OMap::new(),
            older_edits: OMap::new(),
            edits_then: true,
            deleted: OMap::new(),
            skipped: false,
            trust: OMap::new(),
            rejected: OMap::new(),
            sent: HashMap::new(),
            sent_at: HashMap::new(),
            queue: OMap::new(),
            sent_floors: OMap::new(),
            old: OMap::new(),
            hw: 0,
            places_before: Vec::new(),
            answered: OMap::new(),
            closed_asks: HashSet::new(),
            base_asks: HashSet::new(),
            askers: HashMap::new(),
            decisions: HashSet::new(),
            settled_by: HashMap::new(),
            holding: Vec::new(),
            holds_of: OMap::new(),
            timed: OSet::default(),
            perm_replies: HashMap::new(),
            perm_by_seq: HashMap::new(),
            thread_of: OMap::new(),
            thread_people: OMap::new(),
            ask_heads: OMap::new(),
            specs: OMap::new(),
            checks: OMap::new(),
            questions: OMap::new(),
            passed_asks: OMap::new(),
            specs_only: None,
            head: 0,
            rooms: OMap::new(),
            rooms_since: -1,
            secret: OMap::new(),
            room_of: OMap::new(),
            rooms_kept_after: 0,
            room_unknown: OMap::new(),
            older: OMap::new(),
            place_of: OMap::new(),
            line_left: Vec::new(),
            charter: None,
            compact: None,
            compact_proposal: None,
            repos: Vec::new(),
            github: GithubState::default(),
            hold: None,
            github_write: None,
            branch_prefix: None,
            quiet_ms: QUIET_MS,
            review_reset: false,
            numbered: None,
            tap_to_answer: false,
            main_lead_only: false,
            checkpoint_daily: None,
            checkpoint_asks: Vec::new(),
            landing: None,
            landing_steps: None,
            seen: HashSet::new(),
            doubled: HashSet::new(),
            stepped_asks: Vec::new(),
            ask_at: HashMap::new(),
            seats_of,
            lead_seats,
            step_key: String::new(),
            listed: HashSet::new(),
        };
        let names: Vec<String> = c.members.keys().cloned().collect();
        for name in names {
            let m = &c.members[&name];
            if m.kind != Some(MemberKind::Human) || m.owner {
                continue;
            }
            let pk = m.pk.clone();
            for power in POWERS {
                let held = c.held(&pk, power);
                let m = c.members.get_mut(&name).unwrap();
                let flag = held.then_some(true);
                match power {
                    Power::AddsAgents => m.adds_agents = flag,
                    Power::AnswersDecisions => m.answers_decisions = flag,
                    Power::ManagesAgents => m.manages_agents = flag,
                }
            }
        }
        if let Some(f) = &from {
            c.duty = f.duty.clone().flatten();
            c.checkpoint = f.checkpoint.clone().flatten();
            if let Some(Some(off)) = &f.off_duty {
                c.duty_left = off.left.iter().cloned().collect();
                c.duty_notes = off.notes.clone();
            }
            c.standbys = f.standbys.clone().unwrap_or_default().into_iter().collect();
            c.lead_asks = f
                .lead_asks
                .clone()
                .unwrap_or_default()
                .into_iter()
                .collect();
            c.lead_owned = f
                .lead_owned
                .clone()
                .unwrap_or_default()
                .into_iter()
                .collect();
        }
        for r in roster {
            c.scopes_by_key
                .insert(r.pk.clone(), scopes_of(r.owner, r.scopes.as_deref()));
        }
        if let Some(f) = &from {
            for (pk, scopes) in &f.scopes_by_key {
                c.scopes_by_key.insert(pk.clone(), scopes.clone());
            }
        }
        let mut floors: Vec<Floor> = roster
            .iter()
            .filter(|r| !r.owner && r.later.as_ref().is_some_and(|l| ahead(l.since)))
            .map(|r| {
                let l = r.later.as_ref().unwrap();
                Floor {
                    pk: r.pk.clone(),
                    scopes: l.scopes.clone(),
                    since: l.since,
                }
            })
            .collect();
        floors.sort_by_key(|f| f.since);
        c.floors = floors.into();
        if let Some(f) = &from {
            c.scope_sets = f.scope_sets.iter().cloned().collect();
            c.role_sets = f.role_sets.iter().cloned().collect();
            c.gone = f.gone.clone().unwrap_or_default().into_iter().collect();
            c.nicknames = f
                .nicknames
                .clone()
                .unwrap_or_default()
                .into_iter()
                .collect();
        }
        c.listed = c
            .members
            .values()
            .filter(|m| m.active)
            .map(|m| m.name.clone())
            .collect();
        let gone = &c.gone;
        for m in c.members.values_mut() {
            m.active = m.owner || !gone.contains_key(&m.pk);
        }
        if let Some(d) = c.duty.take() {
            let pk =
                d.pk.clone()
                    .or_else(|| c.seat_here(&d.lead).map(|r| r.pk.clone()));
            if pk.is_some() || !c.seats_of.contains_key(&d.lead) {
                c.duty = Some(Duty { pk, ..d });
            }
        }
        c.end_duty();
        let nicknames = &c.nicknames;
        for m in c.members.values_mut() {
            if is_person(m) {
                continue;
            }
            if let Some(nick) = nicknames.get(&m.pk) {
                m.display = nick.nickname.clone();
            }
        }
        let mut role_floors: Vec<RoleFloor> = roster
            .iter()
            .filter(|r| {
                !r.owner && r.active && r.later_role.as_ref().is_some_and(|l| ahead(l.since))
            })
            .map(|r| {
                let l = r.later_role.as_ref().unwrap();
                RoleFloor {
                    name: r.name.clone(),
                    pk: r.pk.clone(),
                    role: l.role.clone(),
                    about: l.about.clone(),
                    since: l.since,
                }
            })
            .collect();
        role_floors.sort_by_key(|f| f.since);
        c.role_floors = role_floors.into();
        let base_rules = from.as_ref().map(|f| f.rules.unwrap_or(0));
        let runs_kept = base_rules.is_some_and(|r| r >= RUN_RULES);
        let stepless = base_rules.is_some_and(|r| r < STEP_RULES);
        if let Some(f) = &from {
            c.tasks = f
                .tasks
                .iter()
                .map(|t| (t.task.id, task_from(t, stepless)))
                .collect();
            c.facts = f.facts.iter().map(|x| (x.key.clone(), x.clone())).collect();
            c.docs = f.docs.clone().unwrap_or_default().into_iter().collect();
            c.leases = f
                .leases
                .iter()
                .map(|l| (l.name.clone(), l.clone()))
                .collect();
            c.reactions = f
                .reactions
                .iter()
                .map(|(seq, by)| (*seq, by.iter().cloned().collect()))
                .collect();
            c.react_seqs = f.react_seqs.iter().copied().collect();
            c.chat_by = match f.authors.as_ref().and_then(unpack_authors) {
                Some(list) => list.into_iter().collect(),
                None => f.chat_by.iter().cloned().collect(),
            };
            c.edits = f.edits.iter().cloned().collect();
            let then = unpack_edits(f.older_edits.as_ref());
            c.edits_then = then.is_some();
            c.older_edits = then.unwrap_or_default();
            c.deleted = f.deleted.iter().cloned().collect();
            said_now(&mut c.duty_notes, &c.deleted, &c.edits);
            c.skipped = f.skipped == Some(true);
            c.trust = f.trust.iter().cloned().collect();
            c.rejected = f.rejected.iter().cloned().collect();
            c.sent_floors = f
                .sent_floors
                .clone()
                .unwrap_or_default()
                .into_iter()
                .collect();
            c.old = f
                .old_sent
                .clone()
                .unwrap_or_default()
                .into_iter()
                .map(|(seq, hash)| (hash, seq))
                .collect();
            let keys = f.sent_keys.clone().unwrap_or_default();
            for s in f.sent.iter().flatten() {
                let pk = s
                    .key
                    .and_then(|k| usize::try_from(k).ok())
                    .and_then(|k| keys.get(k));
                match (pk, s.ts) {
                    (Some(pk), Some(ts)) => {
                        c.sent.insert(s.id.clone(), s.seq);
                        c.sent_at.insert(s.id.clone(), ts);
                        c.queue.insert(s.id.clone(), pk.clone());
                    }
                    _ => {
                        c.old.insert(id_hash(&s.id), s.seq);
                    }
                }
            }
            c.hw = f.hw.unwrap_or(0);
            c.places_before = f.places_before.clone().unwrap_or_default();
            c.base_asks = f.asks.iter().map(|a| a.seq).collect();
            c.base_asks_list = f.asks.iter().cloned().map(Arc::new).collect();
            c.ask_at = c
                .base_asks_list
                .iter()
                .map(|a| (a.seq, a.clone()))
                .collect();
            let settled = f.lead_keys.is_some();
            c.answered = f
                .answered
                .iter()
                .map(|(seq, by)| {
                    let kept = by.iter().filter(|name| settled || c.counts(*seq, name));
                    (*seq, kept.cloned().collect())
                })
                .collect();
        }
        let asked_by = from.as_ref().and_then(|f| f.asked_by.as_ref());
        c.askers = asked_by
            .and_then(unpack_authors)
            .unwrap_or_default()
            .into_iter()
            .collect();
        for a in c.base_asks_list.iter().map(|a| &**a).chain(messages.iter()) {
            if is_question(a) {
                if a.sealed.is_none() || c.base_asks.contains(&a.seq) {
                    c.askers.insert(a.seq, a.from.clone());
                }
                if a.esc.unwrap_or(false) {
                    c.decisions.insert(a.seq);
                }
            }
        }
        c.holding = c
            .base_asks_list
            .iter()
            .filter(|a| a.holds.as_ref().is_some_and(|h| !h.is_empty()))
            .filter(|a| a.permission().is_none() && a.sealed.is_none())
            .cloned()
            .collect();
        c.holds_of = c
            .holding
            .iter()
            .map(|a| (a.seq, a.holds.clone().unwrap_or_default()))
            .collect();
        if let Some(f) = &from {
            c.thread_of = f.thread_of.iter().cloned().collect();
            c.thread_people = f
                .thread_people
                .iter()
                .map(|(seq, p)| (*seq, p.iter().cloned().collect()))
                .collect();
            c.room_of = f.room_of.iter().cloned().collect();
            c.rooms_kept_after = f.n - KEEP_SEQS;
            c.older = f
                .older_places
                .as_ref()
                .map(unpack_places)
                .unwrap_or_default();
            c.room_unknown = f.room_unknown.iter().flatten().map(|s| (*s, ())).collect();
            let mut heads = f.older_asks.as_ref().map(unpack_asks).unwrap_or_default();
            heads.extend(f.ask_heads.iter().flatten().cloned());
            if base_rules.is_some_and(|r| r < ISSUE_MARK_RULES) {
                mark_issues(&mut heads, &c.tasks);
            }
            let members = &c.members;
            let gone_asks = gone_heads(&heads, |by| members.get(by).is_some_and(|m| !is_person(m)));
            heads.retain(|h| !gone_asks.contains(&h.id));
            for task in c.tasks.values_mut() {
                task.ask = task.ask.filter(|ask| !gone_asks.contains(ask));
            }
            heads.extend(file_unfiled(&mut c.tasks, |t| {
                members.get(&t.created_by).is_some_and(is_person)
            }));
            heads.sort_by_key(|h| h.id);
            c.ask_heads = heads
                .into_iter()
                .map(|mut h| {
                    if c.deleted.contains_key(&h.id) {
                        h.words = Some(DELETED.to_owned());
                    } else if let Some(edit) = c.edits.get(&h.id) {
                        h.words = Some(ask_words_in(&edit.body));
                    }
                    (h.id, with_room(h, &c.room_of, &c.tasks))
                })
                .collect();
            c.specs = f
                .specs
                .iter()
                .flatten()
                .filter(|s| !gone_asks.contains(&s.ask))
                .map(|s| (s.ask, s.clone()))
                .collect();
            if stepless {
                let checks: OMap<i64, CheckState> = f
                    .checks
                    .iter()
                    .flatten()
                    .map(|x| (x.seq, x.clone()))
                    .collect();
                migrate_checks(&mut c.tasks, &checks);
            }
            c.checks = f
                .checks
                .iter()
                .flatten()
                .map(|x| (x.seq, check_from(x)))
                .collect();
            c.questions = f
                .step_questions
                .iter()
                .flatten()
                .map(|q| (q.seq, q.clone()))
                .collect();
            c.passed_asks = f
                .passed_asks
                .clone()
                .unwrap_or_default()
                .into_iter()
                .collect();
            c.specs_only = f.specs_only.flatten();
            c.head = f.n;
        }
        let known: OMap<String, Room> = from
            .as_ref()
            .map(|f| f.rooms.iter().map(|r| (r.id.clone(), r.clone())).collect())
            .unwrap_or_default();
        c.rooms.insert(
            GENERAL_ROOM.to_owned(),
            known.get(GENERAL_ROOM).cloned().unwrap_or(Room {
                id: GENERAL_ROOM.to_owned(),
                name: GENERAL_ROOM.to_owned(),
                created_by: None,
                at: 0,
                posters: None,
                members: None,
                dm: false,
                self_: false,
                spec: None,
                forked_from: None,
            }),
        );
        c.rooms_since = rooms_floor.map_or(-1, |r| r.since);
        if let Some(f) = &from {
            c.secret = f.secret.clone().unwrap_or_default().into_iter().collect();
        }
        for r in rooms_floor
            .filter(|r| ahead(r.since))
            .map(|r| r.list.as_slice())
            .unwrap_or(&[])
        {
            let name = room_name(&Value::from(r.name.as_str()));
            let plain = c.rooms.values().filter(|x| x.spec.is_none()).count();
            if !room_id_ok(&r.id)
                || name.is_empty()
                || (plain >= MAX_ROOMS && !c.rooms.contains_key(&r.id))
            {
                continue;
            }
            let mut room = c
                .rooms
                .get(&r.id)
                .or_else(|| known.get(&r.id))
                .cloned()
                .unwrap_or(Room {
                    id: r.id.clone(),
                    name: String::new(),
                    created_by: None,
                    at: 0,
                    posters: None,
                    members: None,
                    dm: false,
                    self_: false,
                    spec: None,
                    forked_from: None,
                });
            room.name = name;
            c.rooms.insert(r.id.clone(), room);
        }
        for (id, r) in known.iter() {
            if !c.rooms.contains_key(id) {
                c.rooms.insert(id.clone(), named_by_number(r.clone()));
            }
        }
        if let Some(f) = &from {
            c.place_of = f.place_of.iter().cloned().collect();
            c.charter = f.charter.clone();
            c.compact = f.compact.clone();
            c.compact_proposal = f.compact_proposal.clone();
            c.repos = repos_of(f.repos.as_deref().unwrap_or(&[]));
            if let Some(g) = &f.github {
                c.github.prs = g
                    .prs
                    .iter()
                    .map(|p| (pr_key(&p.repo, p.number), link_safe(p)))
                    .collect();
                c.github.merged_before = merged_before_from(&g.merged_before);
                c.github.checks = g
                    .checks
                    .iter()
                    .map(|(k, runs)| {
                        (
                            k.clone(),
                            runs.iter()
                                .map(|r| (r.name.clone(), link_safe(r)))
                                .collect(),
                        )
                    })
                    .collect();
                c.github.issues = g
                    .issues
                    .iter()
                    .flatten()
                    .map(|i| (pr_key(&i.repo, i.number), link_safe(i)))
                    .collect();
                c.github.rules = g
                    .rules
                    .iter()
                    .flatten()
                    .map(|r| (repo_key(&r.repo), r.clone()))
                    .collect();
                c.github.releases = releases_from(g.releases.as_deref());
                if runs_kept {
                    c.github.runs = g
                        .runs
                        .iter()
                        .flatten()
                        .map(|r| (run_key(&r.repo, r.run), r.clone()))
                        .collect();
                    c.github.runs_since = g.runs_since.flatten();
                    c.github.runs_forgotten = g.runs_forgotten.flatten();
                }
            }
            c.hold = f.hold.clone();
            c.github_write = f.github_write.flatten();
            c.branch_prefix = f.branch_prefix.clone().flatten();
            c.quiet_ms = f.quiet_ms.unwrap_or(QUIET_MS);
            c.review_reset = f.review_reset.unwrap_or(false);
            c.numbered = f.numbered;
            c.tap_to_answer = f.tap_to_answer.unwrap_or(false);
            c.main_lead_only = f.main_lead_only.unwrap_or(false);
            c.checkpoint_daily = f.checkpoint_daily.clone();
            c.checkpoint_asks = f.checkpoint_asks.clone().unwrap_or_default();
            c.landing = f.landing.clone().flatten();
            c.landing_steps = f.landing_steps.clone().flatten();
        }
        for m in messages {
            if m.seq > after {
                if c.seen.contains(&m.seq) {
                    c.doubled.insert(m.seq);
                } else {
                    c.seen.insert(m.seq);
                }
            }
        }
        let ids: Vec<i64> = c.tasks.keys().copied().collect();
        for id in ids {
            c.time_task(id);
        }
        c.base_rules = from.map(|f| f.rules);
        for m in messages {
            c.step(Arc::new(m.clone()));
        }
        c
    }

    // ---- the closures of cursor() ----

    pub(crate) fn held(&self, pk: &str, power: Power) -> bool {
        match self.powers.get(pk).and_then(|p| p.get(power_name(power))) {
            Some(v) => *v,
            None => self.record_of.get(pk).is_some_and(|r| r.power(power)),
        }
    }

    pub(crate) fn trusted(&self, pk: &str, member: &Member) -> bool {
        member.kind == Some(MemberKind::Human)
            && !member.owner
            && can_post(self.scopes_by_key.get(pk).map_or(&[][..], Vec::as_slice))
            && POWERS.iter().all(|p| self.held(pk, *p))
    }

    fn powers_of(&self, pk: &str) -> [Option<bool>; 3] {
        [
            Power::AddsAgents,
            Power::AnswersDecisions,
            Power::ManagesAgents,
        ]
        .map(|p| self.held(pk, p).then_some(true))
    }

    fn counts(&self, ask: i64, name: &str) -> bool {
        self.ask_at
            .get(&ask)
            .is_some_and(|a| answers_ask(&self.members, a, name))
    }

    pub(crate) fn is_lead_now(&self, member: &Member) -> bool {
        self.lead_now().as_deref() == Some(member.name.as_str())
            && if self.duty.is_some() {
                self.leads(member)
            } else {
                !self.signed.contains(&member.name) || self.home_leads(member)
            }
    }

    fn person_at(&self, pk: &str) -> Option<&str> {
        let sponsor = self.record_of.get(pk)?.sponsor.as_ref()?;
        Some(sponsor.user.as_str())
    }

    fn judges(&self, ask: i64, member: &Member) -> bool {
        let Some(head) = self.ask_heads.get(&ask) else {
            return false;
        };
        let person = match self.record_of.get(&self.step_key) {
            Some(r) => r.owner || r.kind == Some(MemberKind::Human),
            None => is_person(member),
        };
        person
            && (member.owner
                || member.answers_decisions == Some(true)
                || match &head.pk {
                    None => same_author(self.members.get(&head.by), Some(member)),
                    Some(pk) => {
                        *pk == self.step_key
                            || self
                                .person_at(pk)
                                .is_some_and(|p| self.person_at(&self.step_key) == Some(p))
                    }
                })
    }

    fn signed_leads(&self, pk: &str, name: &str, persona: Option<&Persona>) -> bool {
        match self.persona_lead.get(pk) {
            Some(PersonaLead::Is(b)) => *b,
            _ => self.signed.contains(name) && persona.is_some_and(|p| p.role == Role::Lead),
        }
    }

    fn home_leads(&self, member: &Member) -> bool {
        is_lead_role(member.role.as_deref())
            || match self.record_of.get(&self.step_key) {
                Some(r) => self.signed_leads(&r.pk, &r.name, r.persona.as_ref()),
                None => self.signed_leads(&member.pk, &member.name, member.persona.as_ref()),
            }
    }

    /// `leads(member)`.
    pub(crate) fn leads(&self, member: &Member) -> bool {
        if member.owner {
            return true;
        }
        let Some(duty) = &self.duty else {
            return self.home_leads(member);
        };
        member.name == duty.lead && duty.pk.as_ref().is_none_or(|pk| *pk == self.step_key)
    }

    pub(crate) fn leads_name(&self, name: &str) -> bool {
        self.members.get(name).is_some_and(|m| self.leads(m))
    }

    fn present(&self, r: &RosterMember) -> bool {
        r.owner || !self.gone.contains_key(&r.pk)
    }

    fn seat_here(&self, name: &str) -> Option<&RosterMember> {
        self.seat_among(&self.members, name)
    }

    fn seat_among(&self, members: &OMap<String, Member>, name: &str) -> Option<&RosterMember> {
        let ops = members.get(name).and_then(|m| m.ops.as_ref());
        let heard = |r: &&RosterMember| ops.is_some_and(|ops| ops.contains_key(&r.pk));
        let here = || {
            self.seats_of
                .get(name)
                .into_iter()
                .flatten()
                .filter(|r| self.present(r))
        };
        here().rfind(heard).or_else(|| here().next())
    }

    fn agent_here(&self, name: &str) -> bool {
        self.seat_here(name)
            .is_some_and(|r| !r.owner && r.kind != Some(MemberKind::Human))
    }

    fn end_duty(&mut self) {
        let holder = self.duty.as_ref().and_then(|d| d.pk.as_ref());
        if holder.is_some_and(|pk| self.gone.contains_key(pk)) {
            self.duty = None;
        }
    }

    pub(crate) fn duty_seq(&self) -> i64 {
        self.duty.as_ref().map_or(0, |d| d.since)
    }

    fn shown_duty(&self) -> Option<&Duty> {
        self.duty.as_ref().filter(|d| {
            let holder = d.pk.as_ref().and_then(|pk| self.record_of.get(pk));
            holder.is_some_and(|r| r.active)
        })
    }

    pub(crate) fn home_lead(&self) -> Option<String> {
        self.home_lead_among(&self.members, self.lead.as_deref(), |_| true)
    }

    fn home_lead_among(
        &self,
        members: &OMap<String, Member>,
        by_role: Option<&str>,
        counts: impl Fn(&RosterMember) -> bool,
    ) -> Option<String> {
        self.lead_seats
            .iter()
            .find(|r| {
                self.signed_leads(&r.pk, &r.name, r.persona.as_ref())
                    && self
                        .seat_among(members, &r.name)
                        .is_some_and(|x| x.pk == r.pk)
                    && counts(r)
            })
            .map(|r| r.name.clone())
            .or_else(|| {
                by_role
                    .filter(|l| !l.is_empty() && !self.signed.contains(*l))
                    .filter(|l| self.seat_among(members, l).is_some_and(&counts))
                    .map(str::to_owned)
            })
    }

    pub(crate) fn lead_now(&self) -> Option<String> {
        self.duty
            .as_ref()
            .map(|d| d.lead.clone())
            .or_else(|| self.home_lead())
    }

    fn owner_here(&self) -> Option<String> {
        self.members
            .values()
            .find(|x| x.owner && x.active)
            .map(|x| x.name.clone())
    }

    fn lead_here(&self) -> Option<String> {
        self.lead_now().or_else(|| self.owner_here())
    }

    fn stands_for(&self, name: &str) -> Option<String> {
        if self.seat_here(name).is_some() {
            Some(name.to_owned())
        } else {
            self.owner_here()
        }
    }

    pub(crate) fn duty_note(&mut self, note: DutyNote) {
        if !self.duty_left.is_empty() {
            self.duty_notes.push(note);
        }
    }

    /// `closedNote(task, seq)`, for every task a step mark closed.
    pub(crate) fn closed_notes(&mut self, closed: Closings) {
        for (task, title, seq) in closed.0.into_inner() {
            self.duty_note(DutyNote::Closed { task, title, seq });
        }
    }

    fn typed_only(&self, m: &Message, ask: i64) -> bool {
        self.tap_to_answer && self.decisions.contains(&ask) && !m.is_pick() && !m.has_step_reply()
    }

    /// `stillOpen(m)`, reading `members` (the cursor's, or the finishing copy).
    pub(crate) fn still_open_in(&self, m: &Arc<Message>, members: &OMap<String, Member>) -> bool {
        if !is_ask(m) {
            return false;
        }
        if ignored(self.trust.get(&m.seq).copied()) || self.closed_asks.contains(&m.seq) {
            return false;
        }
        if let Some(p) = m.permission() {
            let settled = self
                .settled_by
                .get(&m.seq)
                .is_some_and(|s| s.contains(&m.from));
            let expired = p
                .get("expiresAt")
                .and_then(Value::as_f64)
                .is_some_and(|e| (self.now as f64) > e);
            let answered = self.perm_replies.get(&m.seq).is_some_and(|replies| {
                replies.iter().any(|r| {
                    let by_seq = self
                        .perm_by_seq
                        .get(&r.seq)
                        .is_some_and(|x| Arc::ptr_eq(x, r));
                    permission_answer_in(m, r, &self.trust, members, by_seq).is_some()
                })
            });
            return !(settled || expired || answered);
        }
        if let Some(a) = self.lead_asks.get(&m.seq) {
            return a.answer.is_none();
        }
        if let Some(o) = self.lead_owned.get(&m.seq) {
            return o.answer.is_none();
        }
        self.answered.get(&m.seq).is_none_or(|by| by.is_empty())
    }

    pub(crate) fn still_open(&self, m: &Arc<Message>) -> bool {
        self.still_open_in(m, &self.members)
    }

    /// `clockView()`, over the given tasks, members and leases.
    pub(crate) fn clock_view_of<'a>(
        &'a self,
        tasks: &'a OMap<i64, Task>,
        members: &'a OMap<String, Member>,
        leases: &'a OMap<String, Lease>,
    ) -> ClockView<'a> {
        ClockView {
            tasks,
            open_asks: self
                .holding
                .iter()
                .filter(|m| self.still_open_in(m, members))
                .map(|m| (m.seq, m.holds.as_deref().unwrap_or(&[])))
                .collect(),
            github: &self.github,
            branch_prefix: self.branch_prefix.as_deref(),
            quiet_ms: self.quiet_ms,
            members,
            leases,
        }
    }

    pub(crate) fn clock_view(&self) -> ClockView<'_> {
        self.clock_view_of(&self.tasks, &self.members, &self.leases)
    }

    fn in_line_ids(&self) -> Vec<i64> {
        self.leases
            .values()
            .flat_map(|l| l.queue.iter().filter_map(|q| q.task))
            .collect()
    }

    pub(crate) fn time_task(&mut self, id: i64) {
        let Some(t) = self.tasks.get(&id) else { return };
        if timed_step(t) {
            self.timed.insert(id);
        } else {
            self.timed.shift_remove(&id);
        }
    }

    /// `tickTask(t, seq, at, by, endsWait)`.
    pub(crate) fn tick_task(
        &mut self,
        id: i64,
        seq: i64,
        at: i64,
        by: Option<&str>,
        ends_wait: bool,
    ) {
        let Some(t) = self.tasks.get(&id) else { return };
        if let (Some(w), true, Some(by)) = (&t.wait, ends_wait, by) {
            if w.seq != seq {
                let lead = self.lead_here();
                if wait_ended_by(&self.clock_view(), t, by, at, lead.as_deref()) {
                    self.tasks.get_mut(&id).unwrap().wait = None;
                }
            }
        }
        let clock = ticked(
            &self.clock_view(),
            &self.tasks[&id],
            TickMark { seq, at, by },
        );
        self.tasks.get_mut(&id).unwrap().clock = clock;
        self.time_task(id);
    }

    fn roll_one(&mut self, id: i64, at: i64, ended: Option<i64>) {
        let Some(t) = self.tasks.get(&id) else { return };
        let clock = rolled(&self.clock_view(), t, at, ended);
        self.tasks.get_mut(&id).unwrap().clock = clock;
    }

    fn roll_timed(&mut self, at: i64) {
        let waiting = self.in_line_ids();
        if self.timed.is_empty() && waiting.is_empty() {
            return;
        }
        let mut ids: OSet<i64> = self.timed.iter().copied().collect();
        ids.extend(waiting);
        for id in ids.iter() {
            self.roll_one(*id, at, None);
        }
    }

    pub(crate) fn roll_line(&mut self, at: i64) {
        let left = std::mem::take(&mut self.line_left);
        for (id, when) in last_ends(&left) {
            self.roll_one(id, when, Some(when));
        }
        for id in self.in_line_ids() {
            self.roll_one(id, at, None);
        }
    }

    fn close_on_its_own(&mut self, ask: i64, seq: i64, by: &str, at: i64) {
        let Some(spec) = self.specs.get(&ask) else {
            return;
        };
        if closes_on_its_own(&self.tasks, spec) {
            let mut next = spec.clone();
            next.result = Some(SpecResult {
                seq,
                by: by.to_owned(),
                at,
                verdict: crate::wire::SpecVerdict::Accepted,
                note: None,
                auto: true,
            });
            self.specs.insert(ask, next);
        }
    }

    fn room_at(&self, seq: i64) -> Option<&String> {
        self.ask_lookup().room_at(seq)
    }

    fn as_placed<'a>(&self, m: &'a Message) -> Cow<'a, Message> {
        let closed = m
            .room
            .as_ref()
            .filter(|r| self.rooms.get(*r).is_some_and(|x| x.members.is_some()));
        match (earlier_parent(m), closed) {
            (Some(parent), Some(room)) if self.room_at(parent) != Some(room) => {
                Cow::Owned(Message {
                    re: None,
                    ..m.clone()
                })
            }
            _ => Cow::Borrowed(m),
        }
    }

    fn closed_room_of<'a>(&'a self, m: &'a Message) -> Option<&'a String> {
        let room = self.room_of.get(&m.seq).or(m.room.as_ref())?;
        let members = self.rooms.get(room)?.members.as_ref();
        members.map(|_| room)
    }

    fn answers_of(&self, m: &Message) -> Vec<i64> {
        let closed = self.closed_room_of(m);
        let re = m.re.iter().flatten().copied();
        re.filter(|r| closed.is_none_or(|room| self.room_at(*r) == Some(room)))
            .collect()
    }

    fn reaches_out(&self, m: &Message, seq: i64) -> bool {
        let sealed = m.sealed.as_ref().filter(|_| seq != m.seq);
        sealed.is_some_and(|s| self.room_that_counts(seq) != Some(&s.room))
    }

    fn room_that_counts(&self, seq: i64) -> Option<&String> {
        let room = self.room_at(seq)?;
        let refused = self.trust.get(&seq) == Some(&Trust::Refused);
        (!refused || !self.secret.contains_key(room)).then_some(room)
    }

    fn in_thread<'a>(&self, m: &'a Message) -> Cow<'a, Message> {
        match (self.as_placed(m), earlier_parent(m)) {
            (Cow::Owned(_), Some(p)) if matches!(self.place_at(p), Some(Place::Task { .. })) => {
                Cow::Borrowed(m)
            }
            (placed, _) => placed,
        }
    }

    fn place_at(&self, seq: i64) -> Option<Place> {
        self.ask_lookup().place_at(seq).cloned()
    }

    fn open_spec_room(&mut self, ask: i64, by: &str, at: i64) {
        let Some(spec) = self.specs.get(&ask) else {
            return;
        };
        if spec.room.is_some()
            || self.room_at(ask).map_or(GENERAL_ROOM, String::as_str) != GENERAL_ROOM
            || !matches!(self.place_at(ask).unwrap_or(Place::Main), Place::Main)
        {
            return;
        }
        let room = match self.rooms.get(&spec_room_id(ask)) {
            Some(r) => r.clone(),
            None => spec_room(ask, by, at),
        };
        let mut next = spec.clone();
        next.room = Some(room.id.clone());
        self.rooms.insert(room.id.clone(), room);
        self.specs.insert(ask, next);
    }

    fn lost_room(&self, seq: i64) -> bool {
        self.room_unknown.contains_key(&seq)
            || (seq <= self.rooms_kept_after
                && !self.room_of.contains_key(&seq)
                && !self.tasks.contains_key(&seq)
                && self
                    .older
                    .get(&seq)
                    .is_none_or(|w| w.room == RoomThen::Unknown))
    }

    fn name_taken(&self, name: &str, except: Option<&str>) -> bool {
        self.rooms.values().any(|r| {
            Some(r.id.as_str()) != except
                && r.members.is_none()
                && r.spec.is_none()
                && js::lower(&r.name) == js::lower(name)
        })
    }

    pub(crate) fn name_taken_any(&self, name: &str) -> bool {
        self.name_taken(name, None)
    }

    pub(crate) fn name_taken_except(&self, name: &str, except: &str) -> bool {
        self.name_taken(name, Some(except))
    }

    fn refuse(&mut self, seq: i64, why: String) {
        self.trust.insert(seq, Trust::Refused);
        self.rejected.insert(seq, why);
    }

    /// One message folded in.
    pub fn step(&mut self, m: Arc<Message>) {
        if m.seq <= self.after {
            return;
        }
        if is_ask(&m) {
            self.stepped_asks.push(m.clone());
            self.ask_at.insert(m.seq, m.clone());
        }
        for r in m.re.iter().flatten() {
            if *r > m.seq {
                self.forward.insert(*r);
            }
        }
        drain_floors(&mut self.floors, &mut self.scopes_by_key, Some(m.seq));
        let lead = self.lead.take();
        self.lead = drain_role_floors(&mut self.role_floors, &mut self.members, lead, Some(m.seq));
        drain_guard(
            &mut self.guards,
            &mut self.charter,
            &mut self.hold,
            &mut self.repos,
            Some(m.seq),
            &self.owner_name,
        );
        self.step_key = m.pk.clone().unwrap_or_default();
        if self.step_body(&m).is_err() {
            self.trust.insert(m.seq, Trust::Forged);
            self.rejected.insert(m.seq, "malformed message".to_owned());
        }
    }

    fn step_body(&mut self, m: &Arc<Message>) -> Step {
        self.head = self.head.max(m.seq);
        let at = m.rts.unwrap_or(m.ts);
        self.roll_timed(at);
        if self.doubled.contains(&m.seq) {
            self.refuse(m.seq, format!("two messages at #{}", m.seq));
            return Ok(());
        }
        let member_known = self.members.contains_key(&m.from);
        let t = if m.sig_ok
            && m.pk.as_deref().is_some_and(|p| !p.is_empty())
            && self
                .keys_by_name
                .get(&m.from)
                .is_some_and(|k| k.contains(m.pk.as_deref().unwrap()))
        {
            Trust::Verified
        } else {
            Trust::Forged
        };
        self.trust.insert(m.seq, t);
        if t == Trust::Forged || !member_known {
            self.rejected.insert(
                m.seq,
                if member_known {
                    format!("not signed by {}'s key", m.from)
                } else {
                    format!("{} isn't a member", m.from)
                },
            );
            return Ok(());
        }
        let pk = m.pk.clone().unwrap();
        if let Some(gone_at) = self.gone.get(&pk) {
            if m.seq > *gone_at {
                self.refuse(m.seq, "sent after its key was removed".to_owned());
                return Ok(());
            }
        }
        let powers = self.powers_of(&pk);
        let writer = self.members.get_mut(&m.from).unwrap();
        writer
            .ops
            .get_or_insert_with(Default::default)
            .insert(pk.clone(), m.ops.unwrap_or(0));
        empower(writer, powers);
        if let Some(sealed) = &m.sealed {
            self.room_of.insert(m.seq, sealed.room.clone());
        }
        let first = self.sent.get(&m.id).copied().or_else(|| {
            if self.old.is_empty() {
                None
            } else {
                self.old.get(&id_hash(&m.id)).copied()
            }
        });
        if let Some(first) = first {
            if first != m.seq {
                self.refuse(m.seq, format!("a copy of #{first}, sent again"));
                return Ok(());
            }
        }
        if m.rts.is_some_and(|r| r - m.ts > STALE_MS) {
            self.refuse(
                m.seq,
                "signed more than a day before the relay got it".to_owned(),
            );
            return Ok(());
        }
        if m.ts < (self.hw - SENT_WINDOW_MS).max(self.sent_floors.get(&pk).copied().unwrap_or(0)) {
            self.refuse(
                m.seq,
                "signed too long before the latest messages".to_owned(),
            );
            return Ok(());
        }
        self.sent.insert(m.id.clone(), m.seq);
        self.sent_at.insert(m.id.clone(), m.ts);
        self.queue.insert(m.id.clone(), pk.clone());
        self.hw = self.hw.max(m.ts.min(m.rts.unwrap_or(m.ts)));
        if self.queue.len() > SENT_CAP {
            let (id, qpk) = self.queue.shift_remove_index(0).unwrap();
            self.sent.remove(&id);
            let floor = self.sent_at.get(&id).copied().unwrap_or(0) + 1;
            let was = self.sent_floors.get(&qpk).copied().unwrap_or(0);
            self.sent_floors.insert(qpk, was.max(floor));
            self.sent_at.remove(&id);
        }
        if let Some(sealed) = &m.sealed {
            let room = self.secret.get(&sealed.room);
            let why = match room.and_then(|r| r.meta.as_ref().map(|meta| (r, meta))) {
                Some((r, meta))
                    if r.n == sealed.n && in_room(&meta.members, &m.from, m.pk.as_deref()) =>
                {
                    if meta.self_.unwrap_or(false) {
                        Some("a person's own room carries no messages".to_owned())
                    } else if m.kind == "event" && !is_overlay(m) {
                        Some(
                            "a sealed room kept to messages, reactions, edits and deletes"
                                .to_owned(),
                        )
                    } else if overlaid(m).is_some_and(|seq| self.reaches_out(m, seq)) {
                        Some(NOT_IN_ROOM.to_owned())
                    } else if m.check().is_some() {
                        Some(CHECK_IN_ROOM.to_owned())
                    } else {
                        None
                    }
                }
                _ => Some(format!(
                    "{} wasn't in that members-only room, or wrote with a key it no longer uses",
                    m.from
                )),
            };
            if let Some(why) = why {
                self.refuse(m.seq, why);
                return Ok(());
            }
        }
        let refused = refusal(
            self.scopes_by_key.get(&pk).map_or(&[][..], Vec::as_slice),
            m,
        );
        if let Some(r) = refused {
            self.refuse(m.seq, format!("{} {r}", m.from));
            return Ok(());
        }
        let check = m.check();
        let member_person = is_person(&self.members[&m.from]);
        if m.esc.unwrap_or(false) {
            let may: HashSet<String> = escalation_targets(&self.members, &m.from)
                .into_iter()
                .collect();
            let to = m.to.as_deref().unwrap_or(&[]);
            if member_person
                || m.kind == "event"
                || to.is_empty()
                || !to.iter().all(|n| may.contains(n))
            {
                self.refuse(
                    m.seq,
                    "an escalation goes from an agent to its own human and the owner, no one else"
                        .to_owned(),
                );
                return Ok(());
            }
            if let Some(c) = &check {
                if !to.contains(&c.decider) {
                    self.refuse(
                        m.seq,
                        "a check's decider is one of the people it asks".to_owned(),
                    );
                    return Ok(());
                }
            }
            if let Some(why) = replace_refusal(&self.checks, m.seq, &m.from, check.as_ref()) {
                self.refuse(m.seq, why);
                return Ok(());
            }
        }
        let reopened: Vec<i64> = if m.kind == "event" {
            Vec::new()
        } else {
            landing_touched_by_ask(
                &self.tasks,
                &self.checks,
                check.as_ref(),
                m.choices.as_deref(),
                m.holds.as_deref(),
            )
            .into_iter()
            .map(|t| t.id)
            .collect()
        };
        let member_leads = self.leads_name(&m.from);
        let touched: Vec<&Task> = reopened
            .iter()
            .filter_map(|id| self.tasks.get(id))
            .collect();
        let late_check = check_change_refusal(
            &touched,
            FromWho {
                person: member_person,
                lead: member_leads,
            },
            if check.as_ref().and_then(|c| c.replaces).is_none() {
                "adds a check to"
            } else {
                "replaces a check on"
            },
        );
        if let Some(why) = late_check {
            self.refuse(m.seq, why);
            return Ok(());
        }
        if self.hold.is_some()
            && !member_person
            && !allowed_on_hold(m, |n| self.members.get(n).is_some_and(is_person))
        {
            self.refuse(m.seq, ON_HOLD.to_owned());
            return Ok(());
        }
        if m.kind != "event" {
            let placed = self.as_placed(m);
            let parent = earlier_parent(&placed);
            let NewRoom { said, room } = room_of_new(
                |p| self.place_at(p),
                |p| self.room_that_counts(p).cloned(),
                &self.rooms,
                &self.tasks,
                &self.specs,
                &placed,
            );
            if let Some(shut) = shut_to(&self.rooms, &said, &m.from, &self.members) {
                self.refuse(m.seq, shut.why(&said));
                return Ok(());
            }
            if self.main_lead_only
                && said == GENERAL_ROOM
                && !member_person
                && !m.esc.unwrap_or(false)
                && m.permission().is_none()
                && !self.leads(&self.members[&m.from])
            {
                let parent_at = parent.and_then(|p| self.place_at(p));
                let to_one = m.to.as_ref().filter(|t| t.len() == 1).map(|t| t[0].clone());
                let in_main = match parent_at {
                    Some(p) => matches!(p, Place::Main),
                    None => {
                        !(m.task.is_some_and(|t| self.tasks.contains_key(&t)))
                            && !(m.dm.unwrap_or(false)
                                && to_one.as_deref().is_some_and(|o| {
                                    !o.is_empty()
                                        && self.members.contains_key(o)
                                        && root_of(&m.from, &self.members)
                                            != root_of(o, &self.members)
                                }))
                    }
                };
                if in_main {
                    self.refuse(m.seq, MAIN_LEAD_ONLY.to_owned());
                    return Ok(());
                }
            }
            if room == said && parent.is_some_and(|p| self.lost_room(p)) {
                self.room_unknown.insert(m.seq, ());
            }
            self.room_of.insert(m.seq, room.clone());
            if m.sealed.is_some() && is_question(m) {
                self.askers.insert(m.seq, m.from.clone());
            }
            let superseded = open_check(
                &mut self.checks,
                CheckMessage {
                    seq: m.seq,
                    from: &m.from,
                    choices: m.choices.as_deref(),
                    holds: m.holds.as_deref(),
                    check: check.as_ref(),
                },
            );
            if let Some(s) = superseded {
                self.closed_asks.insert(s);
            }
            if check.is_some() {
                if let Some(opened) = self.checks.get(&m.seq).filter(|c| c.seq == m.seq).cloned() {
                    for held in &opened.holds {
                        if let Some(holder) = self.tasks.get_mut(held) {
                            check_step(holder, &opened);
                        }
                    }
                }
            }
            let replaced = check.as_ref().and_then(|c| c.replaces);
            let changed = match replaced {
                None => format!("pre-ship check #{} added after the approval", m.seq),
                Some(r) => format!(
                    "pre-ship check #{r} replaced by #{} after the approval",
                    m.seq
                ),
            };
            for id in &reopened {
                if let Some(t) = self.tasks.get_mut(id) {
                    back_to_review(
                        t,
                        &ReviewMark {
                            seq: m.seq,
                            by: &m.from,
                            ts: at,
                            rts: m.rts,
                        },
                        &changed,
                    );
                }
            }
            let answers = self.answers_of(m);
            let re_kept: Vec<i64> = answers
                .iter()
                .copied()
                .filter(|r| !self.typed_only(m, *r))
                .collect();
            let owner = self
                .members
                .values()
                .find(|x| x.owner)
                .map(|x| x.name.clone());
            answer_checks(
                &mut self.checks,
                m.seq,
                &m.from,
                &m.body,
                Some(&re_kept),
                owner.as_deref(),
            );
            if m.choices.as_ref().is_some_and(|c| !c.is_empty())
                && check.is_none()
                && m.permission().is_none()
                && m.sealed.is_none()
            {
                self.questions.insert(
                    m.seq,
                    StepQuestion {
                        seq: m.seq,
                        from: m.from.clone(),
                        esc: m.esc.unwrap_or(false),
                        to: m.to.clone().filter(|t| !t.is_empty()),
                        choices: m.choices.clone().unwrap(),
                    },
                );
            }
            for r in answers {
                let answered_check = self
                    .checks
                    .get(&r)
                    .filter(|c| c.answer.as_ref().is_some_and(|a| a.seq == m.seq))
                    .cloned();
                if let Some(c) = answered_check {
                    step_mark!(closed, mark, m.seq, &m.from, at);
                    check_answered(&mut self.tasks, &c, &mark);
                    self.closed_notes(closed);
                }
                let Some(question) = self.questions.get(&r).cloned() else {
                    continue;
                };
                let Some(first) = question.choices.first().cloned() else {
                    continue;
                };
                let to = question.to.clone().unwrap_or_default();
                let shape = AskShape {
                    from: &question.from,
                    to: &to,
                    esc: question.esc,
                    plain: true,
                };
                if !answers_shape(&self.members, shape, &m.from) || self.typed_only(m, r) {
                    continue;
                }
                let Some(choice) = choice_in(&m.body, &question.choices) else {
                    continue;
                };
                if *choice != first {
                    if !question_watched(&self.tasks, r) {
                        self.questions.delete(&r);
                    }
                    continue;
                }
                self.questions.delete(&r);
                self.passed_asks.insert(r, first.clone());
                let extra = self.passed_asks.len().saturating_sub(PASSED_ASKS_KEPT);
                let old: Vec<i64> = self.passed_asks.keys().take(extra).copied().collect();
                for o in old {
                    self.passed_asks.delete(&o);
                }
                step_mark!(closed, mark, m.seq, &m.from, at);
                let seen = question_answered(&mut self.tasks, r, &first, &mark);
                self.closed_notes(closed);
                for id in seen {
                    if self
                        .tasks
                        .get(&id)
                        .is_some_and(|t| t.state != TaskState::Landing)
                    {
                        self.tick_task(id, m.seq, at, None, true);
                    }
                }
            }
            let place = place_of_message(
                |p| self.place_at(p),
                &self.tasks,
                &self.members,
                &self.in_thread(m),
            );
            self.place_of.insert(m.seq, place.clone());
            if editable(m) {
                self.chat_by.insert(m.seq, m.from.clone());
            }
            if m.kind == "done" {
                if let Some(task) = m.task {
                    if self
                        .tasks
                        .get(&task)
                        .is_none_or(|t| t.state != TaskState::Done)
                    {
                        self.rejected
                            .insert(m.seq, format!("{} isn't done here", task_id(task)));
                    }
                }
            }
            let is_closed = self.closed_room_of(m).is_some();
            match &place {
                Place::Task { .. } if is_closed => {}
                Place::Task { task } => {
                    if let Some(t) = self.tasks.get_mut(task) {
                        let posters = t.posters.get_or_insert_with(Vec::new);
                        if !posters.contains(&m.from) {
                            posters.push(m.from.clone());
                        }
                    }
                }
                Place::Main if room != GENERAL_ROOM => {
                    if let Some(r) = self.rooms.get_mut(&room) {
                        let posters = r.posters.get_or_insert_with(Vec::new);
                        if !posters.contains(&m.from) {
                            posters.push(m.from.clone());
                        }
                    }
                }
                _ => {}
            }
            if let Place::Task { task } = place
                && !is_closed
            {
                touch(self.tasks.get_mut(&task), &m.from, at);
                let counts = self.tasks.get(&task).is_some_and(|t| {
                    message_counts(self.numbered, t, m.on, &m.from, member_person)
                });
                self.tick_task(task, m.seq, at, counts.then_some(m.from.as_str()), true);
            }
            if let Some(holds) = m.holds.as_ref().filter(|h| !h.is_empty()) {
                if is_ask(m) && m.permission().is_none() && m.sealed.is_none() {
                    self.holding.push(m.clone());
                    self.holds_of.insert(m.seq, holds.clone());
                    for id in holds {
                        self.tick_task(*id, m.seq, at, None, true);
                    }
                }
            }
        }
        if is_ask(m) {
            let on_duty = self.lead_now();
            let to = m.to.as_deref().unwrap_or(&[]);
            match on_duty.filter(|d| !d.is_empty()) {
                Some(d)
                    if m.from != d
                        && to.contains(&d)
                        && read_handed_over(&m.body).is_some_and(|h| h.from == m.from) =>
                {
                    self.lead_asks.insert(
                        m.seq,
                        LeadAsk {
                            sent_to: d,
                            from: m.from.clone(),
                            plain: !m.has_handoff() && !m.has_step(),
                            answer: None,
                        },
                    );
                }
                Some(d)
                    if self.is_lead_now(&self.members[&m.from])
                        && m.permission().is_none()
                        && check.is_none()
                        && !to.is_empty()
                        && to
                            .iter()
                            .all(|t| self.members.get(t).is_some_and(is_person)) =>
                {
                    self.lead_owned.insert(
                        m.seq,
                        LeadOwned {
                            author: d,
                            to: to.to_vec(),
                            esc: m.esc.unwrap_or(false),
                            plain: !m.has_handoff() && !m.has_step(),
                            answer: None,
                        },
                    );
                }
                _ => {}
            }
        }
        {
            let member = self.members.get_mut(&m.from).unwrap();
            member.last_seen = member.last_seen.max(at);
            if !is_overlay(m) {
                member.messages += 1;
            }
        }
        for r in self.answers_of(m) {
            if r >= m.seq {
                continue;
            }
            let room = (!self.lost_room(m.seq) && !self.lost_room(r)).then(|| {
                self.room_of
                    .get(&m.seq)
                    .map_or(GENERAL_ROOM, String::as_str)
                    .to_owned()
            });
            let settles = m.kind != "event"
                && (r > self.after || self.base_asks.contains(&r))
                && !self.closed_asks.contains(&r)
                && !ignored(self.trust.get(&r).copied())
                && !self.typed_only(m, r);
            let said = || DutyNote::Answer {
                ask: r,
                by: m.from.clone(),
                seq: m.seq,
                said: said_in(&m.body),
                room: room.clone(),
            };
            if let Some(handed) = self.lead_asks.get(&r).cloned() {
                if settles
                    && handed.answer.is_none()
                    && answers_lead_ask(
                        &self.members,
                        &handed,
                        self.is_lead_now(&self.members[&m.from])
                            .then_some(m.from.as_str()),
                        &m.from,
                    )
                {
                    self.lead_asks.insert(
                        r,
                        LeadAsk {
                            answer: Some(AnswerMark {
                                by: m.from.clone(),
                                seq: m.seq,
                            }),
                            ..handed
                        },
                    );
                    self.duty_note(said());
                }
            }
            if let Some(owned) = self.lead_owned.get(&r).cloned() {
                if settles
                    && owned.answer.is_none()
                    && answers_lead_owned(&self.members, &owned, &m.from)
                {
                    let to = self.lead_now().unwrap_or_else(|| owned.author.clone());
                    self.lead_owned.insert(
                        r,
                        LeadOwned {
                            answer: Some(OwnedAnswer {
                                by: m.from.clone(),
                                seq: m.seq,
                                to,
                            }),
                            ..owned
                        },
                    );
                    self.duty_note(said());
                }
            }
            let counts = !self.typed_only(m, r) && self.counts(r, &m.from);
            let set = self.answered.entry(r).or_default();
            if counts {
                set.insert(m.from.clone());
            }
            for id in self.holds_of.get(&r).cloned().unwrap_or_default() {
                self.tick_task(id, m.seq, at, None, true);
            }
            if m.has_perm() {
                self.perm_replies.entry(r).or_default().push(m.clone());
                self.perm_by_seq.insert(m.seq, m.clone());
            }
            if !m.has_settled() {
                continue;
            }
            self.settled_by.entry(r).or_default().insert(m.from.clone());
        }

        if m.kind != "event" {
            let parent = earlier_parent(&self.in_thread(m));
            let root = match parent {
                None => m.seq,
                Some(p) => self.ask_lookup().top_of(p),
            };
            self.thread_of.insert(m.seq, root);
            if member_person {
                self.ask_heads.insert(
                    m.seq,
                    ask_head_of(
                        m.seq,
                        &m.from,
                        &self.step_key,
                        &m.body,
                        at,
                        self.room_of.get(&m.seq),
                    ),
                );
            }
            if !self.reaches_out(m, root) {
                note_spec_comment(&mut self.specs, parent, root, m.seq, &m.from);
                let people = self.thread_people.entry(root).or_default();
                people.insert(m.from.clone());
                for t in m.to.iter().flatten() {
                    if !t.starts_with("role:") {
                        people.insert(t.clone());
                    }
                }
            }
        }

        if m.kind == "event" && m.newer.is_some() {
            self.skipped = true;
            self.place_of.insert(m.seq, Place::Main);
            return Ok(());
        }
        let Some(ev_value) = m.ev.as_ref() else {
            return Ok(());
        };
        if m.kind != "event" {
            return Ok(());
        }
        let ev = Ev(ev_value);
        self.step_event(m, ev, at)
    }

    pub(crate) fn reject(&mut self, seq: i64, why: String) {
        self.rejected.insert(seq, why);
    }

    fn step_event(&mut self, m: &Arc<Message>, ev: Ev, at: i64) -> Step {
        let op = ev.op();
        let seq = m.seq;
        let member_person = is_person(&self.members[&m.from]);
        if op == "react" {
            self.react_seqs.insert(seq);
            let target_seq = ev.i64("seq");
            let target = target_seq
                .filter(|s| *s < seq)
                .and_then(|s| self.trust.get(&s).copied());
            let ok = match (target, target_seq) {
                (Some(t), Some(s)) => {
                    !ignored(Some(t))
                        && !self.react_seqs.contains(&s)
                        && self.place_of.contains_key(&s)
                }
                _ => false,
            };
            if !ok {
                self.reject(
                    seq,
                    format!("no message #{} to react to", jsv(ev.get("seq"))),
                );
                return Ok(());
            }
            let target_seq = target_seq.unwrap();
            if ev.is_null("emoji") {
                if let Some(on) = self.reactions.get_mut(&target_seq) {
                    on.delete(&m.from);
                }
            } else {
                let emoji = ev.str("emoji").map(str::to_owned).unwrap_or_default();
                self.reactions
                    .entry(target_seq)
                    .or_default()
                    .insert(m.from.clone(), Reaction { emoji, seq, at });
            }
            if self
                .reactions
                .get(&target_seq)
                .is_some_and(|on| on.is_empty())
            {
                self.reactions.delete(&target_seq);
            }
            return Ok(());
        }
        if op == "msg.edit" || op == "msg.delete" {
            let target = ev.i64("seq");
            let author = target
                .filter(|s| *s < seq)
                .and_then(|s| self.chat_by.get(&s).cloned());
            let shown = jsv(ev.get("seq"));
            match author {
                None => self.reject(
                    seq,
                    format!("no message #{shown} that can be edited or deleted"),
                ),
                Some(a) if !same_author(self.members.get(&a), self.members.get(&m.from)) => {
                    self.reject(seq, format!("only who wrote #{shown} edits or deletes it"));
                }
                Some(_) => {
                    let t = target.unwrap();
                    if self.deleted.contains_key(&t) {
                        self.reject(seq, format!("#{shown} is already deleted"));
                    } else {
                        self.older_edits.delete(&t);
                        let words = if op == "msg.edit" {
                            let body = ev.str("body").unwrap_or("").to_owned();
                            let words = ask_words_in(&body);
                            self.edits.insert(t, Edit { body, at, seq });
                            words
                        } else {
                            self.deleted.insert(t, at);
                            self.edits.delete(&t);
                            DELETED.to_owned()
                        };
                        if let Some(mut head) = self.ask_heads.get(&t).cloned() {
                            head.words = Some(words);
                            self.ask_heads.insert(t, head);
                        }
                        said_now(&mut self.duty_notes, &self.deleted, &self.edits);
                    }
                }
            }
            return Ok(());
        }
        let place = place_of_message(|p| self.place_at(p), &self.tasks, &self.members, m);
        self.place_of.insert(seq, place);
        if op == "ask.close" {
            let ask = ev.i64("ask");
            let asker = ask.and_then(|a| self.askers.get(&a).cloned());
            let shown = jsv(ev.get("ask"));
            match (asker, ask) {
                (Some(asker), Some(ask)) if ask < seq => {
                    if asker != m.from && !member_person {
                        self.reject(seq, "only who asked, or a person, closes an ask".to_owned());
                    } else {
                        let touched = landing_touched_by_close(&self.tasks, &self.checks, ask);
                        let late = check_change_refusal(
                            &touched,
                            FromWho {
                                person: member_person,
                                lead: self.leads_name(&m.from),
                            },
                            "closes a check on",
                        );
                        let reopens: Vec<i64> = touched.iter().map(|t| t.id).collect();
                        if let Some(why) = late {
                            self.reject(seq, why);
                        } else {
                            self.closed_asks.insert(ask);
                            for id in self.holds_of.get(&ask).cloned().unwrap_or_default() {
                                self.tick_task(id, seq, at, None, true);
                            }
                            self.questions.delete(&ask);
                            if let Some(closing) = self
                                .checks
                                .get(&ask)
                                .filter(|c| c.closed.is_none())
                                .cloned()
                            {
                                step_mark!(closed, mark, seq, &m.from, at);
                                check_closed(&mut self.tasks, &closing, &mark);
                                self.closed_notes(closed);
                            }
                            close_check(&mut self.checks, ask, seq);
                            let why = format!("pre-ship check #{ask} closed after the approval");
                            for id in reopens {
                                if let Some(t) = self.tasks.get_mut(&id) {
                                    back_to_review(
                                        t,
                                        &ReviewMark {
                                            seq,
                                            by: &m.from,
                                            ts: at,
                                            rts: m.rts,
                                        },
                                        &why,
                                    );
                                }
                            }
                        }
                    }
                }
                _ => self.reject(
                    seq,
                    format!("#{shown} isn't a question or a step waiting on someone"),
                ),
            }
            return Ok(());
        }
        if op == "ask.name" {
            let ask = ev.i64("ask");
            let head = ask.and_then(|a| self.ask_heads.get(&a).cloned());
            let goal = if ev.is_null("name") {
                None
            } else {
                Some(inline_value(ev.get("name"), MAX_GOAL_NAME as i64))
            };
            match head {
                None => self.reject(
                    seq,
                    format!(
                        "#{} isn't a person's message that tasks are filed under",
                        jsv(ev.get("ask"))
                    ),
                ),
                Some(h) => {
                    if !self.leads_name(&m.from) && h.by != m.from {
                        self.reject(
                            seq,
                            "only the lead, the owner or the person who asked names a goal"
                                .to_owned(),
                        );
                    } else if goal.as_deref() == Some("") {
                        self.reject(seq, "a goal needs a name".to_owned());
                    } else {
                        let id = h.id;
                        let mut next = h;
                        match goal {
                            None => {
                                next.goal = None;
                                next.goal_by = None;
                            }
                            Some(g) => {
                                next.goal = Some(g);
                                next.goal_by = Some(m.from.clone());
                            }
                        }
                        self.ask_heads.insert(id, next);
                    }
                }
            }
            return Ok(());
        }
        if op == "lead.standby" {
            let name = jsv(ev.get("name"));
            let member = &self.members[&m.from];
            if !member.owner && !self.trusted(m.pk.as_deref().unwrap_or(""), member) {
                self.reject(
                    seq,
                    "only the owner or a person the owner trusts approves a standby lead"
                        .to_owned(),
                );
            } else if !ev.truthy("on") {
                self.standbys.delete(&name);
                if Some(name.as_str()) != self.home_lead().as_deref() {
                    self.duty_left.delete(&name);
                }
            } else {
                if !self.agent_here(&name) {
                    self.reject(seq, format!("{name} isn't an agent here"));
                } else {
                    self.standbys.insert(
                        name,
                        Standby {
                            since: seq,
                            by: m.from.clone(),
                        },
                    );
                }
            }
            return Ok(());
        }
        if op == "lead.duty" {
            let home = self.home_lead();
            let current = self.duty_seq();
            let on_duty = self
                .duty
                .as_ref()
                .map(|d| d.lead.clone())
                .or_else(|| home.clone());
            let to = jsv(ev.get("to"));
            let next = self.seat_here(&to).map(|r| r.pk.clone());
            let member = &self.members[&m.from];
            let hands = self.is_lead_now(member);
            let member_owner = member.owner;
            let trusted = self.trusted(m.pk.as_deref().unwrap_or(""), member);
            if ev.i64("from") != Some(current) {
                self.reject(
                    seq,
                    format!(
                        "the lead on duty changed since you looked: hand over from the current assignment ({})",
                        if current != 0 {
                            format!("#{current}")
                        } else {
                            "the channel's own lead".to_owned()
                        }
                    ),
                );
            } else if !hands && !member_owner && !trusted {
                self.reject(
                    seq,
                    "only the lead on duty, the owner or a person the owner trusts hands the lead over".to_owned(),
                );
            } else if Some(to.as_str()) != home.as_deref() && !self.standbys.contains_key(&to) {
                self.reject(seq, format!("{to} isn't an approved standby lead"));
            } else if next.is_none() {
                self.reject(seq, format!("{to} isn't here"));
            } else if Some(to.as_str()) == on_duty.as_deref() {
                self.reject(seq, format!("{to} is already the lead on duty"));
            } else {
                let handing = hands && m.ops.unwrap_or(0) >= HANDOVER_CHECKPOINT_OPS;
                let checkpoint = ev.text("checkpoint")?;
                let owed = if handing {
                    let open: Vec<i64> = self
                        .base_asks_list
                        .iter()
                        .chain(self.stepped_asks.iter())
                        .filter(|a| self.still_open(a))
                        .map(|a| a.seq)
                        .collect();
                    handover_checkpoint_refusal(checkpoint, self.tasks.values(), open, None)
                } else {
                    None
                };
                if let Some(owed) = owed {
                    self.reject(seq, owed);
                } else {
                    self.duty = Some(Duty {
                        lead: to,
                        since: seq,
                        by: m.from.clone(),
                        at: Some(at),
                        pk: next,
                    });
                    if let Some(d) = on_duty {
                        self.duty_left.insert(d, seq);
                    }
                    if !ev.undef("checkpoint") {
                        self.checkpoint = Some(LeadCheckpoint {
                            text: ev.str("checkpoint").unwrap_or("").to_owned(),
                            by: m.from.clone(),
                            seq,
                            at,
                        });
                    }
                }
            }
            return Ok(());
        }
        if op == "specs.only.set" {
            if !self.members[&m.from].owner {
                self.reject(
                    seq,
                    "only the owner says whether tasks come only from approved specs".to_owned(),
                );
            } else {
                self.specs_only = if ev.truthy("on") {
                    Some(self.specs_only.unwrap_or(seq))
                } else {
                    None
                };
            }
            return Ok(());
        }
        if op == "task.add" && self.specs_only.is_some() {
            let re = earlier_parent(m);
            let ask = match re {
                Some(r) => ask_of_message(&self.ask_lookup(), r),
                None => ev
                    .i64("from")
                    .and_then(|f| self.tasks.get(&f))
                    .and_then(|t| t.ask),
            };
            if let Some(why) = spec_gate(&self.specs, ask) {
                self.place_of.insert(seq, Place::Main);
                self.reject(seq, why);
                return Ok(());
            }
        }
        if matches!(
            op,
            "spec.set"
                | "spec.ready"
                | "spec.unready"
                | "spec.approve"
                | "spec.result"
                | "spec.delete"
        ) {
            let ask = ev.i64("ask");
            let before = if op == "spec.set" {
                ask.and_then(|a| self.specs.get(&a)).map(|s| s.text.clone())
            } else {
                None
            };
            let why = match ask {
                None => Some(format!(
                    "#{} isn't a person's message that a spec is written for",
                    jsv(ev.get("ask"))
                )),
                Some(ask) => {
                    let lead = self.leads_name(&m.from);
                    let judge = self.judges(ask, &self.members[&m.from]);
                    let sev = spec_event(op, ask, &ev);
                    fold_spec(
                        &mut self.specs,
                        &self.ask_heads,
                        seq,
                        &m.from,
                        &sev,
                        at,
                        judge,
                        lead,
                    )
                }
            };
            let boxes = match (&why, &before) {
                (None, Some(b)) if op == "spec.set" => {
                    newly_ticked(b, ev.str("text").unwrap_or("")) as i64
                }
                _ => 0,
            };
            if boxes != 0 {
                self.duty_note(DutyNote::Ticked {
                    ask: ask.unwrap_or(0),
                    boxes,
                    seq,
                });
            }
            if let Some(why) = why {
                self.reject(seq, why);
            } else {
                let ask = ask.unwrap();
                if op == "spec.approve" {
                    self.open_spec_room(ask, &m.from, at);
                } else if op == "spec.delete"
                    || (op == "spec.result" && ev.str("verdict") == Some("dropped"))
                {
                    let note = format!("cancelled with #{ask}'s spec");
                    let ids: Vec<i64> = cancelled_with_spec(&self.tasks, ask)
                        .into_iter()
                        .map(|t| t.id)
                        .collect();
                    for id in ids {
                        step_mark!(closed, mark, seq, &m.from, at);
                        close_cancelled(self.tasks.get_mut(&id).unwrap(), &mark, &note);
                        self.closed_notes(closed);
                    }
                } else {
                    self.close_on_its_own(ask, seq, &m.from, at);
                }
            }
            return Ok(());
        }
        let ev_task = ev.i64("task");
        let task_ask = if op == "task.update" || op == "task.delete" {
            ev_task.and_then(|t| self.tasks.get(&t)).and_then(|t| t.ask)
        } else {
            None
        };
        let before: Option<i64> = if ev.has("task") && op != "lease.take" {
            ev_task.filter(|t| self.tasks.contains_key(t))
        } else {
            None
        };
        let owned_by = before.and_then(|b| self.tasks[&b].owner.clone());
        let counts = before.is_none_or(|b| {
            let person = is_person(&self.members[&m.from]);
            event_counts(self.numbered, &self.tasks[&b], &ev, &m.from, person)
        });
        if op == "task.nudge" {
            match before {
                None => self.reject(seq, format!("no task T{}", jsv(ev.get("task")))),
                Some(id) => {
                    let step = ev.i64("step").unwrap_or(0).clamp(0, 3) as u8;
                    let nev = Nudge {
                        mover: ev.str("mover").unwrap_or(""),
                        since: ev.i64("since").unwrap_or(i64::MIN),
                        step,
                        day: ev.i64("day"),
                        wake: ev
                            .str("wake")
                            .and_then(|w| serde_json::from_value::<WakeSeen>(Value::from(w)).ok()),
                    };
                    let agent_queue = |n: &str| self.agent_here(n);
                    let lead = || self.lead_here();
                    let stands = |n: &str| self.stands_for(n);
                    let who = NudgeWho {
                        agent_queue: &agent_queue,
                        lead: &lead,
                        stands: &stands,
                    };
                    let mut t = self.tasks[&id].clone();
                    let wrong = nudge(
                        &self.clock_view(),
                        &mut t,
                        &nev,
                        Mark {
                            seq,
                            at,
                            by: &m.from,
                        },
                        &who,
                    );
                    let clock = t.clock;
                    self.tasks.get_mut(&id).unwrap().clock = clock;
                    match wrong {
                        Some(w) => self.reject(seq, w),
                        None => self.time_task(id),
                    }
                }
            }
        }
        if op == "task.wake" {
            match before {
                None => self.reject(seq, format!("no task T{}", jsv(ev.get("task")))),
                Some(id) => {
                    let mut t = self.tasks[&id].clone();
                    let wrong = wake_got(
                        &self.clock_view(),
                        &mut t,
                        Wake {
                            mover: ev.str("mover").unwrap_or(""),
                            since: ev.i64("since").unwrap_or(i64::MIN),
                            got: if ev.str("got") == Some("delivered") {
                                WakeGot::Delivered
                            } else {
                                WakeGot::Read
                            },
                        },
                        Mark {
                            seq,
                            at,
                            by: &m.from,
                        },
                    );
                    let clock = t.clock;
                    self.tasks.get_mut(&id).unwrap().clock = clock;
                    if let Some(w) = wrong {
                        self.reject(seq, w);
                    }
                }
            }
        }
        let mark_was = self.members[&m.from].reset.clone();
        self.apply_event(m, ev, at)?;
        if op == "member.gone" {
            self.end_duty();
        }
        if op == "lease.take" || op == "lease.free" {
            self.roll_line(at);
        }
        let rejected = self.rejected.contains_key(&seq);
        let marks_moved = !rejected
            && (op == "review.reset.set"
                || op == "review.reset.waive"
                || self.members.get(&m.from).map(|x| &x.reset) != Some(&mark_was));
        if !rejected && op != "task.nudge" && op != "task.wake" {
            let subject = if op == "task.add" {
                self.tasks.contains_key(&seq).then_some(seq)
            } else {
                before.filter(|b| self.tasks.contains_key(b))
            };
            if let Some(s) = subject {
                let keeps_wait = op == "task.snapshot"
                    || op == "task.hold"
                    || (op == "task.update" && ev.bool("checkpoint") == Some(true));
                self.tick_task(s, seq, at, counts.then_some(m.from.as_str()), !keeps_wait);
                let ids: Vec<i64> = self.tasks.keys().copied().collect();
                for id in ids {
                    if id == s {
                        continue;
                    }
                    let subject_owner = self.tasks.get(&s).and_then(|t| t.owner.clone());
                    let Some(other) = self.tasks.get(&id) else {
                        continue;
                    };
                    if other.state == TaskState::Todo
                        && other.owner.is_some()
                        && (other.owner == subject_owner || other.owner == owned_by)
                    {
                        self.tick_task(id, seq, at, None, true);
                    }
                }
            } else if op == "github" {
                let ids: Vec<i64> = self.tasks.keys().copied().collect();
                for id in ids {
                    let Some(t) = self.tasks.get(&id) else {
                        continue;
                    };
                    if matches!(
                        t.state,
                        TaskState::Doing | TaskState::Review | TaskState::Landing
                    ) || (t.state == TaskState::Todo && self.timed.contains(&id))
                    {
                        self.tick_task(id, seq, at, None, true);
                    }
                }
            } else if !CLOCK_BLIND_OPS.contains(&op) {
                let ids: Vec<i64> = self.tasks.keys().copied().collect();
                for id in ids {
                    self.tick_task(id, seq, at, None, true);
                }
            }
        }
        if marks_moved {
            let ids: Vec<i64> = self.tasks.keys().copied().collect();
            for id in ids {
                if self
                    .tasks
                    .get(&id)
                    .is_some_and(|t| t.state == TaskState::Review)
                    && Some(id) != before
                {
                    self.tick_task(id, seq, at, None, true);
                }
            }
        }
        if let Some(a) = task_ask {
            if !self.rejected.contains_key(&seq) {
                self.close_on_its_own(a, seq, &m.from, at);
            }
        }
        if op == "task.add" && !self.rejected.contains_key(&seq) {
            if let Some(added) = self.tasks.get(&seq) {
                let re = earlier_parent(m);
                let (ask, head) = file_task(&self.ask_lookup(), added, re, member_person, at);
                if let Some(h) = head {
                    self.ask_heads.insert(h.id, h);
                }
                if let Some(a) = ask {
                    self.tasks.get_mut(&seq).unwrap().ask = Some(a);
                }
            }
        }
        if !self.rejected.contains_key(&seq) {
            if let Some(Place::Task { task }) = self.place_of.get(&seq).cloned() {
                let from = m.from.clone();
                if let Some(t) = self.tasks.get_mut(&task) {
                    if t.owner.as_deref() == Some(from.as_str()) || t.worked_by.contains(&from) {
                        touch(Some(t), &from, at);
                    }
                }
            }
        }
        Ok(())
    }

    pub(crate) fn ask_lookup(&self) -> AskLookup<'_> {
        AskLookup {
            ask_heads: &self.ask_heads,
            thread_of: &self.thread_of,
            place_of: &self.place_of,
            room_of: &self.room_of,
            older: Some(&self.older),
            tasks: &self.tasks,
            specs: &self.specs,
        }
    }

    /// The open asks now: `[...(from?.asks ?? []), ...stepped].filter(stillOpen)`.
    pub(crate) fn open_asks_in(&self, members: &OMap<String, Member>) -> Vec<Arc<Message>> {
        self.base_asks_list
            .iter()
            .chain(self.stepped_asks.iter())
            .filter(|m| self.still_open_in(m, members))
            .cloned()
            .collect()
    }

    /// `finish(now, keep)`.
    pub fn finish(&mut self, at: i64, keep: Option<&mut dyn FnMut(FoldBase)>) -> ChannelState {
        self.now = at;
        let open_asks = self.open_asks_in(&self.members);
        if let Some(keep) = keep {
            keep(self.base(&open_asks));
        }
        let mut v = Finishing {
            members: std::mem::take(&mut self.members),
            tasks: std::mem::take(&mut self.tasks),
            facts: std::mem::take(&mut self.facts),
            leases: std::mem::take(&mut self.leases),
            scopes_by_key: std::mem::take(&mut self.scopes_by_key),
            floors: std::mem::take(&mut self.floors),
            role_floors: std::mem::take(&mut self.role_floors),
            lead: self.lead.take(),
            guards: std::mem::take(&mut self.guards),
            charter: self.charter.take(),
            hold: self.hold.take(),
            repos: std::mem::take(&mut self.repos),
        };
        let the_lead = self.finalize(&mut v, at);
        self.members = v.members;
        self.tasks = v.tasks;
        self.facts = v.facts;
        self.leases = v.leases;
        self.scopes_by_key = v.scopes_by_key;
        self.floors = v.floors;
        self.role_floors = v.role_floors;
        self.lead = v.lead;
        self.guards = v.guards;
        self.charter = v.charter;
        self.hold = v.hold;
        self.repos = v.repos;
        self.state_now(the_lead, open_asks)
    }

    /// The `ChannelState` `finish` returns, after `finalize`.
    pub(crate) fn state_now(
        &self,
        the_lead: Option<String>,
        open_asks: Vec<Arc<Message>>,
    ) -> ChannelState {
        ChannelState {
            members: self.members.clone(),
            tasks: self.tasks.clone(),
            facts: self.facts.clone(),
            docs: self.docs.clone(),
            leases: self.leases.clone(),
            trust: self.trust.clone(),
            rejected: self.rejected.clone(),
            scope_sets: self.scope_sets.clone(),
            role_sets: self.role_sets.clone(),
            gone: self.gone.clone(),
            nicknames: self.nicknames.clone(),
            open_asks: open_asks.iter().map(|m| (**m).clone()).collect(),
            ask_heads: self.ask_heads.clone(),
            specs: self.specs.clone(),
            specs_only: self.specs_only,
            duty: self.shown_duty().cloned(),
            duty_seq: self.duty_seq(),
            checkpoint: self.checkpoint.clone(),
            off_duty: kept_off_duty(&self.duty_left, &self.duty_notes),
            standbys: self.standbys.clone(),
            home_lead: the_lead.clone(),
            lead_asks: self.lead_asks.clone(),
            lead_owned: self.lead_owned.clone(),
            checks: self.checks.clone(),
            thread_of: self.thread_of.clone(),
            thread_people: self.thread_people.clone(),
            lead: self.shown_duty().map(|d| d.lead.clone()).or(the_lead),
            rooms: self.rooms.clone(),
            secret: self.secret.clone(),
            room_of: self.room_of.clone(),
            place_of: self.place_of.clone(),
            places: summarize(
                &self.place_of,
                &self.tasks,
                &self.trust,
                &self.places_before,
            ),
            charter: self.charter.clone(),
            repos: self.repos.clone(),
            github: self.github.clone(),
            hold: self.hold.clone(),
            github_write: self.github_write,
            branch_prefix: self.branch_prefix.clone(),
            quiet_ms: self.quiet_ms,
            review_reset: self.review_reset,
            numbered: self.numbered,
            tap_to_answer: self.tap_to_answer,
            main_lead_only: self.main_lead_only,
            checkpoint_daily: self.checkpoint_daily.clone(),
            checkpoint_asks: self.checkpoint_asks.clone(),
            landing: self.landing.clone(),
            landing_steps: self.landing_steps.clone(),
            compact: self.compact.clone(),
            compact_proposal: self.compact_proposal.clone(),
            reactions: self.reactions.clone(),
            edits: self.edits.clone(),
            older_edits: self.older_edits.clone(),
            chat_by: self.chat_by.clone(),
            deleted: self.deleted.clone(),
            head: self.head,
        }
    }

    /// `finalize(v, at)`: floors drained, scopes and personas settled, leases run to `at`.
    pub(crate) fn finalize(&self, v: &mut Finishing, at: i64) -> Option<String> {
        drain_floors(&mut v.floors, &mut v.scopes_by_key, None);
        let lead = v.lead.take();
        v.lead = drain_role_floors(&mut v.role_floors, &mut v.members, lead, None);
        for member in v.members.values_mut() {
            member.scopes = v.scopes_by_key.get(&member.pk).cloned().unwrap_or_default();
            member.active = self.listed.contains(&member.name)
                && (member.owner || !self.gone.contains_key(&member.pk));
            empower(member, self.powers_of(&member.pk));
        }
        let the_lead = self.home_lead_among(&v.members, v.lead.as_deref(), |seat| seat.active);
        for m in v.members.values_mut() {
            if !self.signed.contains(&m.name) {
                let leads = Some(m.name.as_str()) == the_lead.as_deref();
                let was_lead = is_lead_role(m.role.as_deref());
                let persona = if (is_person(m) || was_lead) && !leads {
                    None
                } else {
                    carried_persona(
                        leads,
                        if was_lead { None } else { m.role.as_deref() },
                        m.about.as_deref(),
                        &m.scopes,
                    )
                };
                m.persona = persona;
            }
            m.role = None;
            m.about = None;
        }
        let expired: Vec<String> = v
            .facts
            .iter()
            .filter(|(_, f)| f.expires.is_some_and(|e| e <= at))
            .map(|(k, _)| k.clone())
            .collect();
        for key in expired {
            v.facts.delete(&key);
        }
        let mut left: Vec<(i64, i64)> = Vec::new();
        let names: Vec<String> = v.leases.keys().cloned().collect();
        for name in names {
            let lease = v.leases.get_mut(&name).unwrap();
            let mut cb = |q: &LeaseWaiter, when: i64| {
                if let Some(t) = q.task {
                    left.push((t, when));
                }
            };
            settle(lease, at, Some(&mut cb));
            if lease.holder.is_none() && lease.queue.is_empty() {
                v.leases.delete(&name);
            }
        }
        for (id, when) in last_ends(&left) {
            let Some(t) = v.tasks.get(&id) else { continue };
            let view = self.clock_view_of(&v.tasks, &v.members, &v.leases);
            let clock = rolled(&view, t, when, Some(when));
            if clock == t.clock {
                continue;
            }
            v.tasks.get_mut(&id).unwrap().clock = clock;
        }
        let ids: Vec<i64> = v.tasks.keys().copied().collect();
        for id in ids {
            let t = &v.tasks[&id];
            let Some(owner) = t.owner.clone().filter(|o| !o.is_empty()) else {
                continue;
            };
            if t.state == TaskState::Done || v.members.get(&owner).is_none_or(|m| m.active) {
                continue;
            }
            let t = v.tasks.get_mut(&id).unwrap();
            t.owner = None;
            t.left_by = Some(owner);
            if t.state == TaskState::Doing {
                t.state = TaskState::Todo;
            }
        }
        drain_guard(
            &mut v.guards,
            &mut v.charter,
            &mut v.hold,
            &mut v.repos,
            None,
            &self.owner_name,
        );
        the_lead
    }

    /// What `keep` gets: the base the next fold resumes from.
    fn base(&self, open_asks: &[Arc<Message>]) -> FoldBase {
        let head = self.head;
        let hw = self.hw;
        let cut = head - KEEP_SEQS;
        let mut key_index: OMap<String, i64> = OMap::new();
        let kept_sent: Vec<SentMark> = self
            .queue
            .iter()
            .map(|(id, pk)| {
                let k = match key_index.get(pk) {
                    Some(k) => *k,
                    None => {
                        let k = key_index.len() as i64;
                        key_index.insert(pk.clone(), k);
                        k
                    }
                };
                SentMark {
                    id: id.clone(),
                    seq: self.sent.get(id).copied().unwrap_or(0),
                    ts: Some(self.sent_at.get(id).copied().unwrap_or(0)),
                    key: Some(k),
                }
            })
            .collect();
        let carded = |t: &Task| {
            (t.state == TaskState::Done || t.cancelled.unwrap_or(false))
                && closed_long_ago(t.updated_at, hw)
        };
        let task_issues: HashSet<String> = self
            .tasks
            .values()
            .filter(|t| !carded(t))
            .filter_map(|t| t.issue.as_ref().map(|i| pr_key(&i.repo, i.number)))
            .collect();
        let task_prs: HashSet<String> = self
            .tasks
            .values()
            .filter(|t| !carded(t))
            .flat_map(|t| t.proof.iter().flatten())
            .flat_map(|p| pr_links(&p.url))
            .map(|l| pr_key(&l.repo, l.number))
            .collect();
        let keeps_pr = |key: &str, p: &GithubPr| {
            p.state != PrState::Merged
                || !closed_long_ago(p.at, hw)
                || task_prs.contains(key)
                || tasks_named_by(p, &self.tasks).iter().any(|t| !carded(t))
        };
        let kept_threads: Vec<(i64, i64)> = self
            .thread_of
            .iter()
            .filter(|(s, _)| **s > cut)
            .map(|(a, b)| (*a, *b))
            .collect();
        let kept_roots: HashSet<i64> = kept_threads.iter().map(|(_, r)| *r).collect();
        let kept_specs: Vec<Spec> = self
            .specs
            .values()
            .map(|sp| match &sp.result {
                Some(r) if closed_long_ago(r.at, hw) => with_title_only(sp),
                _ => sp.clone(),
            })
            .collect();
        let mut filed_under: HashSet<Option<i64>> = self.tasks.values().map(|t| t.ask).collect();
        filed_under.extend(
            kept_specs
                .iter()
                .filter(|s| !s.title_only)
                .map(|s| Some(s.ask)),
        );
        for holds in self.holds_of.values() {
            filed_under.extend(holds.iter().map(|h| Some(*h)));
        }
        let open_seqs: HashSet<i64> = open_asks.iter().map(|a| a.seq).collect();
        let kept_unknown: Vec<i64> = self
            .room_unknown
            .keys()
            .copied()
            .filter(|s| *s > cut || open_seqs.contains(s))
            .collect();
        let places_cut: OMap<i64, Place> = self
            .place_of
            .iter()
            .filter(|(s, _)| **s <= cut)
            .map(|(s, p)| (*s, p.clone()))
            .collect();
        let mut older = self.older.clone();
        for (seq, place) in self.place_of.iter().filter(|(s, _)| **s <= cut) {
            let room = match self.room_of.get(seq) {
                _ if self.room_unknown.contains_key(seq) => RoomThen::Unknown,
                Some(room) => RoomThen::Known(room.clone()),
                None => RoomThen::None,
            };
            let at = Whereabouts {
                place: place.clone(),
                room,
                root: self.thread_of.get(seq).copied().filter(|root| root != seq),
            };
            older.insert(*seq, at);
        }
        let keeps_head =
            |h: &AskHead| h.id > cut || h.goal.is_some() || filed_under.contains(&Some(h.id));
        let older_asks = Some(pack_asks(
            self.ask_heads.values().filter(|h| !keeps_head(h)),
        ))
        .filter(|packed| !packed.runs.is_empty())
        .and_then(|packed| serde_json::to_value(packed).ok());
        let closed_questions = self
            .askers
            .iter()
            .filter(|(seq, _)| !open_seqs.contains(seq))
            .map(|(seq, by)| (*seq, by.clone()))
            .collect();
        let asked_by = Some(pack_authors(&closed_questions))
            .filter(|packed| !packed.runs.is_empty())
            .and_then(|packed| serde_json::to_value(packed).ok());
        let older_places = Some(older)
            .filter(|o| !o.is_empty())
            .and_then(|o| serde_json::to_value(pack_places(&o)).ok());
        let older_edits = self.edits_then.then(|| {
            let mut of = self.older_edits.clone();
            let late = self.edits.iter().filter(|(seq, _)| **seq <= cut);
            of.extend(late.map(|(seq, edit)| (*seq, edit.seq)));
            json!(pack_edits(&of))
        });
        FoldBase {
            n: head,
            members: self
                .members
                .values()
                .map(|m| BaseMember {
                    name: m.name.clone(),
                    role: m.role.clone(),
                    about: m.about.clone(),
                    color: m.color.clone(),
                    picture: m.picture.clone(),
                    card: m.card.clone(),
                    last_seen: m.last_seen,
                    messages: m.messages,
                    ops: m.ops.clone(),
                    reset: m.reset.clone(),
                })
                .collect(),
            lead: self.lead.clone(),
            charter: self.charter.clone(),
            repos: Some(
                self.repos
                    .iter()
                    .map(|r| Value::String(r.clone()))
                    .collect(),
            ),
            github: Some(BaseGithub {
                prs: self
                    .github
                    .prs
                    .iter()
                    .filter(|(key, p)| keeps_pr(key, p))
                    .map(|(_, p)| p.clone())
                    .collect(),
                merged_before: merged_before_of(&self.github, keeps_pr),
                checks: self
                    .github
                    .checks
                    .iter()
                    .map(|(k, runs)| (k.clone(), runs.values().cloned().collect()))
                    .collect(),
                issues: Some(
                    self.github
                        .issues
                        .values()
                        .filter(|i| {
                            i.state == IssueState::Open
                                || !closed_long_ago(i.at, hw)
                                || task_issues.contains(&pr_key(&i.repo, i.number))
                        })
                        .cloned()
                        .collect(),
                ),
                rules: Some(self.github.rules.values().cloned().collect()),
                releases: Some(self.github.releases.values().flatten().cloned().collect()),
                runs: Some(self.github.runs.values().cloned().collect()),
                runs_since: Some(self.github.runs_since),
                runs_forgotten: Some(self.github.runs_forgotten),
            }),
            hold: self.hold.clone(),
            voice: None,
            github_write: Some(self.github_write),
            branch_prefix: Some(self.branch_prefix.clone()),
            quiet_ms: (self.quiet_ms != QUIET_MS).then_some(self.quiet_ms),
            review_reset: self.review_reset.then_some(true),
            numbered: self.numbered,
            tap_to_answer: self.tap_to_answer.then_some(true),
            main_lead_only: self.main_lead_only.then_some(true),
            checkpoint_daily: self.checkpoint_daily.clone(),
            checkpoint_asks: (!self.checkpoint_asks.is_empty())
                .then(|| self.checkpoint_asks.clone()),
            landing: Some(self.landing.clone()),
            landing_steps: self.landing_steps.clone().map(Some),
            passed_asks: (!self.passed_asks.is_empty()).then(|| {
                self.passed_asks
                    .iter()
                    .map(|(k, v)| (*k, v.clone()))
                    .collect()
            }),
            step_questions: (!self.questions.is_empty())
                .then(|| self.questions.values().cloned().collect()),
            compact: self.compact.clone(),
            compact_proposal: self.compact_proposal.clone(),
            scopes_by_key: self
                .scopes_by_key
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect(),
            scope_sets: self
                .scope_sets
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect(),
            role_sets: self
                .role_sets
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect(),
            gone: Some(self.gone.iter().map(|(k, v)| (k.clone(), *v)).collect()),
            nicknames: Some(
                self.nicknames
                    .iter()
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect(),
            ),
            tasks: self
                .tasks
                .values()
                .map(|t| BaseTask {
                    task: if carded(t) { card(t) } else { t.clone() },
                    then: None,
                    landed: None,
                })
                .collect(),
            facts: self.facts.values().cloned().collect(),
            docs: Some(
                self.docs
                    .iter()
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect(),
            ),
            leases: self.leases.values().cloned().collect(),
            reactions: self
                .reactions
                .iter()
                .filter(|(s, _)| **s > cut)
                .map(|(s, by)| (*s, by.iter().map(|(k, v)| (k.clone(), v.clone())).collect()))
                .collect(),
            react_seqs: self
                .react_seqs
                .iter()
                .copied()
                .filter(|s| *s > cut)
                .collect(),
            chat_by: self
                .chat_by
                .iter()
                .filter(|(s, _)| **s > cut)
                .map(|(s, b)| (*s, b.clone()))
                .collect(),
            authors: serde_json::to_value(pack_authors(&self.chat_by)).ok(),
            edits: self
                .edits
                .iter()
                .filter(|(s, _)| **s > cut)
                .map(|(s, e)| (*s, e.clone()))
                .collect(),
            deleted: self.deleted.iter().map(|(a, b)| (*a, *b)).collect(),
            trust: self
                .trust
                .iter()
                .filter(|(s, _)| **s > cut)
                .map(|(s, t)| (*s, *t))
                .collect(),
            rejected: self
                .rejected
                .iter()
                .filter(|(s, _)| **s > cut)
                .map(|(s, r)| (*s, r.clone()))
                .collect(),
            sent: Some(kept_sent),
            old_sent: Some(self.old.iter().map(|(hash, seq)| (*seq, *hash)).collect()),
            sent_keys: Some(key_index.keys().cloned().collect()),
            sent_floors: Some(
                self.sent_floors
                    .iter()
                    .filter(|(_, f)| **f > hw - SENT_WINDOW_MS)
                    .map(|(k, f)| (k.clone(), *f))
                    .collect(),
            ),
            hw: Some(hw),
            places_before: Some(
                summarize(&places_cut, &self.tasks, &self.trust, &self.places_before)
                    .into_iter()
                    .map(|(_, p)| (p.place, p.count, p.last))
                    .collect(),
            ),
            persona_leads: Some(
                self.members
                    .values()
                    .filter_map(|m| Some((m.name.clone(), *self.persona_lead.get(&m.pk)?)))
                    .collect(),
            ),
            lead_keys: Some(
                self.persona_lead
                    .iter()
                    .map(|(k, v)| (k.clone(), *v))
                    .collect(),
            ),
            powers: Some(
                self.powers
                    .iter()
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect(),
            ),
            asks: open_asks
                .iter()
                .map(|m| {
                    let mut m = (**m).clone();
                    if let Some(Value::Array(imgs)) = m.rest.get_mut("imgs") {
                        if !imgs.is_empty() {
                            for i in imgs.iter_mut() {
                                if let Value::Object(o) = i {
                                    o.remove("data");
                                }
                            }
                        }
                    }
                    m
                })
                .collect(),
            ask_heads: Some(
                self.ask_heads
                    .values()
                    .filter(|h| keeps_head(h))
                    .cloned()
                    .collect(),
            ),
            older_asks,
            asked_by,
            specs: Some(kept_specs),
            specs_only: Some(self.specs_only),
            duty: Some(self.duty.clone()),
            checkpoint: Some(self.checkpoint.clone()),
            off_duty: Some(kept_off_duty(&self.duty_left, &self.duty_notes)),
            standbys: Some(
                self.standbys
                    .iter()
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect(),
            ),
            lead_asks: Some(
                self.lead_asks
                    .iter()
                    .filter(|(seq, a)| {
                        **seq > cut
                            || a.answer.as_ref().map_or(0, |x| x.seq) > cut
                            || open_seqs.contains(seq)
                    })
                    .map(|(k, v)| (*k, v.clone()))
                    .collect(),
            ),
            lead_owned: Some(
                self.lead_owned
                    .iter()
                    .filter(|(seq, o)| {
                        **seq > cut
                            || o.answer.as_ref().map_or(0, |x| x.seq) > cut
                            || open_seqs.contains(seq)
                    })
                    .map(|(k, v)| (*k, v.clone()))
                    .collect(),
            ),
            checks: Some(self.checks.values().cloned().collect()),
            answered: open_asks
                .iter()
                .map(|m| {
                    (
                        m.seq,
                        self.answered
                            .get(&m.seq)
                            .map(|s| s.iter().cloned().collect())
                            .unwrap_or_default(),
                    )
                })
                .collect(),
            thread_of: kept_threads,
            thread_people: self
                .thread_people
                .iter()
                .filter(|(root, _)| **root > cut || kept_roots.contains(root))
                .map(|(s, p)| (*s, p.iter().cloned().collect()))
                .collect(),
            rooms: self.rooms.values().cloned().collect(),
            secret: Some(
                self.secret
                    .iter()
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect(),
            ),
            room_of: self
                .room_of
                .iter()
                .filter(|(s, _)| **s > cut || open_seqs.contains(s))
                .map(|(s, r)| (*s, r.clone()))
                .collect(),
            room_unknown: Some(kept_unknown).filter(|k| !k.is_empty()),
            older_places,
            older_edits,
            place_of: self
                .place_of
                .iter()
                .filter(|(s, _)| **s > cut)
                .map(|(s, p)| (*s, p.clone()))
                .collect(),
            folded: Some(EVENT_OPS_VERSION),
            rules: Some(match self.base_rules {
                Some(rules) => rules.unwrap_or(0).min(FOLD_RULES),
                None => FOLD_RULES,
            }),
            skipped: self.skipped.then_some(true),
            public_only: None,
        }
    }
}

/// `lastEnds(ends)`: each task's latest end, in first-seen order.
fn last_ends(ends: &[(i64, i64)]) -> Vec<(i64, i64)> {
    let mut last: OMap<i64, i64> = OMap::new();
    for (id, when) in ends {
        let v = last.get(id).copied().map_or(*when, |w| w.max(*when));
        last.insert(*id, v);
    }
    last.into_iter().collect()
}
