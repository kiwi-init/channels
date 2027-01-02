//! Port of packages/core/src/state/places.ts.

use indexmap::{IndexMap, IndexSet};
use serde_json::Value;

use crate::changes::mentions_of;
use crate::js;
use crate::js::digits_number as js_number;
use crate::room_rules::root_of;
use crate::serde_util::OMap;
use crate::state::asks::AskLookup;
use crate::state::authors::{Authors, pack_authors, unpack_authors};
use crate::state::specs::talk_of;
use crate::state::tasks::task_id;
use crate::state::types::{
    ChannelState, Member, MemberKind, Place, PlaceSummary, Room, Spec, Task,
};
use crate::wire::{GENERAL_ROOM, Message, TaskState, Trust, ignored};

pub const MAIN: Place = Place::Main;

pub fn place_key(p: &Place) -> String {
    match p {
        Place::Main => "main".to_owned(),
        Place::Task { task } => format!("task:{task}"),
        Place::Dm { with } => format!("dm:{}~{}", with[0], with[1]),
    }
}

pub fn place_from_key(key: &str) -> Option<Place> {
    if key == "main" {
        return Some(MAIN);
    }
    if let Some(n) = key.strip_prefix("task:") {
        if !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()) {
            return Some(Place::Task { task: js_number(n) });
        }
    }
    let d = key.strip_prefix("dm:")?;
    let (a, b) = d.split_once('~')?;
    (!a.is_empty() && !b.is_empty() && !b.contains('~')).then(|| Place::Dm {
        with: [a.to_owned(), b.to_owned()],
    })
}

pub fn dm_place(a: &str, b: &str) -> Place {
    // JS compares strings by UTF-16 code units.
    let with = if a.encode_utf16().lt(b.encode_utf16()) {
        [a, b]
    } else {
        [b, a]
    };
    Place::Dm {
        with: with.map(str::to_owned),
    }
}

const TASK_THREAD_OPS: [&str; 6] = [
    "task.update",
    "task.claim",
    "task.first",
    "task.landed",
    "task.nudge",
    "task.wake",
];

pub(crate) fn event_number(m: &Message, key: &str) -> Option<i64> {
    let v = m.ev.as_ref()?.get(key)?;
    v.as_i64().or_else(|| {
        v.as_f64()
            .filter(|f| f.fract() == 0.0 && f.abs() < 9.0e15)
            .map(|f| f as i64)
    })
}

pub fn place_parent(m: &Message) -> Option<i64> {
    let parent = if m.kind != "event" {
        *m.re.as_ref()?.first()?
    } else if m.op() == Some("ask.close") {
        event_number(m, "ask")?
    } else {
        return None;
    };
    (parent < m.seq).then_some(parent)
}

pub fn own_place(tasks: &OMap<i64, Task>, members: &OMap<String, Member>, m: &Message) -> Place {
    if m.kind == "event" {
        let op = m.op().unwrap_or_default();
        if op == "task.add" {
            return Place::Task { task: m.seq };
        }
        return event_number(m, "task")
            .filter(|t| TASK_THREAD_OPS.contains(&op) && tasks.contains_key(t))
            .map_or(MAIN, |task| Place::Task { task });
    }
    if let Some(task) = m.task.filter(|t| tasks.contains_key(t)) {
        return Place::Task { task };
    }
    match m.to.as_deref() {
        Some([to]) if m.dm == Some(true) && !to.is_empty() && members.contains_key(to) => {
            let (a, b) = (root_of(&m.from, members), root_of(to, members));
            if a == b { MAIN } else { dm_place(&a, &b) }
        }
        _ => MAIN,
    }
}

pub fn spec_room_of(
    place_at: impl Fn(i64) -> Option<Place>,
    tasks: &OMap<i64, Task>,
    specs: &OMap<i64, Spec>,
    parent: Option<i64>,
    named: Option<i64>,
) -> Option<String> {
    let ask = match (parent, parent.and_then(place_at)) {
        (_, Some(Place::Task { task })) => tasks.get(&task)?.ask?,
        (None, _) => tasks.get(&named?)?.ask?,
        (Some(p), Some(Place::Main)) => talk_of(specs, p)?,
        _ => return None,
    };
    specs.get(&ask)?.room.clone()
}

pub struct NewRoom {
    pub said: String,
    pub room: String,
}

pub fn room_of_new(
    place_at: impl Fn(i64) -> Option<Place>,
    room_at: impl Fn(i64) -> Option<String>,
    rooms: &OMap<String, Room>,
    tasks: &OMap<i64, Task>,
    specs: &OMap<i64, Spec>,
    m: &Message,
) -> NewRoom {
    let parent = place_parent(m);
    let inherited = parent.and_then(room_at);
    if let Some(room) = &inherited
        && rooms.get(room).is_some_and(|r| r.spec.is_some())
    {
        return NewRoom {
            said: GENERAL_ROOM.to_owned(),
            room: room.clone(),
        };
    }
    let said = inherited
        .or_else(|| m.room.clone())
        .unwrap_or_else(|| GENERAL_ROOM.to_owned());
    let of_spec = (said == GENERAL_ROOM)
        .then(|| spec_room_of(place_at, tasks, specs, parent, m.task))
        .flatten();
    NewRoom {
        room: of_spec.unwrap_or_else(|| said.clone()),
        said,
    }
}

pub fn place_of_message(
    place_at: impl Fn(i64) -> Option<Place>,
    tasks: &OMap<i64, Task>,
    members: &OMap<String, Member>,
    m: &Message,
) -> Place {
    place_parent(m)
        .and_then(place_at)
        .unwrap_or_else(|| own_place(tasks, members, m))
}

pub fn surely_in(state: &ChannelState, look: &AskLookup, m: &Message) -> Option<String> {
    let said = look.room_at(m.seq).cloned().or_else(|| m.room.clone());
    if let Some(room) = said.filter(|room| room != GENERAL_ROOM) {
        return Some(room);
    }
    if look.is_lost(m.seq) {
        return None;
    }
    let general = || Some(GENERAL_ROOM.to_owned());
    let parent = match place_parent(m) {
        Some(parent) if !state.tasks.contains_key(&parent) => parent,
        _ => return general(),
    };
    let top = look.top_of(m.seq);
    if top == m.seq || look.is_lost(parent) {
        return None;
    }
    if state.tasks.contains_key(&top) {
        return general();
    }
    (look.holds(top) && !look.is_lost(top))
        .then(|| look.room_at(top).cloned().or_else(general))
        .flatten()
}

const UNKNOWN_ROOM: &str = "?";

#[derive(Clone, Debug, PartialEq)]
pub enum RoomThen {
    None,
    Unknown,
    Known(String),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Whereabouts {
    pub place: Place,
    pub room: RoomThen,
    pub root: Option<i64>,
}

impl Whereabouts {
    pub fn known_room(&self) -> Option<&String> {
        match &self.room {
            RoomThen::Known(room) => Some(room),
            RoomThen::None | RoomThen::Unknown => None,
        }
    }

    fn key(&self) -> String {
        let room = match &self.room {
            RoomThen::None => "",
            RoomThen::Unknown => UNKNOWN_ROOM,
            RoomThen::Known(room) => room,
        };
        let root = self.root.map(|r| r.to_string()).unwrap_or_default();
        format!("{room} {root} {}", place_key(&self.place))
    }

    fn from_key(key: &str) -> Option<Self> {
        let mut parts = key.splitn(3, ' ');
        let (room, root, place) = (parts.next()?, parts.next()?, parts.next()?);
        if !root.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        Some(Whereabouts {
            place: place_from_key(place)?,
            room: match room {
                "" => RoomThen::None,
                UNKNOWN_ROOM => RoomThen::Unknown,
                room => RoomThen::Known(room.to_owned()),
            },
            root: Some(root).filter(|r| !r.is_empty()).map(js_number),
        })
    }
}

pub fn pack_places(at: &OMap<i64, Whereabouts>) -> Authors {
    pack_authors(&at.iter().map(|(seq, w)| (*seq, w.key())).collect())
}

pub fn unpack_places(packed: &Value) -> OMap<i64, Whereabouts> {
    let keyed = unpack_authors(packed).unwrap_or_default().into_iter();
    keyed
        .filter_map(|(seq, key)| Some((seq, Whereabouts::from_key(&key)?)))
        .collect()
}

/// `threadMembers`: reads the state's members, tasks and lead.
pub fn thread_members(state: &ChannelState, place: &Place) -> Vec<String> {
    let active = |n: &str| !n.is_empty() && state.members.get(n).is_some_and(|m| m.active);
    match place {
        Place::Main => state
            .members
            .values()
            .filter(|m| m.active)
            .map(|m| m.name.clone())
            .collect(),
        Place::Dm { with } => with.iter().filter(|n| active(n)).cloned().collect(),
        Place::Task { task } => {
            let Some(t) = state.tasks.get(task) else {
                return vec![];
            };
            let named = t
                .owner
                .iter()
                .chain(&t.worked_by)
                .chain(t.review.iter().filter(|r| r.as_str() != "*"))
                .chain(state.lead.iter())
                .chain(t.posters.iter().flatten());
            let set: IndexSet<&String> = named.filter(|n| active(n)).collect();
            set.into_iter().cloned().collect()
        }
    }
}

#[derive(Hash, PartialEq, Eq)]
enum FoundKey {
    Task(i64),
    Key(String),
}

pub fn summarize(
    place_of: &OMap<i64, Place>,
    tasks: &OMap<i64, Task>,
    trust: &OMap<i64, Trust>,
    before: &[(Place, i64, i64)],
) -> OMap<String, PlaceSummary> {
    let mut found: IndexMap<FoundKey, PlaceSummary> = IndexMap::new();
    let mut add = |place: &Place, count: i64, last: i64| {
        let real = match place {
            Place::Task { task } if !tasks.contains_key(task) => MAIN,
            p => p.clone(),
        };
        let key = match &real {
            Place::Task { task } => FoundKey::Task(*task),
            p => FoundKey::Key(place_key(p)),
        };
        if let Some(s) = found.get_mut(&key) {
            s.count += count;
            s.last = s.last.max(last);
        } else {
            let done = match &real {
                Place::Task { task } => tasks.get(task).is_some_and(|t| t.state == TaskState::Done),
                _ => false,
            };
            found.insert(
                key,
                PlaceSummary {
                    place: real,
                    last,
                    count,
                    done: done.then_some(true),
                },
            );
        }
    };
    for (place, count, last) in before {
        add(place, *count, *last);
    }
    for (seq, place) in place_of {
        if !ignored(trust.get(seq).copied()) {
            add(place, 1, *seq);
        }
    }
    let mut out = OMap::new();
    for s in found.into_values() {
        out.insert(place_key(&s.place), s);
    }
    out
}

/// Where a member asked to send.
#[derive(Clone, Debug, Default)]
pub struct ThreadAsk<'a> {
    pub task: Option<i64>,
    pub main: bool,
    pub room: Option<&'a str>,
    pub dm: Option<&'a str>,
    pub direct: bool,
    pub reply: bool,
    pub body: Option<&'a str>,
}

/// Where a message goes.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ThreadChoice {
    pub task: Option<i64>,
    pub room: Option<String>,
    pub dm: bool,
    pub to: Option<Vec<String>>,
    pub doing: Option<i64>,
    pub several: Option<Vec<i64>>,
    pub briefs: Option<i64>,
    pub undm: bool,
    pub about: Option<i64>,
}

fn work_of(state: &ChannelState, me: &str, to: &str, body: &str) -> Option<i64> {
    let kind = |name: &str| -> Option<MemberKind> {
        let lower = js::lower(name);
        state
            .members
            .iter()
            .find(|(n, _)| js::lower(n) == lower)
            .and_then(|(_, m)| m.kind)
    };
    if kind(me) == Some(MemberKind::Human) || matches!(kind(to), None | Some(MemberKind::Human)) {
        return None;
    }
    if state.lead.as_deref() == Some(me) {
        return leads_task_of(state, &format!("@{to} {body}"));
    }
    let doing: Vec<&Task> = state
        .tasks
        .values()
        .filter(|t| t.owner.as_deref() == Some(me) && t.state == TaskState::Doing)
        .collect();
    if doing.len() != 1 {
        return None;
    }
    other_task_named(state, body, doing[0].id).or(Some(doing[0].id))
}

fn word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// `TASK_NAMED`: `(?<![\w#])T(\d+)\b`, every match in order.
fn tasks_named(body: &str) -> Vec<i64> {
    let cs: Vec<char> = body.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < cs.len() {
        if cs[i] == 'T' && (i == 0 || !(word(cs[i - 1]) || cs[i - 1] == '#')) {
            let mut e = i + 1;
            while e < cs.len() && cs[e].is_ascii_digit() {
                e += 1;
            }
            if e > i + 1 && (e == cs.len() || !word(cs[e])) {
                let digits: String = cs[i + 1..e].iter().collect();
                out.push(js_number(&digits));
                i = e;
                continue;
            }
        }
        i += 1;
    }
    out
}

fn open_tasks_named(state: &ChannelState, body: &str) -> Vec<i64> {
    let mut named = tasks_named(body);
    named.retain(|id| {
        state
            .tasks
            .get(id)
            .is_some_and(|t| t.state != TaskState::Done)
    });
    named
}

fn other_task_named(state: &ChannelState, body: &str, doing: i64) -> Option<i64> {
    let named = open_tasks_named(state, body);
    if named.contains(&doing) {
        return None;
    }
    named.first().copied()
}

pub fn leads_task_of(state: &ChannelState, body: &str) -> Option<i64> {
    let to = mentions_of(body);
    let kinds: Vec<Option<MemberKind>> = state
        .members
        .iter()
        .filter(|(name, _)| to.contains(&js::lower(name)))
        .map(|(_, m)| m.kind)
        .collect();
    if kinds.is_empty() || kinds.contains(&Some(MemberKind::Human)) {
        return None;
    }
    if let Some(named) = open_tasks_named(state, body).first() {
        return Some(*named);
    }
    if to.len() != 1 {
        return None;
    }
    let who = to.first()?;
    let theirs: Vec<&Task> = state
        .tasks
        .values()
        .filter(|t| {
            t.state != TaskState::Done && t.owner.as_deref().map(js::lower).as_ref() == Some(who)
        })
        .collect();
    let doing: Vec<&&Task> = theirs
        .iter()
        .filter(|t| t.state == TaskState::Doing)
        .collect();
    if doing.len() == 1 {
        Some(doing[0].id)
    } else if theirs.len() == 1 {
        Some(theirs[0].id)
    } else {
        None
    }
}

/// `chooseThread`: `Err` is the refusal.
pub fn choose_thread(
    state: &ChannelState,
    me: &str,
    a: &ThreadAsk,
) -> Result<ThreadChoice, String> {
    let room = a.room.filter(|r| !r.is_empty());
    let dm = a.dm.filter(|d| !d.is_empty());
    let places = [a.task.is_some(), a.main, room.is_some(), dm.is_some()];
    if places.iter().filter(|p| **p).count() > 1 {
        return Err("say one place: a task (--to T7), #general (--to '#general') or a direct thread (--to @name)".to_owned());
    }
    if let Some(dm) = dm {
        if a.reply {
            return Ok(ThreadChoice {
                to: Some(vec![dm.to_owned()]),
                dm: a.direct,
                ..Default::default()
            });
        }
        let work = work_of(state, me, dm, a.body.unwrap_or(""));
        return Ok(match work {
            Some(work) if !a.direct => ThreadChoice {
                task: Some(work),
                to: Some(vec![dm.to_owned()]),
                undm: true,
                ..Default::default()
            },
            about => ThreadChoice {
                to: Some(vec![dm.to_owned()]),
                dm: true,
                about,
                ..Default::default()
            },
        });
    }
    if let Some(task) = a.task {
        return Ok(ThreadChoice {
            task: Some(task),
            ..Default::default()
        });
    }
    if let Some(room) = room {
        return Ok(ThreadChoice {
            room: Some(room.to_owned()),
            ..Default::default()
        });
    }
    if a.main || a.reply {
        return Ok(ThreadChoice::default());
    }
    if state.lead.as_deref() == Some(me) {
        let briefs = a
            .body
            .filter(|b| !b.is_empty())
            .and_then(|b| leads_task_of(state, b));
        return Ok(match briefs {
            None => ThreadChoice::default(),
            Some(b) => ThreadChoice {
                task: Some(b),
                briefs: Some(b),
                ..Default::default()
            },
        });
    }
    let doing: Vec<i64> = state
        .tasks
        .values()
        .filter(|t| t.owner.as_deref() == Some(me) && t.state == TaskState::Doing)
        .map(|t| t.id)
        .collect();
    if doing.len() == 1 {
        if let Some(other) = other_task_named(state, a.body.unwrap_or(""), doing[0]) {
            return Ok(ThreadChoice {
                task: Some(other),
                briefs: Some(other),
                ..Default::default()
            });
        }
        return Ok(ThreadChoice {
            task: Some(doing[0]),
            doing: Some(doing[0]),
            ..Default::default()
        });
    }
    Ok(if doing.len() > 1 {
        ThreadChoice {
            several: Some(doing),
            ..Default::default()
        }
    } else {
        ThreadChoice::default()
    })
}

pub fn went_to(c: &ThreadChoice) -> String {
    if let (true, Some(to)) = (c.dm, &c.to) {
        let about = c.about.map_or(String::new(), |id| {
            let t = task_id(id);
            format!("; to say it in {t}'s thread: --to {t}")
        });
        return format!(
            " to {} (direct{about})",
            to.first().map_or("undefined", String::as_str)
        );
    }
    if let Some(task) = c.task {
        let t = task_id(task);
        if c.undm {
            let who =
                c.to.as_ref()
                    .and_then(|t| t.first())
                    .map_or("them", String::as_str);
            return format!(
                " in {t}'s thread, for {who} (agents talk about the work in its task's thread, not by DM; --dm stays direct)"
            );
        }
        if c.briefs.is_some() {
            return format!(
                " in {t}'s thread (it's about {t}; --to '#general' for the main conversation)"
            );
        }
        let doing = if c.doing.is_some() {
            " (the task you're doing; --to '#general' for the main conversation)"
        } else {
            ""
        };
        return format!(" in {t}'s thread{doing}");
    }
    if let Some(room) = c.room.as_deref().filter(|r| !r.is_empty()) {
        return format!(" in #{room}");
    }
    if let Some(several) = &c.several {
        let ids: Vec<String> = several.iter().map(|id| task_id(*id)).collect();
        return format!(
            " in the main conversation: you're doing {}, so say which with --to T7",
            ids.join(" and ")
        );
    }
    String::new()
}

fn place_name(state: &ChannelState, look: &AskLookup, me: &str, seq: i64) -> Option<String> {
    Some(match look.place_at(seq)? {
        Place::Task { task } => format!("in {}'s thread", task_id(*task)),
        Place::Main => match look.room_at(seq).filter(|r| *r != GENERAL_ROOM) {
            None => "in the main conversation".to_owned(),
            Some(room) => format!(
                "in #{}",
                state
                    .rooms
                    .get(room)
                    .map_or(room.as_str(), |r| r.name.as_str())
            ),
        },
        Place::Dm { with: [a, b] } => {
            let mine = root_of(me, &state.members);
            if *a != mine && *b != mine {
                format!("in the direct thread of {a} and {b}")
            } else {
                format!(
                    "in your direct thread with {}",
                    if *a == mine { b } else { a }
                )
            }
        }
    })
}

pub fn replied_at(state: &ChannelState, look: &AskLookup, me: &str, seq: i64) -> String {
    match place_name(state, look, me, seq) {
        Some(place) => format!(" {place}"),
        None => format!(" under #{seq}"),
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Outgoing<'a> {
    pub to: Option<&'a [String]>,
    pub re: &'a [i64],
    pub room: Option<&'a str>,
    pub task: Option<i64>,
    pub dm: bool,
}

pub fn not_direct(
    state: &ChannelState,
    look: &AskLookup,
    me: &str,
    name: &str,
    m: &Outgoing,
) -> Option<String> {
    if name == me || !state.members.get(name).is_some_and(|x| x.active) {
        return Some("a direct message goes to exactly one other member: --to @name".to_owned());
    }
    let mine = root_of(me, &state.members);
    let theirs = root_of(name, &state.members);
    if mine == theirs {
        return Some(format!(
            "you and {name} are the same person here, so there is no direct thread between you: nothing was sent"
        ));
    }
    let for_them = matches!(m.to, Some([one]) if one == name);
    let thread = dm_place(&mine, &theirs);
    let elsewhere =
        m.re.iter()
            .find(|seq| !for_them || look.place_at(**seq) != Some(&thread));
    if let Some(re) = elsewhere {
        let at = place_name(state, look, me, *re)
            .unwrap_or_else(|| "a message whose place isn't known here".to_owned());
        return Some(format!(
            "#{re} is {at}, and an answer goes where its message is, not to your direct thread with {name}: leave out --dm to answer there, or leave out --re to write to {name} directly; nothing was sent"
        ));
    }
    if !m.re.is_empty() {
        return None;
    }
    if for_them && m.dm && m.task.is_none() && m.room.unwrap_or(GENERAL_ROOM) == GENERAL_ROOM {
        return None;
    }
    Some(format!(
        "this wouldn't go to your direct thread with {name}, and you asked for that: nothing was sent"
    ))
}

const GENERAL_LINES: usize = 6;
const GENERAL_CHARS: usize = 600;

pub fn in_general(state: &ChannelState, seq: i64) -> bool {
    place_key(state.place_of.get(&seq).unwrap_or(&MAIN)) == place_key(&MAIN)
        && state.room_of.get(&seq).map_or(GENERAL_ROOM, String::as_str) == GENERAL_ROOM
}

#[derive(Clone, Copy, Debug)]
pub struct Answered<'a> {
    pub place: &'a Place,
    pub room: Option<&'a str>,
    pub re: &'a [i64],
}

pub const EVERYONE_READS: &str = "Everyone in the channel can read this.";

pub fn open_direct(
    state: &ChannelState,
    look: &AskLookup,
    me: &str,
    parent: Option<Answered>,
    to: Option<&str>,
) -> Option<&'static str> {
    let mine = root_of(me, &state.members);
    let place = match parent {
        Some(at) => {
            let elsewhere = match at.room {
                Some(room) => room != GENERAL_ROOM,
                None => at.re.iter().any(|re| look.is_lost(*re)),
            };
            (!elsewhere).then(|| at.place.clone())?
        }
        None => dm_place(&mine, &root_of(to?, &state.members)),
    };
    let Place::Dm { with } = place else {
        return None;
    };
    with.iter()
        .filter(|name| **name != mine)
        .filter_map(|name| state.members.get(name))
        .any(super::people::is_person)
        .then_some(EVERYONE_READS)
}

pub fn long_for_general(state: &ChannelState, me: &str, body: &str) -> Option<String> {
    if state
        .members
        .get(me)
        .is_some_and(|m| m.kind == Some(MemberKind::Human))
    {
        return None;
    }
    let said = js::trim(body);
    if said.split('\n').count() <= GENERAL_LINES && js::len(said) <= GENERAL_CHARS {
        return None;
    }
    let doing: Vec<&Task> = state
        .tasks
        .values()
        .filter(|t| t.owner.as_deref() == Some(me) && t.state == TaskState::Doing)
        .collect();
    let thread = if doing.len() == 1 {
        task_id(doing[0].id)
    } else {
        "T7".to_owned()
    };
    Some(format!(
        "That ran long for #general: people read it like a group chat and see {GENERAL_LINES} lines before Show more. Next time, a line or two there and the detail in the task's thread (kiwi send --to {thread} \"…\")."
    ))
}

pub fn tasks_awaiting_people(state: &ChannelState) -> IndexSet<i64> {
    let mut out = IndexSet::new();
    for m in state.open_asks.iter().filter(|m| m.is_esc()) {
        if let Some(Place::Task { task }) = state.place_of.get(&m.seq) {
            out.insert(*task);
        }
        for id in m.holds.iter().flatten() {
            if state.tasks.contains_key(id) {
                out.insert(*id);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_tasks_like_the_regex() {
        assert_eq!(tasks_named("T1 xT2 #T3 T4a T5. (T6)"), [1, 5, 6]);
    }

    #[test]
    fn place_keys_round_trip() {
        for p in [MAIN, Place::Task { task: 7 }, dm_place("b", "a")] {
            assert_eq!(place_from_key(&place_key(&p)), Some(p));
        }
        assert_eq!(place_from_key("dm:a~b~c"), None);
        assert_eq!(place_from_key("task:"), None);
    }

    // places.test.ts: "keys round-trip, and the wire fields are checked" (the key half)
    #[test]
    fn keys_round_trip() {
        for k in ["main", "task:12", "dm:alice~bob"] {
            assert_eq!(place_key(&place_from_key(k).unwrap()), k);
        }
        assert_eq!(place_from_key("room:x"), None);
    }

    // lead-threads.test.ts
    use crate::state::test_util::{member, task};

    fn board(tasks: &[(i64, &str, &str)]) -> ChannelState {
        let mut s = ChannelState {
            lead: Some("coordinator".into()),
            ..Default::default()
        };
        for (name, kind) in [
            ("jow", "human"),
            ("coordinator", "agent"),
            ("coder", "agent"),
            ("coder-2", "agent"),
        ] {
            s.members.insert(name.into(), member(name, kind));
        }
        for (id, owner, state) in tasks {
            s.tasks.insert(*id, task(*id, owner, state));
        }
        s
    }

    fn b() -> ChannelState {
        board(&[
            (37, "coder", "doing"),
            (62, "coder-2", "doing"),
            (96, "coder-2", "todo"),
            (42, "coder", "done"),
        ])
    }

    fn ask(body: &str) -> ThreadAsk<'_> {
        ThreadAsk {
            body: Some(body),
            ..Default::default()
        }
    }

    fn choice(f: impl FnOnce(&mut ThreadChoice)) -> Result<ThreadChoice, String> {
        let mut c = ThreadChoice::default();
        f(&mut c);
        Ok(c)
    }

    #[test]
    fn a_brief_that_names_the_agents_task_goes_to_that_task() {
        let b = b();
        assert_eq!(
            leads_task_of(
                &b,
                "@coder Slices follow the tasks: you keep T37 (#2473–#2520)."
            ),
            Some(37)
        );
        assert_eq!(
            leads_task_of(&b, "@coder-2 Your queue: T62 → T96 → T98."),
            Some(62)
        );
    }

    #[test]
    fn a_done_task_named_first_gives_way_to_the_next_open_one() {
        assert_eq!(
            leads_task_of(&b(), "@coder Thanks for T42, close it. Next: T37."),
            Some(37)
        );
    }

    #[test]
    fn a_brief_naming_no_task_goes_to_the_one_the_agent_is_doing() {
        assert_eq!(
            leads_task_of(
                &b(),
                "@coder-2 Read every PR merged since Monday and DM me the list."
            ),
            Some(62)
        );
    }

    #[test]
    fn words_to_a_person_several_agents_or_nobody_stay_in_the_main_conversation() {
        let b = b();
        assert_eq!(
            leads_task_of(&b, "@jow T37 is done, the list is in #2625."),
            None
        );
        assert_eq!(
            leads_task_of(&b, "@coder @coder-2 stop and wait for me."),
            None
        );
        assert_eq!(leads_task_of(&b, "T37 landed."), None);
        assert_eq!(leads_task_of(&b, "@coder see PR #37"), Some(37));
    }

    #[test]
    fn only_the_leads_messages_move_this_way() {
        let b = b();
        let body = "@coder keep T37";
        assert_eq!(
            choose_thread(&b, "coordinator", &ask(body)),
            choice(|c| {
                c.task = Some(37);
                c.briefs = Some(37);
            })
        );
        let main = ThreadAsk {
            main: true,
            ..ask(body)
        };
        assert_eq!(choose_thread(&b, "coordinator", &main), choice(|_| {}));
        let reply = ThreadAsk {
            reply: true,
            ..ask(body)
        };
        assert_eq!(choose_thread(&b, "coordinator", &reply), choice(|_| {}));
        let named = ThreadAsk {
            task: Some(62),
            ..ask(body)
        };
        assert_eq!(
            choose_thread(&b, "coordinator", &named),
            choice(|c| c.task = Some(62))
        );
        assert_eq!(
            choose_thread(&b, "coder-2", &ask("@coder look at this")),
            choice(|c| {
                c.task = Some(62);
                c.doing = Some(62);
            })
        );
        let briefs = ThreadChoice {
            task: Some(37),
            briefs: Some(37),
            ..Default::default()
        };
        assert_eq!(
            went_to(&briefs),
            " in T37's thread (it's about T37; --to '#general' for the main conversation)"
        );
    }

    #[test]
    fn an_agents_dm_to_the_lead_goes_to_the_task_its_doing() {
        let a = ThreadAsk {
            dm: Some("coordinator"),
            ..ask("done with the slice")
        };
        let c = choose_thread(&b(), "coder", &a);
        assert_eq!(
            c,
            choice(|c| {
                c.task = Some(37);
                c.to = Some(vec!["coordinator".into()]);
                c.undm = true;
            })
        );
        assert!(went_to(&c.unwrap()).contains("in its task's thread"));
    }

    #[test]
    fn a_message_naming_another_open_task_stays_out_of_the_one_its_sender_is_doing() {
        let b = b();
        let other = choice(|c| {
            c.task = Some(37);
            c.briefs = Some(37);
        });
        let own = choice(|c| {
            c.task = Some(62);
            c.doing = Some(62);
        });
        let send = |body: &'static str| choose_thread(&b, "coder-2", &ask(body));
        assert_eq!(send("@coder look at T37"), other);
        assert_eq!(send("T62 waits for T37"), own);
        assert_eq!(send("like in T42"), own);
        assert_eq!(send("see #37 and XT37"), own);
        let to = |body: &'static str| ThreadAsk {
            dm: Some("coordinator"),
            ..ask(body)
        };
        let thread = |id: i64| {
            choice(|c| {
                c.task = Some(id);
                c.to = Some(vec!["coordinator".into()]);
                c.undm = true;
            })
        };
        assert_eq!(
            choose_thread(&b, "coder-2", &to("T37 looks stuck")),
            thread(37)
        );
        assert_eq!(
            choose_thread(&b, "coder-2", &to("T62 waits for T37")),
            thread(62)
        );
    }

    #[test]
    fn an_explicit_direct_message_stays_direct_and_names_the_thread() {
        let b = b();
        let direct = |me: &str, to: &'static str, body: &'static str| {
            let a = ThreadAsk {
                dm: Some(to),
                direct: true,
                ..ask(body)
            };
            choose_thread(&b, me, &a)
        };
        let stays = |to: &str, about: Option<i64>| {
            choice(|c| {
                c.to = Some(vec![to.into()]);
                c.dm = true;
                c.about = about;
            })
        };
        let c = direct("coder", "coordinator", "done with the slice");
        assert_eq!(c, stays("coordinator", Some(37)));
        assert_eq!(
            went_to(&c.unwrap()),
            " to coordinator (direct; to say it in T37's thread: --to T37)"
        );
        assert_eq!(
            direct("coordinator", "coder-2", "rebase first"),
            stays("coder-2", Some(62))
        );
        let c = direct("coder", "jow", "a question");
        assert_eq!(c, stays("jow", None));
        assert_eq!(went_to(&c.unwrap()), " to jow (direct)");
    }

    #[test]
    fn the_leads_dm_to_an_agent_goes_to_that_agents_task() {
        let a = ThreadAsk {
            dm: Some("coder-2"),
            ..ask("rebase first")
        };
        assert_eq!(
            choose_thread(&b(), "coordinator", &a),
            choice(|c| {
                c.task = Some(62);
                c.to = Some(vec!["coder-2".into()]);
                c.undm = true;
            })
        );
    }

    #[test]
    fn a_dm_with_a_person_or_with_no_task_to_hold_it_stays_direct() {
        let direct = |to: &str| {
            choice(|c| {
                c.to = Some(vec![to.into()]);
                c.dm = true;
            })
        };
        let dm = |to: &'static str, body: &'static str| ThreadAsk {
            dm: Some(to),
            ..ask(body)
        };
        assert_eq!(
            choose_thread(&b(), "coder", &dm("jow", "a question")),
            direct("jow")
        );
        assert_eq!(
            choose_thread(&b(), "jow", &dm("coder", "hi")),
            direct("coder")
        );
        assert_eq!(
            choose_thread(&board(&[]), "coder", &dm("coder-2", "hi")),
            direct("coder-2")
        );
    }
}
