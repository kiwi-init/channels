//! TEMPORARY: faithful ports of the functions the fold calls from modules other
//! agents are porting in parallel. Each item is marked with the TS module it
//! comes from; the lead deletes these when the real modules land.

#![allow(dead_code, clippy::too_many_arguments)]

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::js;
use crate::serde_util::OMap;
use crate::state::types::*;
use crate::wire_tmp::{
    GithubEvent, GithubNote, MAX_REPOS, MAX_ROOM_NAME, Message, RoomMember, RoomMeta, TaskState,
    Trust, is_review_check, repo_re, session_print, truthy,
};

// ======================================================================
// SHIM: from membership.ts
// ======================================================================

fn inline_unsafe(c: char) -> bool {
    let n = c as u32;
    n <= 0x1f
        || (0x7f..=0x9f).contains(&n)
        || (0x200b..=0x200f).contains(&n)
        || (0x2028..=0x202e).contains(&n)
        || (0x2060..=0x2069).contains(&n)
        || n == 0xfeff
}

/// SHIM: from membership.ts. `inlineText(s, max)`: one line, bounded length (non-text is "").
pub fn inline_text(s: Option<&str>, max: usize) -> String {
    let Some(s) = s else {
        return String::new();
    };
    let replaced: String = s
        .chars()
        .map(|c| if inline_unsafe(c) { ' ' } else { c })
        .collect();
    let mut flat = String::with_capacity(replaced.len());
    let mut space = false;
    for c in replaced.chars() {
        if js::is_space(c) {
            space = true;
        } else {
            if space {
                flat.push(' ');
                space = false;
            }
            flat.push(c);
        }
    }
    if space {
        flat.push(' ');
    }
    let flat = js::trim(&flat);
    if js::len(flat) > max {
        format!("{}…", js::slice_to(flat, max.saturating_sub(1)))
    } else {
        flat.to_owned()
    }
}

// ======================================================================
// SHIM: from scopes.ts
// ======================================================================

/// SHIM: from scopes.ts. `readScopes(x)`.
pub fn read_scopes(x: &Value) -> Option<Vec<Scope>> {
    let a = x.as_array()?;
    if a.len() > 32
        || !a
            .iter()
            .all(|s| s.as_str().is_some_and(|s| js::len(s) <= 32))
    {
        return None;
    }
    Some(
        SCOPES
            .iter()
            .copied()
            .filter(|s| a.iter().any(|x| x.as_str() == Some(scope_name(*s))))
            .collect(),
    )
}

pub fn scope_name(s: Scope) -> &'static str {
    match s {
        Scope::Post => "post",
        Scope::Ask => "ask",
        Scope::Tasks => "tasks",
        Scope::Facts => "facts",
    }
}

/// SHIM: from scopes.ts. `scopesOf(m)`.
pub fn scopes_of(owner: bool, scopes: Option<&[Scope]>) -> Vec<Scope> {
    match scopes {
        Some(s) if !owner => SCOPES.iter().copied().filter(|x| s.contains(x)).collect(),
        _ => SCOPES.to_vec(),
    }
}

/// SHIM: from scopes.ts. `canPost(scopes)`.
pub fn can_post(scopes: &[Scope]) -> bool {
    !scopes.is_empty()
}

enum Need {
    Scope(Scope),
    Any,
    Nothing,
}

fn scope_for(m: &Message) -> Need {
    if m.kind == "ask" || m.kind == "blocking" {
        return Need::Scope(Scope::Ask);
    }
    if m.kind != "event" {
        return Need::Scope(Scope::Post);
    }
    match m.op() {
        Some("ask.close") => Need::Scope(Scope::Ask),
        Some(
            "task.add" | "task.claim" | "task.update" | "task.first" | "task.nudge" | "task.wake"
            | "task.snapshot" | "task.wait" | "task.wait.end" | "ask.name" | "spec.set"
            | "spec.ready" | "spec.unready" | "claim",
        ) => Need::Scope(Scope::Tasks),
        Some("release") => Need::Nothing,
        Some("fact.set" | "fact.del") => Need::Scope(Scope::Facts),
        _ => Need::Any,
    }
}

/// SHIM: from scopes.ts. `refusal(scopes, m)`.
pub fn refusal(scopes: &[Scope], m: &Message) -> Option<String> {
    match scope_for(m) {
        Need::Nothing => None,
        Need::Any => (!can_post(scopes)).then(|| "can only read".to_owned()),
        Need::Scope(s) => (!scopes.contains(&s)).then(|| {
            format!(
                "may not {}",
                match s {
                    Scope::Post => "write messages",
                    Scope::Ask => "ask questions and say they're blocked",
                    Scope::Tasks => "add, claim and update tasks",
                    Scope::Facts => "set and unset facts",
                }
            )
        }),
    }
}

// ======================================================================
// SHIM: from room-rules.ts
// ======================================================================

/// SHIM: from room-rules.ts. `isPerson(seat)` (same rule as state/people.ts).
pub fn seat_is_person(m: &Member) -> bool {
    m.owner || m.kind == Some(MemberKind::Human)
}

/// SHIM: from room-rules.ts. `personOf(s, seats)`.
pub fn person_of(s: &Member, seats: &[&Member]) -> String {
    if !seat_is_person(s) {
        return format!("seat:{}", s.pk);
    }
    if let Some(user) = s
        .sponsor
        .as_ref()
        .map(|x| &x.user)
        .filter(|u| !u.is_empty())
    {
        return format!("person:{user}");
    }
    let device = if s.owner {
        seats.iter().find(|x| {
            !x.owner
                && x.kind == Some(MemberKind::Human)
                && x.sponsor.as_ref().is_some_and(|sp| {
                    !sp.user.is_empty() && sp.handle.as_deref() == Some(s.name.as_str())
                })
        })
    } else {
        None
    };
    match device
        .and_then(|d| d.sponsor.as_ref())
        .map(|sp| &sp.user)
        .filter(|u| !u.is_empty())
    {
        Some(user) => format!("person:{user}"),
        None => format!("seat:{}", s.pk),
    }
}

fn root_name(s: &Member, seats: &[&Member]) -> String {
    let handle = if seat_is_person(s) {
        s.sponsor.as_ref().and_then(|sp| sp.handle.as_deref())
    } else {
        None
    };
    let Some(handle) = handle.filter(|h| !h.is_empty() && *h != s.name) else {
        return s.name.clone();
    };
    let base = seats.iter().find(|x| x.name == handle);
    let person = person_of(s, seats);
    match base {
        Some(b) if person.starts_with("person:") && person_of(b, seats) == person => {
            handle.to_owned()
        }
        _ => s.name.clone(),
    }
}

/// SHIM: from room-rules.ts. `rootOf(name, members)`.
pub fn root_of(name: &str, members: &OMap<String, Member>) -> String {
    match members.get(name) {
        Some(seat) => {
            let seats: Vec<&Member> = members.values().collect();
            root_name(seat, &seats)
        }
        None => name.to_owned(),
    }
}

/// SHIM: from room-rules.ts. `leaveSeal(known, opened, n, members)`.
pub fn leave_seal(
    known: Option<&SecretRoom>,
    opened: &RoomMeta,
    n: i64,
    members: &OMap<String, Member>,
) -> bool {
    let Some(known) = known else { return false };
    let Some(meta) = known.meta.as_ref() else {
        return false;
    };
    let leaving = known.leaving.as_deref().unwrap_or(&[]);
    if leaving.is_empty()
        || meta.dm.unwrap_or(false)
        || meta.self_.unwrap_or(false)
        || opened.dm.unwrap_or(false)
        || opened.self_.unwrap_or(false)
    {
        return false;
    }
    if n != known.n + 1 || opened.name != meta.name {
        return false;
    }
    let staying: Vec<&RoomMember> = meta
        .members
        .iter()
        .filter(|m| !leaving.contains(&root_of(&m.name, members)))
        .collect();
    if staying.len() == meta.members.len() || staying.len() != opened.members.len() {
        return false;
    }
    staying.iter().all(|m| {
        opened
            .members
            .iter()
            .any(|o| o.name == m.name && o.pk == m.pk)
    })
}

/// SHIM: from room-rules.ts. `dmPair(meta, sender, members)`.
pub fn dm_pair(meta_members: &[RoomMember], sender: &str, members: &OMap<String, Member>) -> bool {
    let seats: Vec<&Member> = members.values().collect();
    let mut people = HashSet::new();
    for m in meta_members {
        let Some(seat) = members.get(&m.name) else {
            return false;
        };
        if seat.pk != m.pk || !seat_is_person(seat) {
            return false;
        }
        people.insert(root_name(seat, &seats));
    }
    people.len() == 2 && people.contains(&root_of(sender, members))
}

/// SHIM: from room-rules.ts. `selfOnly(meta, sender, members)`.
pub fn self_only(
    meta_members: &[RoomMember],
    sender: &str,
    members: &OMap<String, Member>,
) -> bool {
    let seats: Vec<&Member> = members.values().collect();
    let mine = root_of(sender, members);
    !meta_members.is_empty()
        && meta_members.iter().all(|m| {
            members.get(&m.name).is_some_and(|seat| {
                seat.pk == m.pk && seat_is_person(seat) && root_name(seat, &seats) == mine
            })
        })
}

/// SHIM: from room-rules.ts. `sentTo(room, name, members)`.
pub fn sent_to(room: Option<&Room>, name: &str, members: &OMap<String, Member>) -> bool {
    match room {
        None => false,
        Some(r) => match &r.members {
            None => true,
            Some(list) => list
                .iter()
                .any(|m| m.name == name || root_of(&m.name, members) == root_of(name, members)),
        },
    }
}

/// SHIM: from room-rules.ts. `inRoom(meta, name, pk)`.
pub fn in_room(meta_members: &[RoomMember], name: &str, pk: Option<&str>) -> bool {
    match pk {
        Some(pk) if !pk.is_empty() => meta_members.iter().any(|m| m.name == name && m.pk == pk),
        _ => false,
    }
}

// ======================================================================
// SHIM: from state/people.ts
// ======================================================================

/// SHIM: from state/people.ts. `isPerson(m)`.
pub fn is_person(m: &Member) -> bool {
    m.kind == Some(MemberKind::Human) || m.owner
}

fn author_root(m: &Member) -> String {
    if is_person(m) {
        format!(
            "person:{}",
            m.sponsor
                .as_ref()
                .map_or(m.name.as_str(), |s| s.user.as_str())
        )
    } else {
        format!("seat:{}", m.name)
    }
}

/// SHIM: from state/people.ts. `sameAuthor(author, editor)`.
pub fn same_author(author: Option<&Member>, editor: Option<&Member>) -> bool {
    match (author, editor) {
        (Some(a), Some(e)) => author_root(a) == author_root(e),
        _ => false,
    }
}

/// SHIM: from state/people.ts. `humanOf(state, name)`.
pub fn human_of(members: &OMap<String, Member>, name: &str) -> Option<String> {
    let m = members.get(name)?;
    let sponsor = m.sponsor.as_ref()?;
    if is_person(m) {
        return None;
    }
    let seats: Vec<&Member> = members.values().collect();
    let want = format!("person:{}", sponsor.user);
    let theirs: Vec<&&Member> = seats
        .iter()
        .filter(|x| x.active && is_person(x) && person_of(x, &seats) == want)
        .collect();
    theirs
        .iter()
        .find(|x| root_of(&x.name, members) == x.name)
        .or_else(|| theirs.first())
        .map(|x| x.name.clone())
}

/// SHIM: from state/people.ts. `seatsOf(state, person)`.
pub fn seats_of(members: &OMap<String, Member>, person: &str) -> Vec<String> {
    members
        .values()
        .filter(|x| x.active && is_person(x) && root_of(&x.name, members) == person)
        .map(|x| x.name.clone())
        .collect()
}

/// SHIM: from state/people.ts. `escalationTargets(state, agent)`.
pub fn escalation_targets(members: &OMap<String, Member>, agent: &str) -> Vec<String> {
    let human = human_of(members, agent);
    let owner = owner_of(members);
    let rooted = |name: Option<String>| match name {
        Some(n) => seats_of(members, &root_of(&n, members)),
        None => Vec::new(),
    };
    let mut out: Vec<String> = Vec::new();
    for n in rooted(human).into_iter().chain(rooted(owner)) {
        if !out.contains(&n) {
            out.push(n);
        }
    }
    out
}

/// SHIM: from state/people.ts. `sponsorsAgent(members, by, agent)`.
pub fn sponsors_agent(members: &OMap<String, Member>, by: &str, agent: &str) -> bool {
    let (Some(seat), Some(target)) = (members.get(by), members.get(agent)) else {
        return false;
    };
    let Some(user) = target
        .sponsor
        .as_ref()
        .map(|s| &s.user)
        .filter(|u| !u.is_empty())
    else {
        return false;
    };
    if !is_person(seat) || is_person(target) {
        return false;
    }
    let seats: Vec<&Member> = members.values().collect();
    person_of(seat, &seats) == format!("person:{user}")
}

/// SHIM: from state/people.ts. `ownSeat(members, by, seat)`.
pub fn own_seat(members: &OMap<String, Member>, by: &str, seat: &str) -> bool {
    let (Some(signer), Some(target)) = (members.get(by), members.get(seat)) else {
        return false;
    };
    if by == seat || !is_person(signer) || !is_person(target) || target.owner {
        return false;
    }
    let seats: Vec<&Member> = members.values().collect();
    let mine = person_of(signer, &seats);
    mine.starts_with("person:") && person_of(target, &seats) == mine
}

/// SHIM: from state/people.ts. `answersDecisions(members, name)`.
pub fn answers_decisions(members: &OMap<String, Member>, name: &str) -> bool {
    members
        .get(name)
        .is_some_and(|m| m.active && m.answers_decisions.unwrap_or(false))
}

/// The shape of an ask that `answersAsk` reads.
pub struct AskShape<'a> {
    pub from: &'a str,
    pub to: &'a [String],
    pub esc: bool,
    pub plain: bool,
}

fn answers_shape(members: &OMap<String, Member>, ask: &AskShape, name: &str) -> bool {
    if ask.esc {
        ask.to.iter().any(|t| t == name) || (ask.plain && answers_decisions(members, name))
    } else {
        name != ask.from
    }
}

/// SHIM: from state/people.ts. `answersAsk(members, m, name)`; `plain` is `!m.handoff && !m.step`.
pub fn answers_ask(members: &OMap<String, Member>, m: &AskShape, name: &str) -> bool {
    answers_shape(members, m, name)
}

/// SHIM: from state/people.ts. `answersLeadAsk(members, ask, lead, name)`.
pub fn answers_lead_ask(
    members: &OMap<String, Member>,
    ask: &LeadAsk,
    lead: Option<&str>,
    name: &str,
) -> bool {
    Some(name) == lead
        || members.get(name).is_some_and(|m| m.owner && m.active)
        || (ask.plain && answers_decisions(members, name))
}

/// SHIM: from state/people.ts. `answersLeadOwned(members, ask, name)`.
pub fn answers_lead_owned(members: &OMap<String, Member>, ask: &LeadOwned, name: &str) -> bool {
    answers_shape(
        members,
        &AskShape {
            from: &ask.author,
            to: &ask.to,
            esc: ask.esc,
            plain: ask.plain,
        },
        name,
    )
}

/// SHIM: from state/people.ts. `ownerOf(state)`.
pub fn owner_of(members: &OMap<String, Member>) -> Option<String> {
    members
        .values()
        .find(|x| x.owner && x.active)
        .map(|x| x.name.clone())
}

/// SHIM: from state/people.ts.
pub const LEAD: &str = "lead";

/// SHIM: from state/people.ts. `isLeadRole(role)`.
pub fn is_lead_role(role: Option<&str>) -> bool {
    role.is_some_and(|r| {
        let r = js::lower(js::trim(r));
        r == LEAD || r == "coordinator"
    })
}

/// SHIM: from state/people.ts. `allowedOnHold(m, isPersonName)`.
pub fn allowed_on_hold(m: &Message, is_person_name: impl Fn(&str) -> bool) -> bool {
    if m.kind == "event" {
        return matches!(m.op(), Some("hello" | "release"));
    }
    match &m.to {
        Some(to) if !to.is_empty() => {
            !to.iter().any(|t| t == "*") && to.iter().all(|t| is_person_name(t))
        }
        _ => false,
    }
}

/// SHIM: from state/people.ts.
pub const ON_HOLD: &str =
    "the owner put the channel on hold: agents may only answer people until it's lifted";
/// SHIM: from state/people.ts.
pub const MAIN_LEAD_ONLY: &str =
    "only the coordinator and people post in the main chat: write in a thread, a DM or a room";

// ======================================================================
// SHIM: from personality.ts
// ======================================================================

const CAPABILITIES: [Capability; 8] = [
    Capability::Write,
    Capability::Tasks,
    Capability::Prs,
    Capability::Merge,
    Capability::Review,
    Capability::Release,
    Capability::Assign,
    Capability::Notes,
];

fn persona_text(x: Option<&Value>, max: usize) -> Option<&str> {
    let s = x?.as_str()?;
    (js::len(s) <= max
        && !s
            .chars()
            .any(|c| matches!(c as u32, 0..=8 | 0x0b..=0x1f | 0x7f)))
    .then_some(s)
}

/// SHIM: from personality.ts. `cleanPersona(x)`.
pub fn clean_persona(x: &Value) -> Option<Persona> {
    let p = x.as_object()?;
    let name = js::trim(persona_text(p.get("name"), 40)?);
    let instructions = persona_text(p.get("instructions"), 2000)?;
    if name.is_empty() {
        return None;
    }
    let role: Role = serde_json::from_value(p.get("role")?.clone()).ok()?;
    let caps = p.get("capabilities")?.as_array()?;
    let parsed: Vec<Option<Capability>> = caps
        .iter()
        .map(|c| serde_json::from_value(c.clone()).ok())
        .collect();
    if parsed.iter().any(Option::is_none) {
        return None;
    }
    let areas = p.get("areas")?.as_array()?;
    if areas.len() > 20
        || !areas
            .iter()
            .all(|a| persona_text(Some(a), 100).is_some_and(|t| !js::trim(t).is_empty()))
    {
        return None;
    }
    let ask_people = match p.get("askPeople") {
        None => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => return None,
    };
    let mut kept_areas: Vec<String> = Vec::new();
    for a in areas {
        let t = js::trim(a.as_str().unwrap_or("")).to_owned();
        if !kept_areas.contains(&t) {
            kept_areas.push(t);
        }
    }
    Some(Persona {
        name: name.to_owned(),
        role,
        capabilities: CAPABILITIES
            .iter()
            .copied()
            .filter(|c| parsed.contains(&Some(*c)))
            .collect(),
        ask_people,
        areas: kept_areas,
        instructions: instructions.to_owned(),
    })
}

/// SHIM: from personality.ts. `carriedPersona(lead, role, about, scopes)`.
pub fn carried_persona(
    lead: bool,
    role: Option<&str>,
    about: Option<&str>,
    scopes: &[Scope],
) -> Option<Persona> {
    let name = role.map(|r| {
        let flat: Vec<&str> = js::words(r).collect();
        let joined = flat.join(" ");
        // `replace(/\s+/g, " ").trim()` keeps no edge spaces, so joining the words is the same.
        js::slice_to(&joined, 40).to_owned()
    });
    let name = name.unwrap_or_default();
    if !lead && name.is_empty() && about.is_none_or(|a| js::trim(a).is_empty()) {
        return None;
    }
    let capabilities = CAPABILITIES
        .iter()
        .copied()
        .filter(|c| match c {
            Capability::Write => scopes.contains(&Scope::Post),
            Capability::Tasks => scopes.contains(&Scope::Tasks),
            Capability::Notes => scopes.contains(&Scope::Facts),
            Capability::Assign => lead,
            _ => false,
        })
        .collect();
    Some(Persona {
        name: if lead {
            "Lead".to_owned()
        } else if name.is_empty() {
            "Member".to_owned()
        } else {
            name
        },
        role: if lead { Role::Lead } else { Role::Builder },
        capabilities,
        ask_people: None,
        areas: Vec::new(),
        instructions: js::slice_to(about.unwrap_or(""), 2000).to_owned(),
    })
}

// ======================================================================
// SHIM: from checks.ts
// ======================================================================

/// SHIM: from checks.ts. What a check or a landing is proved by.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum CheckArtifact {
    Pr { repo: String, pr: i64, sha: String },
    Run { id: String },
    Npm { pkg: String, version: String },
}

/// SHIM: from checks.ts. A check a question asks for.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckAsk {
    pub phase: CheckPhase,
    pub decider: String,
    #[serde(default)]
    pub artifact: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaces: Option<i64>,
}

/// SHIM: from checks.ts. `runPin(id)`.
pub fn run_pin(id: &str) -> String {
    format!("run:{id}")
}

fn letter_of(choice: &str) -> Option<char> {
    let mut it = choice.chars();
    let c = it.next().filter(char::is_ascii_uppercase)?;
    let rest = it.as_str().trim_start_matches(js::is_space);
    rest.starts_with([':', '.', ')', '-']).then_some(c)
}

/// SHIM: from checks.ts. `choiceIn(body, choices)`.
pub fn choice_in(body: &str, choices: &[String]) -> Option<String> {
    let said = js::trim(body);
    if let Some(exact) = choices.iter().find(|c| js::trim(c) == said) {
        if !exact.is_empty() {
            return Some(exact.clone());
        }
    }
    let mut it = said.chars();
    let letter = it.next().filter(char::is_ascii_uppercase)?;
    let rest = it.as_str();
    let after = rest.trim_start_matches(js::is_space);
    if !(after.starts_with([':', '.', ')', '-']) || after.is_empty()) {
        return None;
    }
    choices
        .iter()
        .find(|c| letter_of(c) == Some(letter))
        .cloned()
}

// ======================================================================
// SHIM: from state/checks.ts
// ======================================================================

/// SHIM: from state/checks.ts. `checkFrom(c)`: a check without stray fields (a clone here).
pub fn check_from(c: &CheckState) -> CheckState {
    c.clone()
}

/// SHIM: from state/checks.ts. `replaceRefusal(checks, m)`.
pub fn replace_refusal(
    checks: &OMap<i64, CheckState>,
    seq: i64,
    from: &str,
    check: Option<&CheckAsk>,
) -> Option<String> {
    let id = check?.replaces?;
    let Some(was) = checks.get(&id).filter(|_| id < seq) else {
        return Some(format!("#{id} isn't a check to replace"));
    };
    if was.by != from {
        return Some("a check replaces only a check its own asker made".to_owned());
    }
    if was.closed.is_some() || was.superseded_by.is_some() {
        return Some(format!("#{id} is already closed or replaced"));
    }
    None
}

/// SHIM: from state/checks.ts. `openCheck(checks, m)`: the check it supersedes, if any.
pub fn open_check(
    checks: &mut OMap<i64, CheckState>,
    seq: i64,
    from: &str,
    choices: Option<&[String]>,
    holds: Option<&[i64]>,
    check: Option<&CheckAsk>,
) -> Option<i64> {
    let check = check?;
    let choices = choices.filter(|c| !c.is_empty())?;
    let replaces = check.replaces;
    let mut was_seq = None;
    if let Some(r) = replaces {
        if let Some(was) = checks.get_mut(&r) {
            was.superseded_by = Some(seq);
            was_seq = Some(was.seq);
        }
    }
    checks.insert(
        seq,
        CheckState {
            seq,
            by: from.to_owned(),
            phase: check.phase,
            decider: check.decider.clone(),
            choices: choices.to_vec(),
            holds: holds.map(<[i64]>::to_vec).unwrap_or_default(),
            replaces,
            answer: None,
            answers: None,
            closed: None,
            superseded_by: None,
        },
    );
    was_seq
}

/// SHIM: from state/checks.ts. `answerChecks(checks, m, owner)`.
pub fn answer_checks(
    checks: &mut OMap<i64, CheckState>,
    seq: i64,
    from: &str,
    body: &str,
    re: &[i64],
    owner: Option<&str>,
) {
    for id in re {
        let Some(c) = checks.get_mut(id) else {
            continue;
        };
        if c.closed.is_some() || c.superseded_by.is_some() {
            continue;
        }
        if from != c.decider && Some(from) != owner {
            continue;
        }
        let Some(choice) = choice_in(body, &c.choices) else {
            continue;
        };
        let answer = CheckAnswer {
            pass: Some(&choice) == c.choices.first(),
            choice,
            by: from.to_owned(),
            seq,
        };
        c.answers.get_or_insert_with(Vec::new).push(answer.clone());
        c.answer = Some(answer);
    }
}

/// SHIM: from state/checks.ts. `closeCheck(checks, ask, seq)`.
pub fn close_check(checks: &mut OMap<i64, CheckState>, ask: i64, seq: i64) {
    if let Some(c) = checks.get_mut(&ask) {
        if c.closed.is_none() {
            c.closed = Some(seq);
        }
    }
}

// ======================================================================
// SHIM: from steps.ts
// ======================================================================

/// SHIM: from steps.ts. A change to a task's steps.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum StepEdit {
    Add {
        step: StepSpec,
        #[serde(default)]
        before: Option<String>,
    },
    Remove {
        id: String,
    },
    Move {
        id: String,
        #[serde(default)]
        before: Option<String>,
    },
    By {
        id: String,
        by: Option<String>,
    },
    Skip {
        id: String,
        why: String,
    },
    Wait {
        id: String,
        reason: String,
        ms: i64,
    },
    Hold {
        id: String,
        reason: String,
    },
    Unhold {
        id: String,
    },
    Run {
        id: String,
        run: String,
        #[serde(default)]
        expected: Option<i64>,
    },
}

impl StepEdit {
    pub fn kind(&self) -> &'static str {
        match self {
            StepEdit::Add { .. } => "add",
            StepEdit::Remove { .. } => "remove",
            StepEdit::Move { .. } => "move",
            StepEdit::By { .. } => "by",
            StepEdit::Skip { .. } => "skip",
            StepEdit::Wait { .. } => "wait",
            StepEdit::Hold { .. } => "hold",
            StepEdit::Unhold { .. } => "unhold",
            StepEdit::Run { .. } => "run",
        }
    }

    pub fn id(&self) -> &str {
        match self {
            StepEdit::Add { .. } => "",
            StepEdit::Remove { id }
            | StepEdit::Move { id, .. }
            | StepEdit::By { id, .. }
            | StepEdit::Skip { id, .. }
            | StepEdit::Wait { id, .. }
            | StepEdit::Hold { id, .. }
            | StepEdit::Unhold { id }
            | StepEdit::Run { id, .. } => id,
        }
    }
}

/// SHIM: from steps.ts.
pub const STEPS_MAX: usize = 20;

/// SHIM: from steps.ts. `holdOf(step)`: (by, reason) of a hold.
pub fn hold_of(step: &LandingStep) -> Option<(&str, &str)> {
    match &step.wait {
        Some(StepWait::Hold { reason, by, .. }) => Some((by.as_str(), reason.as_str())),
        _ => None,
    }
}

/// SHIM: from steps.ts. `timedOf(step)`: the timed wait's `until`, when the wait is timed.
pub fn timed_of(step: &LandingStep) -> Option<Option<i64>> {
    match &step.wait {
        Some(StepWait::Timed { until, .. }) => Some(*until),
        _ => None,
    }
}

/// SHIM: from steps.ts. `waitFromOlder(wait)`.
pub fn wait_from_older(wait: &Value) -> Option<StepWait> {
    let w = wait.as_object()?;
    let reason = w.get("reason")?.as_str()?.to_owned();
    let timed = |w: &serde_json::Map<String, Value>, reason: String| -> Option<StepWait> {
        let ms = w.get("ms")?.as_f64()? as i64;
        Some(StepWait::Timed {
            reason,
            ms,
            until: w.get("until").and_then(Value::as_f64).map(|u| u as i64),
        })
    };
    if let Some(kind) = w.get("kind") {
        return match kind.as_str() {
            Some("hold") => {
                let by = w.get("by").and_then(Value::as_str);
                let seq = w.get("seq").and_then(Value::as_f64);
                match (by, seq) {
                    (Some(by), Some(seq)) => Some(StepWait::Hold {
                        reason,
                        by: by.to_owned(),
                        seq: seq as i64,
                    }),
                    _ => None,
                }
            }
            Some("timed") => timed(w, reason),
            _ => None,
        };
    }
    timed(w, reason)
}

fn merge_spec() -> StepSpec {
    StepSpec {
        words: "merge".to_owned(),
        by: None,
        detector: Some(StepDetector::PrMerged),
        wait: None,
        run: None,
    }
}

fn words_spec(words: String) -> StepSpec {
    StepSpec {
        words,
        by: None,
        detector: None,
        wait: None,
        run: None,
    }
}

/// SHIM: from steps.ts. `stepsOfThen(then)`.
pub fn steps_of_then(then: &str) -> Vec<StepSpec> {
    if then == "merge" {
        return vec![merge_spec()];
    }
    if then == "release:tag" {
        return vec![merge_spec(), words_spec("release".to_owned())];
    }
    if let Some(pkg) = then.strip_prefix("release:npm:") {
        return vec![merge_spec(), words_spec(format!("publish {pkg}"))];
    }
    if then == "run" {
        return vec![words_spec("run".to_owned())];
    }
    Vec::new()
}

/// SHIM: from steps.ts. `thenChanged(t, then)`.
pub fn then_changed(steps: Option<&[LandingStep]>, then: &str) -> bool {
    let have: Vec<&str> = steps
        .unwrap_or(&[])
        .iter()
        .filter(|s| s.from == Some(StepFrom::Then))
        .map(|s| s.words.as_str())
        .collect();
    let want: Vec<String> = steps_of_then(then).into_iter().map(|s| s.words).collect();
    have.len() != want.len() || have.iter().zip(&want).any(|(a, b)| a != b)
}

/// SHIM: from steps.ts. `currentStep(t)`: the index of the first open step.
pub fn current_step(steps: Option<&[LandingStep]>) -> Option<usize> {
    steps?
        .iter()
        .position(|s| matches!(s.progress, StepProgress::Open { .. }))
}

/// SHIM: from steps.ts. `stepById(t, id)`: its index.
pub fn step_by_id(steps: Option<&[LandingStep]>, id: &str) -> Option<usize> {
    steps?.iter().position(|s| s.id == id)
}

/// SHIM: from steps.ts. `mintSteps(t, specs)`.
pub fn mint_steps(step_count: &mut Option<i64>, specs: &[StepSpec]) -> Vec<LandingStep> {
    specs
        .iter()
        .map(|spec| {
            let n = step_count.unwrap_or(0) + 1;
            *step_count = Some(n);
            LandingStep {
                id: format!("s{n}"),
                words: spec.words.clone(),
                by: spec.by.clone(),
                detector: spec.detector.clone(),
                wait: spec.wait.as_ref().map(|w| StepWait::Timed {
                    reason: w.reason.clone(),
                    ms: w.ms,
                    until: w.until,
                }),
                run: spec.run.as_ref().map(|r| StepRun {
                    id: r.id.clone(),
                    expected: r.expected,
                    due: r.due,
                }),
                hold: None,
                from: None,
                progress: StepProgress::Open { seen: None },
            }
        })
        .collect()
}

/// SHIM: from steps.ts. `arm(step, at)`.
pub fn arm(step: &mut LandingStep, at: i64) {
    if let Some(StepWait::Timed { ms, until, .. }) = &mut step.wait {
        if until.is_none() {
            *until = Some(at + *ms);
        }
    }
    if let Some(run) = &mut step.run {
        if run.due.is_none() {
            run.due = Some(at + run.expected);
        }
    }
}

/// SHIM: from steps.ts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RunSight {
    Blind,
    Unseen,
    Running,
    Failed,
    Succeeded,
}

/// SHIM: from steps.ts.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StepMove {
    Member {
        name: String,
        why: Option<&'static str>,
    },
    Run {
        behind: String,
        due: i64,
    },
    Waiting {
        until: i64,
        reason: String,
    },
    Held {
        by: String,
        reason: String,
    },
    Nobody,
}

/// SHIM: from steps.ts. `stepMove(step, lander, now, run)`.
pub fn step_move(step: &LandingStep, lander: Option<&str>, now: i64, run: RunSight) -> StepMove {
    if let Some(StepWait::Hold { by, reason, .. }) = &step.wait {
        return StepMove::Held {
            by: by.clone(),
            reason: reason.clone(),
        };
    }
    if let Some(StepWait::Timed {
        until: Some(until),
        reason,
        ..
    }) = &step.wait
    {
        if now < *until {
            return StepMove::Waiting {
                until: *until,
                reason: reason.clone(),
            };
        }
    }
    if let (Some(r), Some(by)) = (&step.run, step.by.as_ref().filter(|b| !b.is_empty())) {
        if run == RunSight::Failed {
            return StepMove::Member {
                name: by.clone(),
                why: Some("run failed"),
            };
        }
        if run == RunSight::Blind || r.id.is_none() {
            return StepMove::Member {
                name: by.clone(),
                why: Some("run can't be seen"),
            };
        }
        if let Some(due) = r.due {
            if now >= due {
                return StepMove::Member {
                    name: by.clone(),
                    why: Some("run overran"),
                };
            }
            return StepMove::Run {
                behind: by.clone(),
                due,
            };
        }
    }
    match step.by.as_deref().or(lander).filter(|n| !n.is_empty()) {
        Some(name) => StepMove::Member {
            name: name.to_owned(),
            why: None,
        },
        None => StepMove::Nobody,
    }
}

/// SHIM: from steps.ts. `stepText(step)`.
pub fn step_text(step: &LandingStep) -> String {
    if step.words.is_empty() {
        step.id.clone()
    } else {
        format!("{} “{}”", step.id, step.words)
    }
}

/// SHIM: from steps.ts. `landedStepRefusal(t, id)`.
pub fn landed_step_refusal(
    task_id: i64,
    steps: Option<&[LandingStep]>,
    id: &str,
) -> Option<String> {
    let step = step_by_id(steps, id);
    let current = current_step(steps);
    let list = steps.unwrap_or(&[]);
    let now = match current {
        Some(c) => format!("its current step is {}", step_text(&list[c])),
        None => "it has no step left".to_owned(),
    };
    let Some(i) = step else {
        return Some(format!("T{task_id} has no step {id}: {now}"));
    };
    let s = &list[i];
    if matches!(s.progress, StepProgress::Ended { .. }) {
        return None;
    }
    if let Some((by, reason)) = hold_of(s) {
        return Some(format!(
            "step {} of T{task_id} is held by {by}: {reason}",
            step_text(s)
        ));
    }
    if Some(i) == current {
        return None;
    }
    Some(format!(
        "step {} of T{task_id} isn't the current one: {now}. A retry resends the step id it first carried; to end another step, name that one with --step",
        step_text(s)
    ))
}

// ======================================================================
// SHIM: from state/landing-steps.ts
// ======================================================================

/// SHIM: from state/landing-steps.ts. `StepMark`: who moved a step, when; `closed` collects the
/// tasks it closed (`mark.closed(task, seq)`), for the caller to note in order.
#[derive(Clone, Debug, Default)]
pub struct StepMark {
    pub seq: i64,
    pub by: String,
    pub at: i64,
    pub closed: Vec<(i64, String, i64)>,
}

impl StepMark {
    pub fn new(seq: i64, by: &str, at: i64) -> Self {
        StepMark {
            seq,
            by: by.to_owned(),
            at,
            closed: Vec::new(),
        }
    }
}

/// SHIM: from state/landing-steps.ts. `artifactWords(a)`.
pub fn artifact_words(a: &CheckArtifact) -> String {
    match a {
        CheckArtifact::Pr { repo, pr, sha } => format!("{repo}#{pr} at {}", js::slice_to(sha, 7)),
        CheckArtifact::Run { id } => format!("run {id}"),
        CheckArtifact::Npm { pkg, version } => format!("{pkg}@{version}"),
    }
}

/// SHIM: from state/landing-steps.ts. `seedSteps(task, specs, from)`.
pub fn seed_steps(task: &mut Task, specs: &[StepSpec], from: Option<StepFrom>) {
    let made: Vec<LandingStep> = mint_steps(&mut task.step_count, specs)
        .into_iter()
        .map(|mut s| {
            if from.is_some() {
                s.from = from;
            }
            s
        })
        .collect();
    if !made.is_empty() {
        task.steps.get_or_insert_with(Vec::new).extend(made);
    }
}

fn is_open(s: &LandingStep) -> bool {
    matches!(s.progress, StepProgress::Open { .. })
}

fn open_seen(s: &LandingStep) -> Option<&StepSeen> {
    match &s.progress {
        StepProgress::Open { seen } => seen.as_ref(),
        StepProgress::Ended { .. } => None,
    }
}

/// SHIM: from state/landing-steps.ts. `reseedThen(task, then)`.
pub fn reseed_then(task: &mut Task, then: Option<&str>) {
    let steps = task.steps.clone().unwrap_or_default();
    let kept_idx: Vec<usize> = (0..steps.len())
        .filter(|i| steps[*i].from != Some(StepFrom::Then) || !is_open(&steps[*i]))
        .collect();
    let at = steps
        .iter()
        .position(|s| s.from == Some(StepFrom::Then) && is_open(s));
    let before = match at {
        None => kept_idx.len(),
        Some(at) => kept_idx.iter().filter(|i| **i < at).count(),
    };
    let specs = then.map(steps_of_then).unwrap_or_default();
    let made: Vec<LandingStep> = mint_steps(&mut task.step_count, &specs)
        .into_iter()
        .map(|mut s| {
            s.from = Some(StepFrom::Then);
            s
        })
        .collect();
    let kept: Vec<LandingStep> = kept_idx.iter().map(|i| steps[*i].clone()).collect();
    let mut next: Vec<LandingStep> = kept[..before].to_vec();
    next.extend(made);
    next.extend_from_slice(&kept[before..]);
    task.steps = (!next.is_empty()).then_some(next);
}

/// SHIM: from state/landing-steps.ts. `hasOpenSteps(task)`.
pub fn has_open_steps(task: &Task) -> bool {
    current_step(task.steps.as_deref()).is_some()
}

fn before_approval(task: &Task) -> bool {
    task.state != TaskState::Landing
        && task.state != TaskState::Done
        && !task.archived.unwrap_or(false)
}

/// SHIM: from state/landing-steps.ts. `heldStep(task)`: its index.
pub fn held_step(task: &Task) -> Option<usize> {
    let i = if before_approval(task) {
        current_step(task.steps.as_deref())
    } else {
        None
    }?;
    task.steps.as_ref()?[i].hold.as_ref().map(|_| i)
}

/// SHIM: from state/landing-steps.ts. `pausingStep(github, task, now)`: whether a step pauses the task.
pub fn pausing_step(github: &GithubState, task: &Task, now: i64) -> bool {
    let Some(i) = held_step(task) else {
        return false;
    };
    let step = &task.steps.as_ref().unwrap()[i];
    let Some(hold) = &step.hold else { return false };
    if !is_open(step) || open_seen(step).is_some() {
        return false;
    }
    let sight = if step.run.is_some() {
        run_sight(github, task, step)
    } else {
        RunSight::Blind
    };
    if sight == RunSight::Succeeded {
        return false;
    }
    if let Some(until) = hold.until {
        if now < until {
            return true;
        }
    }
    let running = sight == RunSight::Running || sight == RunSight::Unseen;
    if let Some(due) = hold.due {
        if now < due
            && running
            && step.run.as_ref().is_some_and(|r| r.id.is_some())
            && step.by.as_deref().is_some_and(|b| !b.is_empty())
        {
            return true;
        }
    }
    false
}

fn merged_unapproved(task: &Task, merged: Option<i64>) -> bool {
    let approved = match task.rounds.last().map(|r| &r.result) {
        Some(RoundResult::Approved { rts, .. }) => *rts,
        _ => None,
    };
    matches!((merged, approved), (Some(m), Some(a)) if m < a)
}

/// SHIM: from state/landing-steps.ts. `advance(task, mark)`.
pub fn advance(task: &mut Task, mark: &mut StepMark) {
    while task.state == TaskState::Landing {
        let Some(i) = current_step(task.steps.as_deref()) else {
            task.state = TaskState::Done;
            task.closed_seq = Some(mark.seq);
            task.updated_at = mark.at;
            mark.closed.push((task.id, task.title.clone(), mark.seq));
            return;
        };
        let steps = task.steps.as_mut().unwrap();
        let step = &mut steps[i];
        arm(step, mark.at);
        let Some(seen) = open_seen(step).cloned() else {
            return;
        };
        if matches!(step.wait, Some(StepWait::Hold { .. })) {
            return;
        }
        step.progress = StepProgress::Ended {
            end: StepEnd::Detected {
                by: seen.by.clone(),
                seq: mark.seq,
                ts: mark.at,
                saw: seen.saw.clone(),
            },
        };
        let text = step_text(step);
        task.updated_at = mark.at;
        let late = if merged_unapproved(task, seen.merged) {
            ", which merged before its approval"
        } else {
            ""
        };
        task.notes.push(TaskNote {
            seq: mark.seq,
            by: seen.by,
            ts: mark.at,
            text: format!("step {text} ended: {}{late}", seen.saw),
            checkpoint: false,
            assign: false,
        });
    }
}

/// SHIM: from state/landing-steps.ts. `see(task, step, mark, saw, merged)`.
pub fn see(task: &mut Task, i: usize, mark: &mut StepMark, saw: &str, merged: Option<i64>) {
    let Some(step) = task.steps.as_mut().and_then(|s| s.get_mut(i)) else {
        return;
    };
    if !is_open(step) || open_seen(step).is_some() {
        return;
    }
    step.progress = StepProgress::Open {
        seen: Some(StepSeen {
            seq: mark.seq,
            by: mark.by.clone(),
            saw: saw.to_owned(),
            at: Some(mark.at),
            merged,
        }),
    };
    advance(task, mark);
}

/// SHIM: from state/landing-steps.ts. `seeThenSteps(task, mark, saw)`.
pub fn see_then_steps(task: &mut Task, mark: &StepMark, saw: &str) {
    for s in task.steps.iter_mut().flatten() {
        if s.from == Some(StepFrom::Then) && is_open(s) && open_seen(s).is_none() {
            s.progress = StepProgress::Open {
                seen: Some(StepSeen {
                    seq: mark.seq,
                    by: mark.by.clone(),
                    saw: saw.to_owned(),
                    at: Some(mark.at),
                    merged: None,
                }),
            };
        }
    }
}

/// SHIM: from state/landing-steps.ts. `say(task, step, mark, said)`.
pub fn say(task: &mut Task, i: usize, mark: &mut StepMark, link: Option<&str>, note: Option<&str>) {
    let link = link.filter(|l| !l.is_empty());
    let note = note.filter(|n| !n.is_empty());
    let step = &mut task.steps.as_mut().unwrap()[i];
    step.progress = StepProgress::Ended {
        end: StepEnd::Said {
            by: mark.by.clone(),
            seq: mark.seq,
            ts: mark.at,
            link: link.map(str::to_owned),
            note: note.map(str::to_owned),
        },
    };
    let text = format!(
        "step {} done{}{}",
        step_text(step),
        note.map(|n| format!(": {n}")).unwrap_or_default(),
        link.map(|l| format!(" ({l})")).unwrap_or_default()
    );
    task.updated_at = mark.at;
    task.notes.push(TaskNote {
        seq: mark.seq,
        by: mark.by.clone(),
        ts: mark.at,
        text,
        checkpoint: false,
        assign: false,
    });
    advance(task, mark);
}

/// SHIM: from state/landing-steps.ts. `runSight(github, task, step)`.
pub fn run_sight(github: &GithubState, task: &Task, step: &LandingStep) -> RunSight {
    let Some(run) = step.run.as_ref().and_then(|r| r.id.as_deref()) else {
        return RunSight::Blind;
    };
    if runs_unknown_since(github, task.id, task.created_rts) {
        return RunSight::Blind;
    }
    match run_start(github, run, task.created_rts) {
        None => RunSight::Unseen,
        Some(seen) => match seen.conclusion.as_deref() {
            None => RunSight::Running,
            Some("success") => RunSight::Succeeded,
            Some(_) => RunSight::Failed,
        },
    }
}

/// SHIM: from state/landing-steps.ts. `observedRefusal(view, task, step, artifact)`.
pub fn observed_refusal(
    github: &GithubState,
    prefix: Option<&str>,
    task: &Task,
    step: &LandingStep,
    artifact: &CheckArtifact,
) -> Option<String> {
    let id = format!("T{}", task.id);
    match artifact {
        CheckArtifact::Pr {
            repo, pr: number, ..
        } => {
            if step.detector != Some(StepDetector::PrMerged) {
                return Some(format!(
                    "step {} of {id} doesn't end on a merged PR",
                    step_text(step)
                ));
            }
            let pr = pr_of_task(github, prefix, task);
            match pr {
                Some(pr) if js::lower(&pr.repo) == js::lower(repo) && pr.number == *number => {
                    if pr.state == PrState::Merged {
                        None
                    } else {
                        Some(format!("{id}'s PR #{} hasn't merged", pr.number))
                    }
                }
                _ => Some(format!("{} isn't {id}'s PR", artifact_words(artifact))),
            }
        }
        CheckArtifact::Run { id: run } => {
            if step.run.as_ref().and_then(|r| r.id.as_deref()) != Some(run.as_str()) {
                return Some(format!(
                    "step {} of {id} doesn't wait on run {run}",
                    step_text(step)
                ));
            }
            if run_sight(github, task, step) == RunSight::Succeeded {
                None
            } else {
                Some(format!("run {run} hasn't succeeded where Kiwi can see it"))
            }
        }
        CheckArtifact::Npm { .. } => Some(format!(
            "step {} of {id} doesn't end on {}",
            step_text(step),
            artifact_words(artifact)
        )),
    }
}

fn missing_at_merge(
    github: &GithubState,
    task: &Task,
    repo: &str,
    sha: &str,
    merged: i64,
) -> Option<String> {
    let round = task
        .rounds
        .iter()
        .rfind(|r| r.rts.is_none_or(|x| x <= merged));
    let (round, runs) = match round.map(|r| (r, &r.result)) {
        Some((
            r,
            RoundResult::Approved {
                rts: Some(rts),
                runs,
                ..
            },
        )) if *rts <= merged => (r, runs),
        _ => return Some("an approval before the merge".to_owned()),
    };
    let held_kept: Option<Vec<KeptHead>> = round.kept.as_ref().map(|k| {
        k.iter()
            .filter(|k| k.rts.is_some_and(|r| r <= merged))
            .cloned()
            .collect()
    });
    if !approved_at(round.at.as_deref(), held_kept.as_deref(), sha) {
        return Some(format!("an approval at {}", js::slice_to(sha, 7)));
    }
    let judged = judged_head(held_kept.as_deref(), sha);
    let checks: Vec<&GithubCheck> = github
        .checks
        .get(&sha_key(repo, &judged))
        .map(|m| m.values().filter(|c| !is_review_check(&c.name)).collect())
        .unwrap_or_default();
    let late = runs
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .find(|run| !checks.iter().any(|c| succeeded_by(c, **run, merged)));
    late.map(|l| format!("CI run {l} green before the merge"))
}

/// SHIM: from state/landing-steps.ts. `landedRefusal(view, task, artifact)`.
pub fn landed_refusal(
    github: &GithubState,
    prefix: Option<&str>,
    task: &Task,
    artifact: &CheckArtifact,
) -> Option<String> {
    let id = format!("T{}", task.id);
    if task.state != TaskState::Landing {
        return Some(format!(
            "{id} isn't approved and landing: it's {}",
            task.state.as_str()
        ));
    }
    if let CheckArtifact::Run { id: run } = artifact {
        return if task.run.as_ref().map(|r| r.id.as_str()) == Some(run.as_str()) {
            None
        } else {
            Some(format!("{} isn't {id}'s run", artifact_words(artifact)))
        };
    }
    let pr = pr_of_task(github, prefix, task);
    let pr = match pr {
        Some(pr)
            if pr.state == PrState::Merged && pr.sha.as_deref().is_some_and(|s| !s.is_empty()) =>
        {
            pr
        }
        _ => return Some(format!("{id} hasn't landed: its PR hasn't merged")),
    };
    let sha = pr.sha.clone().unwrap();
    let missing = match pr.merged_at {
        None => Some(format!("GitHub's time for the merge of PR #{}", pr.number)),
        Some(at) => missing_at_merge(github, task, &pr.repo, &sha, at),
    };
    if let Some(missing) = missing {
        return Some(format!(
            "{id}'s PR #{} merged without {missing}: a person closes it with a reason",
            pr.number
        ));
    }
    if let CheckArtifact::Npm { pkg, .. } = artifact {
        let want = format!("publish {pkg}@");
        return if task
            .steps
            .iter()
            .flatten()
            .any(|s| s.from == Some(StepFrom::Then) && s.words.starts_with(&want))
        {
            None
        } else {
            Some(format!("{id} doesn't publish {pkg}"))
        };
    }
    let own = match artifact {
        CheckArtifact::Pr {
            repo,
            pr: n,
            sha: a,
        } => js::lower(&pr.repo) == js::lower(repo) && pr.number == *n && sha == *a,
        _ => false,
    };
    if !own {
        return Some(format!(
            "{id} lands at {}#{} at {}, not {}",
            pr.repo,
            pr.number,
            js::slice_to(&sha, 7),
            artifact_words(artifact)
        ));
    }
    let old: Vec<&str> = task
        .steps
        .iter()
        .flatten()
        .filter(|s| s.from == Some(StepFrom::Then))
        .map(|s| s.words.as_str())
        .collect();
    if old.iter().any(|w| w.starts_with("publish ")) {
        return Some(format!(
            "{id} hasn't landed: it waits for its package on npm"
        ));
    }
    if old.contains(&"release") && release_of(github, pr).is_none() {
        return Some(format!(
            "{id} hasn't landed: it waits for a release that contains PR #{}",
            pr.number
        ));
    }
    None
}

fn asks(step: &LandingStep, ask: i64) -> bool {
    matches!(&step.detector, Some(StepDetector::Answered { ask: a }) if *a == ask)
}

/// SHIM: from state/landing-steps.ts. `migrateChecks(tasks, checks)`.
pub fn migrate_checks(tasks: &mut OMap<i64, Task>, checks: &OMap<i64, CheckState>) {
    for check in checks.values() {
        if check.phase != CheckPhase::PreShip
            || check.closed.is_some()
            || check.superseded_by.is_some()
        {
            continue;
        }
        for held in &check.holds {
            let Some(task) = tasks.get_mut(held) else {
                continue;
            };
            if task.steps.iter().flatten().any(|s| asks(s, check.seq)) {
                continue;
            }
            let mut c = check.clone();
            c.replaces = None;
            check_step(task, &c);
        }
        let passed = match (&check.answers, &check.answer) {
            (Some(list), _) => list.iter().find(|a| a.pass).cloned(),
            (None, Some(a)) => Some(a.clone()).filter(|a| a.pass),
            _ => None,
        };
        if let Some(passed) = passed {
            let mut c = check.clone();
            c.answer = Some(passed.clone());
            let mut mark = StepMark::new(passed.seq, &passed.by, 0);
            check_answered(tasks, &c, &mut mark);
        }
    }
}

/// SHIM: from state/landing-steps.ts. `questionWatched(tasks, ask)`.
pub fn question_watched(tasks: &OMap<i64, Task>, ask: i64) -> bool {
    tasks.values().any(|t| {
        t.state != TaskState::Done && t.steps.iter().flatten().any(|s| is_open(s) && asks(s, ask))
    })
}

/// SHIM: from state/landing-steps.ts. `questionAnswered(tasks, ask, choice, mark)`: the ids of the tasks that saw it.
pub fn question_answered(
    tasks: &mut OMap<i64, Task>,
    ask: i64,
    choice: &str,
    mark: &mut StepMark,
) -> Vec<i64> {
    let mut seen = Vec::new();
    for task in tasks.values_mut() {
        if task.state == TaskState::Done {
            continue;
        }
        let watching: Vec<usize> = task
            .steps
            .iter()
            .flatten()
            .enumerate()
            .filter(|(_, s)| asks(s, ask))
            .map(|(i, _)| i)
            .collect();
        for i in &watching {
            see(task, *i, mark, &format!("#{ask} answered “{choice}”"), None);
        }
        if !watching.is_empty() {
            seen.push(task.id);
        }
    }
    seen
}

/// SHIM: from state/landing-steps.ts. `seeAnswered(task, passed, mark)`.
pub fn see_answered(task: &mut Task, passed: &OMap<i64, String>, mark: &mut StepMark) {
    let n = task.steps.as_ref().map_or(0, Vec::len);
    for i in 0..n {
        let Some(step) = task.steps.as_ref().and_then(|s| s.get(i)) else {
            break;
        };
        let ask = match &step.detector {
            Some(StepDetector::Answered { ask }) => *ask,
            _ => continue,
        };
        if let Some(choice) = passed.get(&ask).cloned() {
            see(task, i, mark, &format!("#{ask} answered “{choice}”"), None);
        }
    }
}

/// SHIM: from state/landing-steps.ts. `checkStep(task, check)`.
pub fn check_step(task: &mut Task, check: &CheckState) {
    if task.state == TaskState::Done || check.phase != CheckPhase::PreShip {
        return;
    }
    if let Some(replaced) = check.replaces {
        if let Some(was) = task
            .steps
            .iter_mut()
            .flatten()
            .find(|s| asks(s, replaced) && is_open(s))
        {
            was.detector = Some(StepDetector::Answered { ask: check.seq });
            was.words = format!("check #{}", check.seq);
            was.by = Some(check.decider.clone());
            was.progress = StepProgress::Open { seen: None };
            return;
        }
    }
    let spec = StepSpec {
        words: format!("check #{}", check.seq),
        by: Some(check.decider.clone()),
        detector: Some(StepDetector::Answered { ask: check.seq }),
        wait: None,
        run: None,
    };
    let Some(mut made) = mint_steps(&mut task.step_count, &[spec]).pop() else {
        return;
    };
    made.from = Some(StepFrom::Check);
    let steps = task.steps.get_or_insert_with(Vec::new);
    let place = steps.iter().position(is_open).unwrap_or(steps.len());
    steps.insert(place, made);
}

/// SHIM: from state/landing-steps.ts. `checkAnswered(tasks, check, mark)`.
pub fn check_answered(tasks: &mut OMap<i64, Task>, check: &CheckState, mark: &mut StepMark) {
    let Some(answer) = check.answer.as_ref().filter(|a| a.pass) else {
        return;
    };
    for held in &check.holds {
        let Some(task) = tasks.get_mut(held) else {
            continue;
        };
        let Some(i) = task.steps.iter().flatten().position(|s| asks(s, check.seq)) else {
            continue;
        };
        see(
            task,
            i,
            mark,
            &format!("#{} answered “{}”", check.seq, answer.choice),
            None,
        );
    }
}

/// SHIM: from state/landing-steps.ts. `checkClosed(tasks, check, mark)`.
pub fn check_closed(tasks: &mut OMap<i64, Task>, check: &CheckState, mark: &mut StepMark) {
    for held in &check.holds {
        let Some(task) = tasks.get_mut(held) else {
            continue;
        };
        let Some(steps) = &task.steps else { continue };
        let kept: Vec<LandingStep> = steps
            .iter()
            .filter(|s| !(asks(s, check.seq) && is_open(s)))
            .cloned()
            .collect();
        if kept.len() == steps.len() {
            continue;
        }
        task.steps = (!kept.is_empty()).then_some(kept);
        advance(task, mark);
    }
}

/// SHIM: from state/landing-steps.ts. `stepEditRefusal(task, edit, from)`.
pub fn step_edit_refusal(
    task: &Task,
    edit: &StepEdit,
    name: &str,
    person: bool,
    lead: bool,
) -> Option<String> {
    let trusted = person || lead;
    let id = format!("T{}", task.id);
    let steps = task.steps.as_deref();
    if task.state == TaskState::Done {
        return Some(format!("{id} is already done"));
    }
    let open_before =
        |before: &str| step_by_id(steps, before).is_some_and(|i| is_open(&steps.unwrap()[i]));
    if let StepEdit::Add { before, .. } = edit {
        if !trusted {
            return Some(format!("only a person or the lead changes {id}'s steps"));
        }
        if steps.map_or(0, <[LandingStep]>::len) >= STEPS_MAX {
            return Some(format!("{id} already has {STEPS_MAX} steps"));
        }
        if let Some(b) = before {
            if !open_before(b) {
                return Some(format!("{id} has no open step {b} to go before"));
            }
        }
        return None;
    }
    let Some(i) = step_by_id(steps, edit.id()) else {
        return Some(format!("{id} has no step {}", edit.id()));
    };
    let step = &steps.unwrap()[i];
    if !is_open(step) {
        return Some(format!(
            "step {} of {id} has already ended",
            step_text(step)
        ));
    }
    let hold = hold_of(step);
    match edit {
        StepEdit::Hold { .. } | StepEdit::Unhold { .. } => {
            let holding = matches!(edit, StepEdit::Hold { .. });
            if !trusted {
                return Some(format!(
                    "only the lead on duty or a person {} step {} of {id}",
                    if holding {
                        "holds"
                    } else {
                        "lifts the hold on"
                    },
                    step_text(step)
                ));
            }
            if holding {
                if let Some((by, reason)) = hold {
                    return Some(format!(
                        "step {} of {id} is already held by {by}: {reason}",
                        step_text(step)
                    ));
                }
            }
            if !holding && hold.is_none() {
                return Some(format!("step {} of {id} isn't held", step_text(step)));
            }
            return None;
        }
        _ => {}
    }
    if let (StepEdit::Wait { .. }, Some((by, _))) = (edit, hold) {
        return Some(format!(
            "step {} of {id} is held by {by}; unhold it first",
            step_text(step)
        ));
    }
    let mover = step
        .by
        .as_deref()
        .or(task.lander.as_deref())
        .or(task.owner.as_deref());
    let waits_or_runs = matches!(edit, StepEdit::Wait { .. } | StepEdit::Run { .. });
    let own = waits_or_runs && Some(name) == mover;
    if !trusted && !own {
        return Some(format!(
            "only a person or the lead changes {id}'s steps{}",
            if waits_or_runs {
                format!(", or {} for this one", mover.unwrap_or("its mover"))
            } else {
                String::new()
            }
        ));
    }
    if let StepEdit::Move {
        before: Some(b), ..
    } = edit
    {
        if !open_before(b) {
            return Some(format!("{id} has no open step {b} to go before"));
        }
    }
    if let StepEdit::Run { expected, .. } = edit {
        if step.by.as_deref().is_none_or(str::is_empty) {
            return Some(format!(
                "step {} of {id} names nobody behind its run: name who first",
                step_text(step)
            ));
        }
        if expected.is_none() && step.run.is_none() {
            return Some(format!(
                "step {} of {id} needs how long its run is expected to take",
                step_text(step)
            ));
        }
    }
    None
}

fn placed(
    steps: &[LandingStep],
    step: usize,
    made: Option<LandingStep>,
    before: Option<&str>,
) -> Vec<LandingStep> {
    let (rest, moving): (Vec<LandingStep>, LandingStep) = match made {
        Some(m) => (steps.to_vec(), m),
        None => (
            steps
                .iter()
                .enumerate()
                .filter(|(i, _)| *i != step)
                .map(|(_, s)| s.clone())
                .collect(),
            steps[step].clone(),
        ),
    };
    let at = before.and_then(|b| rest.iter().position(|s| s.id == b));
    let mut out = rest;
    match at {
        None => out.push(moving),
        Some(at) => out.insert(at, moving),
    }
    out
}

/// SHIM: from state/landing-steps.ts. `editSteps(task, edit, mark)`.
pub fn edit_steps(task: &mut Task, edit: &StepEdit, mark: &mut StepMark) {
    let steps = task.steps.clone().unwrap_or_default();
    let note = |task: &mut Task, text: String| {
        task.notes.push(TaskNote {
            seq: mark.seq,
            by: mark.by.clone(),
            ts: mark.at,
            text,
            checkpoint: false,
            assign: false,
        })
    };
    let current = |task: &Task, i: usize| {
        task.state == TaskState::Landing && current_step(task.steps.as_deref()) == Some(i)
    };
    let held = |task: &Task, i: usize| {
        before_approval(task) && current_step(task.steps.as_deref()) == Some(i)
    };
    if let StepEdit::Add { step, before } = edit {
        let Some(made) = mint_steps(&mut task.step_count, std::slice::from_ref(step)).pop() else {
            return;
        };
        let text = format!("added step {}", step_text(&made));
        task.steps = Some(placed(&steps, usize::MAX, Some(made), before.as_deref()));
        note(task, text);
    } else {
        let Some(i) = step_by_id(Some(&steps), edit.id()) else {
            return;
        };
        let text_of = |task: &Task| step_text(&task.steps.as_ref().unwrap()[i]);
        match edit {
            StepEdit::Add { .. } => unreachable!(),
            StepEdit::Remove { .. } => {
                let text = format!("removed step {}", step_text(&steps[i]));
                let kept: Vec<LandingStep> = steps
                    .iter()
                    .enumerate()
                    .filter(|(j, _)| *j != i)
                    .map(|(_, s)| s.clone())
                    .collect();
                task.steps = (!kept.is_empty()).then_some(kept);
                note(task, text);
            }
            StepEdit::Move { before, .. } => {
                let text = format!(
                    "moved step {} {}",
                    step_text(&steps[i]),
                    match before.as_deref().filter(|b| !b.is_empty()) {
                        Some(b) => format!("before {b}"),
                        None => "to the end".to_owned(),
                    }
                );
                task.steps = Some(placed(&steps, i, None, before.as_deref()));
                note(task, text);
            }
            StepEdit::By { by, .. } => {
                task.steps.as_mut().unwrap()[i].by = by.clone();
                let text = format!(
                    "step {} is {}'s now",
                    text_of(task),
                    by.as_deref().unwrap_or("its lander")
                );
                note(task, text);
            }
            StepEdit::Skip { why, .. } => {
                task.steps.as_mut().unwrap()[i].progress = StepProgress::Ended {
                    end: StepEnd::Skipped {
                        by: mark.by.clone(),
                        seq: mark.seq,
                        ts: mark.at,
                        why: why.clone(),
                    },
                };
                let text = format!("skipped step {}: {why}", text_of(task));
                note(task, text);
            }
            StepEdit::Wait { reason, ms, .. } => {
                let cur = current(task, i);
                let hld = held(task, i);
                let step = &mut task.steps.as_mut().unwrap()[i];
                step.wait = Some(StepWait::Timed {
                    reason: reason.clone(),
                    ms: *ms,
                    until: cur.then_some(mark.at + ms),
                });
                if hld {
                    let mut h = step.hold.clone().unwrap_or_default();
                    h.until = Some(mark.at + ms);
                    step.hold = Some(h);
                }
                let text = format!("step {} waits: {reason}", text_of(task));
                note(task, text);
            }
            StepEdit::Hold { reason, .. } => {
                task.steps.as_mut().unwrap()[i].wait = Some(StepWait::Hold {
                    reason: reason.clone(),
                    by: mark.by.clone(),
                    seq: mark.seq,
                });
                let text = format!("step {} is held: {reason}", text_of(task));
                note(task, text);
            }
            StepEdit::Unhold { .. } => {
                let step = &mut task.steps.as_mut().unwrap()[i];
                step.wait = None;
                let seen = open_seen(step).cloned();
                if let Some(seen) = seen {
                    step.progress = StepProgress::Ended {
                        end: StepEnd::Detected {
                            by: seen.by.clone(),
                            seq: seen.seq,
                            ts: seen.at.unwrap_or(mark.at),
                            saw: seen.saw.clone(),
                        },
                    };
                    let text = format!(
                        "step {}'s hold is lifted; it ended with what was seen while held: {}",
                        text_of(task),
                        seen.saw
                    );
                    note(task, text);
                } else {
                    let text = format!("step {}'s hold is lifted", text_of(task));
                    note(task, text);
                }
            }
            StepEdit::Run { run, expected, .. } => {
                let Some(expected) = expected.or_else(|| steps[i].run.as_ref().map(|r| r.expected))
                else {
                    return;
                };
                if steps[i].run.as_ref().and_then(|r| r.id.as_deref()) != Some(run.as_str()) {
                    task.steps.as_mut().unwrap()[i].progress = StepProgress::Open { seen: None };
                }
                let cur = current(task, i);
                let hld = held(task, i);
                let step = &mut task.steps.as_mut().unwrap()[i];
                step.run = Some(StepRun {
                    id: Some(run.clone()),
                    expected,
                    due: cur.then_some(mark.at + expected),
                });
                if hld {
                    let mut h = step.hold.clone().unwrap_or_default();
                    h.due = Some(mark.at + expected);
                    step.hold = Some(h);
                }
                let text = format!("step {} waits on run {run}", text_of(task));
                note(task, text);
            }
        }
    }
    task.updated_at = mark.at;
    advance(task, mark);
}

// ======================================================================
// SHIM: from state/tasks.ts
// ======================================================================

/// SHIM: from state/tasks.ts. `taskId(id)`.
pub fn task_id(id: i64) -> String {
    format!("T{id}")
}

/// SHIM: from state/tasks.ts. `currentState(s)`: older states read as today's.
pub fn current_state(s: &str) -> Option<TaskState> {
    match s {
        "blocked" => Some(TaskState::Doing),
        "cancelled" => Some(TaskState::Done),
        "todo" => Some(TaskState::Todo),
        "doing" => Some(TaskState::Doing),
        "review" => Some(TaskState::Review),
        "landing" => Some(TaskState::Landing),
        "done" => Some(TaskState::Done),
        _ => None,
    }
}

/// SHIM: from state/tasks.ts. `worked(task, name)`.
pub fn worked(task: &mut Task, name: &str) {
    if !task.worked_by.iter().any(|w| w == name) {
        task.worked_by.push(name.to_owned());
    }
}

/// SHIM: from state/tasks.ts. `reviewerTitle(review)`.
pub fn reviewer_title(review: Option<&str>) -> String {
    match review {
        Some("*") => "someone who hasn't worked on it".to_owned(),
        Some(r) => r.to_owned(),
        None => "undefined".to_owned(),
    }
}

/// SHIM: from state/tasks.ts. `reviewWaysOut(id, review, round)`.
pub fn review_ways_out(id: i64, review: Option<&str>, round: i64) -> String {
    let t = task_id(id);
    format!(
        "{} answers kiwi task approve {t} --round {round}; the lead or a person can move the review (kiwi task review {t} --review OTHER) or close the task (kiwi task close {t} \"why\")",
        reviewer_title(review)
    )
}

/// SHIM: from state/tasks.ts. `openRound(task)`: the index of the open last round.
pub fn open_round(task: &Task) -> Option<usize> {
    let last = task.rounds.len().checked_sub(1)?;
    matches!(task.rounds[last].result, RoundResult::Open).then_some(last)
}

/// SHIM: from state/tasks.ts. `closeCancelled(task, mark, note)`.
pub fn close_cancelled(task: &mut Task, mark: &mut StepMark, note: &str) {
    if let Some(i) = open_round(task) {
        task.rounds[i].result = RoundResult::Withdrawn { seq: mark.seq };
    }
    task.state = TaskState::Done;
    task.cancelled = Some(true);
    task.closed_seq = Some(mark.seq);
    mark.closed.push((task.id, task.title.clone(), mark.seq));
    task.approved_by = None;
    task.updated_at = mark.at;
    task.notes.push(TaskNote {
        seq: mark.seq,
        by: mark.by.clone(),
        ts: mark.at,
        text: note.to_owned(),
        checkpoint: false,
        assign: false,
    });
}

/// SHIM: from state/tasks.ts. `verdictRefusal(task, verdict, ev, mayFinish, open)`.
#[allow(clippy::too_many_arguments)]
pub fn verdict_refusal(
    task: &Task,
    verdict: &str,
    state: Option<&str>,
    round: Option<i64>,
    at: Option<&str>,
    body: bool,
    may_finish: bool,
    open: Option<&ReviewRound>,
) -> Option<String> {
    let id = task_id(task.id);
    if (verdict == "approved" && state != Some("done"))
        || (verdict == "rejected" && state != Some("doing"))
    {
        return Some(
            "an approval finishes the task and a rejection sends it back to doing".to_owned(),
        );
    }
    if task.state == TaskState::Landing {
        return Some(format!("{id} is already approved: it lands next"));
    }
    let Some(round) = round else {
        return ((verdict == "approved" || body) && !task.rounds.is_empty())
            .then(|| format!("a verdict on {id} names the round it judges"));
    };
    if task.state == TaskState::Done {
        return Some(format!("{id} is already done"));
    }
    if !may_finish {
        return Some(format!(
            "only {} gives {id}'s verdict",
            reviewer_title(task.review.as_deref())
        ));
    }
    let Some(open) = open else {
        return Some(format!("{id} has no review round open"));
    };
    if open.n != round {
        return Some(format!(
            "round {round} of {id} isn't the open one: round {} is",
            open.n
        ));
    }
    if let Some(at) = at {
        if Some(js::trim(at)) != open.at.as_deref() {
            return Some(format!(
                "round {} of {id} is {}, not at {}",
                open.n,
                match open.at.as_deref().filter(|a| !a.is_empty()) {
                    Some(a) => format!("at {a}"),
                    None => "at no commit".to_owned(),
                },
                js::trim(at)
            ));
        }
    }
    None
}

/// The parts of a task.update that change how a task lands.
#[derive(Default)]
pub struct LandingChange<'a> {
    pub state: Option<&'a str>,
    pub verdict: Option<&'a str>,
    pub close: Option<&'a str>,
    pub then: Option<&'a str>,
    /// `undefined` (None), `null` (Some(None)) or a name.
    pub lander: Option<Option<&'a str>>,
    pub owner: Option<Option<&'a str>>,
    pub run: Option<&'a str>,
}

/// SHIM: from state/tasks.ts. `landerOf(task)`.
pub fn lander_of(task: &Task) -> Option<&str> {
    task.lander.as_deref().or(task.owner.as_deref())
}

/// SHIM: from state/tasks.ts. `newRun(task, run)`.
pub fn new_run(task: &Task, run: Option<&str>) -> bool {
    match (run, &task.run) {
        (Some(r), Some(t)) => t.id != r,
        _ => false,
    }
}

/// SHIM: from state/tasks.ts. `runRefusal(run, received)`.
pub fn run_refusal(run_id: &str, started: Option<i64>, received: Option<i64>) -> Option<String> {
    let started = started?;
    match received {
        Some(r) if started <= r => None,
        _ => Some(format!(
            "run {run_id} can't have started after its proof arrived"
        )),
    }
}

fn or_none(s: Option<&str>) -> Option<&str> {
    s.filter(|x| !x.is_empty())
}

fn lander_after<'a>(task: &'a Task, ev: &LandingChange<'a>) -> Option<&'a str> {
    let lander = match ev.lander {
        None => task.lander.as_deref(),
        Some(l) => or_none(l),
    };
    let owner = match ev.owner {
        None => task.owner.as_deref(),
        Some(o) => or_none(o),
    };
    lander.or(owner)
}

/// SHIM: from state/tasks.ts. `landingRefusal(task, ev, from)`.
pub fn landing_refusal(
    task: &Task,
    ev: &LandingChange,
    person: bool,
    lead: bool,
) -> Option<String> {
    let id = task_id(task.id);
    let trusted = person || lead;
    if ev.close.is_some() {
        return if trusted {
            (task.state == TaskState::Done).then(|| format!("{id} is already done"))
        } else {
            Some(format!(
                "only a person or the lead closes {id} with a reason"
            ))
        };
    }
    if (ev.then.is_some() || ev.lander.is_some()) && !trusted {
        return Some(format!("only a person or the lead changes how {id} lands"));
    }
    if task.state == TaskState::Landing && lander_after(task, ev) != lander_of(task) && !trusted {
        return Some(format!("only a person or the lead changes who lands {id}"));
    }
    let step = current_step(task.steps.as_deref());
    if ev.state == Some("landing") && step.is_none() {
        return Some(format!("{id} has no landing step: it finishes on approval"));
    }
    if let Some(i) = step {
        if ev.state == Some("done")
            && ev.verdict != Some("approved")
            && task.state != TaskState::Done
        {
            return Some(format!(
                "{id} lands by its step ({}): approve it, or close it with a reason",
                task.steps.as_ref().unwrap()[i].words
            ));
        }
    }
    if task.state == TaskState::Landing && new_run(task, ev.run) && !trusted {
        return Some(format!(
            "only a person or the lead declares another run for {id} once it's approved"
        ));
    }
    None
}

/// SHIM: from state/tasks.ts. `landingReopens(task, ev)`.
pub fn landing_reopens(task: &Task, ev: &LandingChange) -> bool {
    if task.state != TaskState::Landing {
        return false;
    }
    ev.then
        .is_some_and(|t| then_changed(task.steps.as_deref(), t))
        || lander_after(task, ev) != lander_of(task)
        || new_run(task, ev.run)
}

fn landing_held(tasks: &OMap<i64, Task>, phase: CheckPhase, holds: &[i64]) -> Vec<i64> {
    if phase != CheckPhase::PreShip {
        return Vec::new();
    }
    holds
        .iter()
        .filter(|id| {
            tasks
                .get(*id)
                .is_some_and(|t| t.state == TaskState::Landing)
        })
        .copied()
        .collect()
}

fn live_check(checks: &OMap<i64, CheckState>, id: i64) -> Option<&CheckState> {
    checks
        .get(&id)
        .filter(|c| c.closed.is_none() && c.superseded_by.is_none())
}

/// SHIM: from state/tasks.ts. `landingTouchedByAsk(tasks, checks, m)`: the ids, deduplicated in order.
pub fn landing_touched_by_ask(
    tasks: &OMap<i64, Task>,
    checks: &OMap<i64, CheckState>,
    check: Option<&CheckAsk>,
    choices: Option<&[String]>,
    holds: Option<&[i64]>,
) -> Vec<i64> {
    let Some(check) = check else {
        return Vec::new();
    };
    if choices.is_none_or(<[String]>::is_empty) {
        return Vec::new();
    }
    let was = check.replaces.and_then(|r| live_check(checks, r));
    let mut out: Vec<i64> = Vec::new();
    let mut all = landing_held(tasks, check.phase, holds.unwrap_or(&[]));
    if let Some(w) = was {
        all.extend(landing_held(tasks, w.phase, &w.holds));
    }
    for id in all {
        if !out.contains(&id) {
            out.push(id);
        }
    }
    out
}

/// SHIM: from state/tasks.ts. `landingTouchedByClose(tasks, checks, ask)`.
pub fn landing_touched_by_close(
    tasks: &OMap<i64, Task>,
    checks: &OMap<i64, CheckState>,
    ask: i64,
) -> Vec<i64> {
    match live_check(checks, ask) {
        Some(c) => landing_held(tasks, c.phase, &c.holds),
        None => Vec::new(),
    }
}

/// SHIM: from state/tasks.ts. `checkChangeRefusal(touched, from, change)`.
pub fn check_change_refusal(
    touched: &[i64],
    person: bool,
    lead: bool,
    change: &str,
) -> Option<String> {
    if touched.is_empty() || person || lead {
        return None;
    }
    let ids: Vec<String> = touched.iter().map(|t| task_id(*t)).collect();
    Some(format!(
        "only a person or the lead {change} {} once it's approved",
        ids.join(", ")
    ))
}

/// SHIM: from state/tasks.ts. `backToReview(task, mark, why)`.
pub fn back_to_review(task: &mut Task, seq: i64, by: &str, ts: i64, rts: Option<i64>, why: &str) {
    let last = task.rounds.last();
    let n = last.map_or(0, |l| l.n) + 1;
    let at = last.and_then(|l| l.at.clone()).filter(|a| !a.is_empty());
    task.rounds.push(ReviewRound {
        n,
        at,
        summary: None,
        by: by.to_owned(),
        seq,
        ts,
        rts,
        result: RoundResult::Open,
        stale: None,
        kept: None,
    });
    task.state = TaskState::Review;
    task.approved_by = None;
    task.updated_at = ts;
    task.notes.push(TaskNote {
        seq,
        by: by.to_owned(),
        ts,
        text: format!("{why}: back to review"),
        checkpoint: false,
        assign: false,
    });
}

/// SHIM: from state/tasks.ts. `reviewMoveRefusal(task, from, review)`; `review` is
/// `undefined` (None), `null` (Some(None)) or a name.
pub fn review_move_refusal(
    task: &Task,
    name: &str,
    person: bool,
    lead: bool,
    review: Option<Option<&str>>,
) -> Option<String> {
    review?;
    let current = task.review.as_deref().filter(|r| !r.is_empty())?;
    if person || lead || name == current {
        return None;
    }
    Some(format!(
        "only a person, the lead or {} changes who reviews {}",
        if current == "*" {
            "a reviewer"
        } else {
            current
        },
        task_id(task.id)
    ))
}

/// SHIM: from state/tasks.ts. `reviewClaimRefusal(task, from, review)`.
pub fn review_claim_refusal(
    task: &Task,
    from: &str,
    review: Option<Option<&str>>,
) -> Option<String> {
    let id = task_id(task.id);
    if review != Some(Some(from)) {
        return Some(format!(
            "a claim takes {id}'s review for the one claiming it"
        ));
    }
    if task.review.as_deref() != Some("*") {
        return Some(match task.review.as_deref().filter(|r| !r.is_empty()) {
            Some(r) => format!("{id}'s review isn't open to anyone: {r} reviews it"),
            None => format!("{id} has no review to take"),
        });
    }
    if Some(from) == task.owner.as_deref() || task.worked_by.iter().any(|w| w == from) {
        return Some(format!(
            "{from} has worked on {id}, so someone else reviews it"
        ));
    }
    None
}

/// SHIM: from state/tasks.ts. `revisedOut(task, from, open)`.
pub fn revised_out(task: &Task, from: &str, open: bool) -> Option<i64> {
    let last = task.rounds.last()?;
    (!open
        && matches!(last.result, RoundResult::Rejected { .. })
        && (Some(from) == task.owner.as_deref() || from == task.created_by))
        .then_some(last.n)
}

// ======================================================================
// SHIM: from state/reset.ts
// ======================================================================

/// SHIM: from state/reset.ts. `needsReset(members, name)`: (verdict, session).
pub fn needs_reset<'a>(
    members: &'a OMap<String, Member>,
    name: Option<&str>,
) -> Option<(i64, &'a str)> {
    match &members.get(name?)?.reset {
        Some(ResetMark::Needs { verdict, session }) => Some((*verdict, session.as_str())),
        _ => None,
    }
}

fn reset_since(name: &str, verdict: i64) -> String {
    format!("{name} needs a fresh session since verdict #{verdict}")
}

/// SHIM: from state/reset.ts. `resetRefusal(members, task, ev, from, review, state)`.
pub fn reset_refusal(
    members: &OMap<String, Member>,
    task: &Task,
    claim: bool,
    ev_review: Option<Option<&str>>,
    judging: bool,
    from: &str,
    review: Option<&str>,
    state: Option<&str>,
) -> Option<String> {
    let id = task_id(task.id);
    let giver = if claim || judging {
        needs_reset(members, Some(from))
    } else {
        None
    };
    if let Some((v, _)) = giver {
        return Some(if claim {
            format!(
                "{}: it takes {id}'s review from a new session",
                reset_since(from, v)
            )
        } else {
            format!(
                "{}: it gives {id}'s verdict from a new session, or the lead moves the review",
                reset_since(from, v)
            )
        });
    }
    let moved = ev_review.flatten().map(js::trim).filter(|m| !m.is_empty());
    if let Some(moved) = moved {
        if moved != "*" {
            if let Some((v, _)) = needs_reset(members, Some(moved)) {
                return Some(format!(
                    "{}: {id}'s review goes to someone else until it rejoins from a new session",
                    reset_since(moved, v)
                ));
            }
        }
    }
    let review = review.filter(|r| !r.is_empty());
    if let Some(r) = review {
        if state == Some("review") && r != "*" {
            if let Some((v, _)) = needs_reset(members, Some(r)) {
                return Some(format!(
                    "{}: {id} opens no round for it until it rejoins from a new session",
                    reset_since(r, v)
                ));
            }
        }
    }
    None
}

/// SHIM: from state/reset.ts. `addResetRefusal(members, review)`.
pub fn add_reset_refusal(members: &OMap<String, Member>, review: Option<&str>) -> Option<String> {
    let named = review
        .map(js::trim)
        .filter(|r| !r.is_empty() && *r != "*")?;
    let (v, _) = needs_reset(members, Some(named))?;
    Some(format!(
        "{}: a new task's review goes to someone else until it rejoins from a new session",
        reset_since(named, v)
    ))
}

/// SHIM: from state/reset.ts. `markReset(on, giver, verdict)`.
pub fn mark_reset(on: bool, giver: &mut Member, verdict: i64) {
    let session = giver.card.as_ref().and_then(|c| c.card.session.clone());
    if !on || matches!(giver.reset, Some(ResetMark::Waived)) || !session_print(session.as_deref()) {
        return;
    }
    giver.reset = Some(ResetMark::Needs {
        verdict,
        session: session.unwrap(),
    });
}

/// SHIM: from state/reset.ts. `clearOnCard(member, session)`.
pub fn clear_on_card(member: &mut Member, session: Option<&str>) {
    if let Some(ResetMark::Needs { session: s, .. }) = &member.reset {
        if session_print(session) && session != Some(s.as_str()) {
            member.reset = None;
        }
    }
}

// ======================================================================
// SHIM: from stage.ts
// ======================================================================

/// SHIM: from stage.ts. `sameHead(at, head)`.
pub fn same_head(at: &str, head: &str) -> bool {
    at == head
        || (at.len() >= 7 && head.len() >= 7 && (head.starts_with(at) || at.starts_with(head)))
}

/// SHIM: from stage.ts. `judgedHead(round, head)`.
pub fn judged_head(kept: Option<&[KeptHead]>, head: &str) -> String {
    kept.and_then(|k| k.iter().find(|k| same_head(&k.head, head)))
        .map_or_else(|| head.to_owned(), |k| k.approved.clone())
}

/// SHIM: from stage.ts. `approvedAt(round, head)`.
pub fn approved_at(at: Option<&str>, kept: Option<&[KeptHead]>, head: &str) -> bool {
    match at.filter(|a| !a.is_empty()) {
        Some(at) => same_head(at, &judged_head(kept, head)),
        None => false,
    }
}

// ======================================================================
// SHIM: from review-check.ts
// ======================================================================

/// SHIM: from review-check.ts. `recordedRuns(github, repo, sha)`.
pub fn recorded_runs(github: &GithubState, repo: &str, sha: &str) -> Vec<i64> {
    let prefix = format!("{}@", js::lower(repo));
    let mut out: Vec<i64> = Vec::new();
    for (key, checks) in github.checks.iter() {
        let Some(head) = key.strip_prefix(&prefix) else {
            continue;
        };
        if !same_head(sha, head) {
            continue;
        }
        for c in checks.values() {
            if let Some(run) = c.run {
                if !is_review_check(&c.name) && !out.contains(&run) {
                    out.push(run);
                }
            }
        }
    }
    out.sort_unstable();
    out
}

// ======================================================================
// SHIM: from state/github.ts
// ======================================================================

const MAX_RELEASES: usize = 30;
const MAX_SHAS: usize = 300;
const MAX_RUNS: usize = 500;
const MAX_ATTEMPTS: usize = 8;

/// SHIM: from state/github.ts. `prKey(repo, number)`.
pub fn pr_key(repo: &str, number: i64) -> String {
    format!("{}#{number}", js::lower(repo))
}

/// SHIM: from state/github.ts. `shaKey(repo, sha)`.
pub fn sha_key(repo: &str, sha: &str) -> String {
    format!("{}@{sha}", js::lower(repo))
}

/// SHIM: from state/github.ts. `runKey(repo, run)`.
pub fn run_key(repo: &str, run: i64) -> String {
    format!("{}/{run}", js::lower(repo))
}

/// SHIM: from state/github.ts. `repoKey(repo)`.
pub fn repo_key(repo: &str) -> String {
    js::lower(repo)
}

fn nz(x: Option<i64>) -> Option<i64> {
    x.filter(|n| *n != 0)
}

fn add_run(g: &mut GithubState, i: &GithubNote, seq: i64) {
    let (Some(run), Some(started)) = (nz(i.run), i.started) else {
        return;
    };
    if i.event != GithubEvent::WorkflowRun {
        return;
    }
    let key = run_key(&i.repo, run);
    let was = g.runs.get(&key).cloned();
    let title = was
        .as_ref()
        .and_then(|w| w.title.clone())
        .or_else(|| i.title.clone());
    let was_attempt = was.as_ref().and_then(|w| w.attempt).unwrap_or(1);
    let attempt = i.attempt.unwrap_or(1).max(was_attempt);
    let rerun = i.attempt.unwrap_or(1) > was_attempt;
    let conclusion = if i.attempt.unwrap_or(1) < was_attempt {
        was.as_ref().and_then(|w| w.conclusion.clone())
    } else {
        i.conclusion.clone().or_else(|| {
            if rerun {
                None
            } else {
                was.as_ref().and_then(|w| w.conclusion.clone())
            }
        })
    };
    if g.runs_since.is_none() {
        g.runs_since = Some(seq);
    }
    g.runs.delete(&key);
    g.runs.insert(
        key,
        GithubRun {
            repo: i.repo.clone(),
            run,
            started: started.min(was.as_ref().map_or(started, |w| w.started)),
            title: title.filter(|t| !t.is_empty()),
            attempt: (attempt > 1).then_some(attempt),
            conclusion: conclusion.filter(|c| !c.is_empty()),
        },
    );
    let extra = g.runs.len().saturating_sub(MAX_RUNS);
    let old: Vec<GithubRun> = g.runs.values().take(extra).cloned().collect();
    for o in old {
        g.runs.delete(&run_key(&o.repo, o.run));
        g.runs_forgotten = Some(g.runs_forgotten.unwrap_or(o.started).max(o.started));
    }
}

/// SHIM: from state/github.ts. `runsUnknownSince(g, task)`.
pub fn runs_unknown_since(g: &GithubState, task_id: i64, created_rts: Option<i64>) -> bool {
    let Some(rts) = created_rts else { return true };
    match g.runs_since {
        None => true,
        Some(since) => since > task_id || g.runs_forgotten.is_some_and(|f| f >= rts),
    }
}

/// SHIM: from state/github.ts. `runStart(g, id, since)`; `since` None is -Infinity.
pub fn run_start<'a>(g: &'a GithubState, id: &str, since: Option<i64>) -> Option<&'a GithubRun> {
    let mut first: Option<&GithubRun> = None;
    for r in g.runs.values() {
        if (r.title.as_deref() == Some(id) || r.run.to_string() == id)
            && since.is_none_or(|s| r.started >= s)
            && first.is_none_or(|f| r.started < f.started)
        {
            first = Some(r);
        }
    }
    first
}

fn behind(i: &GithubNote, was: &GithubCheck) -> bool {
    let order = match (nz(i.run), nz(was.run)) {
        (Some(a), Some(b)) => {
            let d = a - b;
            if d != 0 {
                d
            } else {
                i.attempt.unwrap_or(1) - was.attempt.unwrap_or(1)
            }
        }
        _ => 0,
    };
    order < 0
        || (order == 0
            && was.conclusion.as_deref().is_some_and(|c| !c.is_empty())
            && i.conclusion.as_deref().is_none_or(str::is_empty))
}

fn older(i: &GithubNote, was_happened: Option<Option<i64>>) -> bool {
    matches!((i.happened, was_happened.flatten()), (Some(a), Some(b)) if a < b)
}

fn attempts_with(attempts: Option<&[RunAttempt]>, i: &GithubNote) -> Option<Vec<RunAttempt>> {
    let Some(run) = nz(i.run) else {
        return attempts.map(<[RunAttempt]>::to_vec);
    };
    let attempt = i.attempt.unwrap_or(1);
    let was = attempts
        .unwrap_or(&[])
        .iter()
        .position(|a| a.run == run && a.attempt == attempt);
    let mut next = match was {
        Some(w) => attempts.unwrap()[w].clone(),
        None => RunAttempt {
            run,
            attempt,
            started: None,
            conclusion: None,
            completed: None,
        },
    };
    if let Some(c) = i.conclusion.as_deref().filter(|c| !c.is_empty()) {
        next.conclusion = Some(c.to_owned());
        if let Some(h) = i.happened {
            next.completed = Some(h);
        }
    } else if let Some(h) = i.happened {
        if next.started.is_none_or(|s| h < s) {
            next.started = Some(h);
        }
    }
    let mut all: Vec<RunAttempt> = attempts
        .unwrap_or(&[])
        .iter()
        .enumerate()
        .filter(|(n, _)| Some(*n) != was)
        .map(|(_, a)| a.clone())
        .collect();
    all.push(next);
    all.sort_by(|a, b| a.run.cmp(&b.run).then(a.attempt.cmp(&b.attempt)));
    let cut = all.len().saturating_sub(MAX_ATTEMPTS);
    Some(all.split_off(cut))
}

/// SHIM: from state/github.ts. `succeededBy(check, run, x)`.
pub fn succeeded_by(check: &GithubCheck, run: i64, x: i64) -> bool {
    let attempts: Vec<RunAttempt> = match (&check.attempts, check.run) {
        (Some(a), _) => a.clone(),
        (None, Some(r)) => vec![RunAttempt {
            run: r,
            attempt: check.attempt.unwrap_or(1),
            started: None,
            conclusion: check.conclusion.clone().filter(|c| !c.is_empty()),
            completed: check.completed_at,
        }],
        (None, None) => Vec::new(),
    };
    let current = attempts.iter().rfind(|a| a.started.is_none_or(|s| s <= x));
    current.is_some_and(|c| {
        c.run == run
            && c.conclusion.as_deref() == Some("success")
            && c.completed.is_some_and(|d| d <= x)
    })
}

fn stale_pr(i: &GithubNote, was: Option<&GithubPr>) -> bool {
    (was.is_some_and(|w| w.state == PrState::Merged) && !i.merged.unwrap_or(false))
        || older(i, was.map(|w| w.happened))
}

fn some_str(s: &Option<String>) -> Option<String> {
    s.clone().filter(|x| !x.is_empty())
}

/// SHIM: from state/github.ts. `applyGithub(g, items, seq)`.
pub fn apply_github(g: &mut GithubState, items: &[GithubNote], seq: i64) {
    for i in items {
        add_run(g, i, seq);
        let merged = i.merged.unwrap_or(false);
        if i.event == GithubEvent::PullRequest && nz(i.number).is_some() {
            let number = i.number.unwrap();
            let key = pr_key(&i.repo, number);
            let was = g.prs.get(&key).cloned();
            if stale_pr(i, was.as_ref()) {
                continue;
            }
            let state = if merged {
                PrState::Merged
            } else if i.state.as_deref() == Some("closed") {
                PrState::Closed
            } else if i.state.as_deref() == Some("open") {
                PrState::Open
            } else {
                was.as_ref().map_or(PrState::Open, |w| w.state)
            };
            let happened = i.happened.or(was.as_ref().and_then(|w| w.happened));
            let merged_at = if merged {
                i.happened.or(was.as_ref().and_then(|w| w.merged_at))
            } else {
                None
            };
            let mut pr = was.clone().unwrap_or(GithubPr {
                repo: String::new(),
                number,
                title: None,
                url: None,
                state,
                branch: None,
                sha: None,
                merge: None,
                by: None,
                additions: None,
                deletions: None,
                files: None,
                at: i.at,
                happened: None,
                merged_at: None,
                seq,
            });
            pr.repo = i.repo.clone();
            pr.number = number;
            pr.state = state;
            pr.at = i.at;
            pr.seq = was.as_ref().map_or(seq, |w| w.seq);
            if happened.is_some() {
                pr.happened = happened;
            }
            if merged_at.is_some() {
                pr.merged_at = merged_at;
            }
            if let Some(t) = some_str(&i.title) {
                pr.title = Some(t);
            }
            if let Some(u) = some_str(&i.url) {
                pr.url = Some(u);
            }
            if let Some(b) = some_str(&i.branch) {
                pr.branch = Some(b);
            }
            if let Some(s) = some_str(&i.sha) {
                pr.sha = Some(s);
            }
            if let Some(m) = some_str(&i.merge) {
                if merged {
                    pr.merge = Some(m);
                }
            }
            if let Some(b) = some_str(&i.by) {
                if was
                    .as_ref()
                    .and_then(|w| w.by.as_deref())
                    .is_none_or(str::is_empty)
                {
                    pr.by = Some(b);
                }
            }
            if i.additions.is_some() {
                pr.additions = i.additions;
            }
            if i.deletions.is_some() {
                pr.deletions = i.deletions;
            }
            if i.files.is_some() {
                pr.files = i.files;
            }
            g.prs.insert(key, pr);
        } else if (i.event == GithubEvent::CheckRun || i.event == GithubEvent::WorkflowRun)
            && some_str(&i.sha).is_some()
            && some_str(&i.name).is_some()
        {
            let sha = i.sha.clone().unwrap();
            let name = i.name.clone().unwrap();
            let key = sha_key(&i.repo, &sha);
            let mut runs = g.checks.delete(&key).unwrap_or_default();
            let was = runs.get(&name).cloned();
            let attempts = attempts_with(was.as_ref().and_then(|w| w.attempts.as_deref()), i);
            if was.as_ref().is_none_or(|w| !behind(i, w)) {
                runs.insert(
                    name.clone(),
                    GithubCheck {
                        name,
                        status: some_str(&i.status),
                        conclusion: some_str(&i.conclusion),
                        url: some_str(&i.url),
                        run: nz(i.run),
                        attempt: nz(i.attempt),
                        at: i.at,
                        completed_at: if some_str(&i.conclusion).is_some() {
                            i.happened
                        } else {
                            None
                        },
                        attempts,
                    },
                );
            } else if let Some(attempts) = attempts {
                let mut w = was.unwrap();
                w.attempts = Some(attempts);
                runs.insert(name, w);
            }
            g.checks.insert(key, runs);
            while g.checks.len() > MAX_SHAS {
                g.checks.shift_remove_index(0);
            }
        } else if i.event == GithubEvent::Issues && nz(i.number).is_some() {
            let number = i.number.unwrap();
            let key = pr_key(&i.repo, number);
            let was = g.issues.get(&key).cloned();
            if older(i, was.as_ref().map(|w| w.happened)) {
                continue;
            }
            let state = if i.state.as_deref() == Some("closed") {
                IssueState::Closed
            } else if i.state.as_deref() == Some("open") {
                IssueState::Open
            } else {
                was.as_ref().map_or(IssueState::Open, |w| w.state)
            };
            let same = was.as_ref().is_some_and(|w| w.state == state);
            let by = if same {
                was.as_ref().and_then(|w| w.by.clone())
            } else {
                i.by.clone()
            };
            let reason = if state == IssueState::Closed {
                if same {
                    was.as_ref().and_then(|w| w.reason.clone())
                } else {
                    i.reason.clone()
                }
            } else {
                None
            };
            let title = i
                .title
                .clone()
                .or_else(|| was.as_ref().and_then(|w| w.title.clone()));
            let url = i
                .url
                .clone()
                .or_else(|| was.as_ref().and_then(|w| w.url.clone()));
            let happened = i.happened.or(was.as_ref().and_then(|w| w.happened));
            g.issues.insert(
                key,
                GithubIssue {
                    repo: i.repo.clone(),
                    number,
                    title: title.filter(|x| !x.is_empty()),
                    url: url.filter(|x| !x.is_empty()),
                    state,
                    reason: reason.filter(|x| !x.is_empty()),
                    by: by.filter(|x| !x.is_empty()),
                    at: i.at,
                    happened,
                    seq: if same { was.as_ref().unwrap().seq } else { seq },
                },
            );
        } else if i.event == GithubEvent::Push
            && some_str(&i.branch).is_some()
            && some_str(&i.sha).is_some()
        {
            let keys: Vec<String> = g.prs.keys().cloned().collect();
            for key in keys {
                let pr = &g.prs[&key];
                if pr.state == PrState::Open
                    && pr.branch == i.branch
                    && js::lower(&pr.repo) == js::lower(&i.repo)
                    && !older(i, Some(pr.happened))
                {
                    let mut next = pr.clone();
                    next.sha = i.sha.clone();
                    next.at = i.at;
                    if i.happened.is_some() {
                        next.happened = i.happened;
                    }
                    g.prs.insert(key, next);
                }
            }
        }
    }
}

/// SHIM: from state/github.ts. `releasesFrom(list)`.
pub fn releases_from(list: Option<&[GithubRelease]>) -> OMap<String, Vec<GithubRelease>> {
    let mut g = OMap::new();
    for r in list.unwrap_or(&[]) {
        add_release(&mut g, r.clone());
    }
    g
}

/// SHIM: from state/github.ts. `addRelease(g, r)`.
pub fn add_release(releases: &mut OMap<String, Vec<GithubRelease>>, r: GithubRelease) {
    let key = repo_key(&r.repo);
    let mut kept: Vec<GithubRelease> = releases
        .get(&key)
        .map(|l| l.iter().filter(|x| x.tag != r.tag).cloned().collect())
        .unwrap_or_default();
    kept.push(r);
    kept.sort_by_key(|x| x.at);
    let cut = kept.len().saturating_sub(MAX_RELEASES);
    releases.insert(key, kept.split_off(cut));
}

/// SHIM: from state/github.ts. `dropRelease(g, repo, tag)`.
pub fn drop_release(releases: &mut OMap<String, Vec<GithubRelease>>, repo: &str, tag: &str) {
    let key = repo_key(repo);
    let kept: Vec<GithubRelease> = releases
        .get(&key)
        .map(|l| l.iter().filter(|x| x.tag != tag).cloned().collect())
        .unwrap_or_default();
    if kept.is_empty() {
        releases.delete(&key);
    } else {
        releases.insert(key, kept);
    }
}

fn same_commit(a: &str, b: &str) -> bool {
    a.len() >= 7 && b.len() >= 7 && (a.starts_with(b) || b.starts_with(a))
}

/// SHIM: from state/github.ts. `releaseOf(g, pr)`.
pub fn release_of<'a>(g: &'a GithubState, pr: &GithubPr) -> Option<&'a GithubRelease> {
    if pr.state != PrState::Merged {
        return None;
    }
    g.releases.get(&repo_key(&pr.repo))?.iter().find(|r| {
        r.prs.contains(&pr.number)
            || pr
                .merge
                .as_deref()
                .filter(|m| !m.is_empty())
                .is_some_and(|m| r.shas.iter().any(|s| same_commit(s, m)))
    })
}

/// SHIM: from state/github.ts. `linkSafe(x)` for a PR.
pub fn link_safe_pr(mut p: GithubPr) -> GithubPr {
    if p.url
        .as_deref()
        .is_some_and(|u| !crate::wire_tmp::handoff_url(u))
    {
        p.url = None;
    }
    p
}

/// SHIM: from state/github.ts. `linkSafe(x)` for an issue.
pub fn link_safe_issue(mut p: GithubIssue) -> GithubIssue {
    if p.url
        .as_deref()
        .is_some_and(|u| !crate::wire_tmp::handoff_url(u))
    {
        p.url = None;
    }
    p
}

/// SHIM: from state/github.ts. `linkSafe(x)` for a check.
pub fn link_safe_check(mut p: GithubCheck) -> GithubCheck {
    if p.url
        .as_deref()
        .is_some_and(|u| !crate::wire_tmp::handoff_url(u))
    {
        p.url = None;
    }
    p
}

// ======================================================================
// SHIM: from prs.ts
// ======================================================================

fn word_byte(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'_'
}

/// SHIM: from prs.ts. `prLinks(text)`: (url, repo, number), deduplicated by url, in first-seen order
/// of the last write (a Map's set keeps the first position).
pub fn pr_links(text: &str) -> Vec<(String, String, i64)> {
    const HEAD: &str = "https://github.com/";
    let mut seen: OMap<String, (String, String, i64)> = OMap::new();
    let b = text.as_bytes();
    let mut from = 0;
    while let Some(off) = text[from..].find(HEAD) {
        let start = from + off;
        let mut p = start + HEAD.len();
        let part = |p: &mut usize| {
            let s = *p;
            while *p < b.len() && (word_byte(b[*p]) || b[*p] == b'.' || b[*p] == b'-') {
                *p += 1;
            }
            *p > s
        };
        let mut ok = part(&mut p);
        let owner_end = p;
        ok = ok && p < b.len() && b[p] == b'/';
        if ok {
            p += 1;
            ok = part(&mut p);
        }
        let repo_end = p;
        ok = ok && text[p..].starts_with("/pull/");
        if ok {
            p += "/pull/".len();
            let s = p;
            while p < b.len() && b[p].is_ascii_digit() {
                p += 1;
            }
            ok = p > s;
            if ok {
                let url = text[start..p].to_owned();
                let repo = text[start + HEAD.len()..repo_end].to_owned();
                let number: f64 = text[s..p].parse().unwrap_or(f64::NAN);
                let _ = owner_end;
                let entry = (url.clone(), repo, number as i64);
                if let Some(v) = seen.get_mut(&url) {
                    *v = entry;
                } else {
                    seen.insert(url, entry);
                }
                from = p;
                continue;
            }
        }
        from = start + 1;
    }
    seen.into_iter().map(|(_, v)| v).collect()
}

fn rank_pr(p: &GithubPr) -> i32 {
    i32::from(p.state == PrState::Open)
}

fn better_pr(p: &GithubPr, held: Option<&GithubPr>) -> bool {
    match held {
        None => true,
        Some(h) => rank_pr(p) > rank_pr(h) || (rank_pr(p) == rank_pr(h) && p.at > h.at),
    }
}

/// SHIM: from prs.ts. `proofPr(github, t)`.
pub fn proof_pr<'a>(github: &'a GithubState, proof: Option<&[TaskProof]>) -> Option<&'a GithubPr> {
    for p in proof.unwrap_or(&[]).iter().rev() {
        for (_, repo, number) in pr_links(&p.url) {
            if let Some(pr) = github.prs.get(&pr_key(&repo, number)) {
                return Some(pr);
            }
        }
    }
    None
}

fn opened_after(pr: &GithubPr, id: i64, created_at: i64) -> bool {
    pr.seq > id && !pr.merged_at.is_some_and(|m| m < created_at)
}

/// SHIM: from prs.ts. `branchLinks(pr, prefix, t)`.
pub fn branch_links(pr: &GithubPr, prefix: Option<&str>, id: i64, created_at: i64) -> bool {
    task_of_branch(pr.branch.as_deref(), prefix) == Some(id) && opened_after(pr, id, created_at)
}

/// SHIM: from prs.ts. `prOfTask(github, prefix, t)`.
pub fn pr_of_task<'a>(
    github: &'a GithubState,
    prefix: Option<&str>,
    t: &Task,
) -> Option<&'a GithubPr> {
    let mut best: Option<&GithubPr> = None;
    for p in github.prs.values() {
        if branch_links(p, prefix, t.id, t.created_at) && better_pr(p, best) {
            best = Some(p);
        }
    }
    best.or_else(|| proof_pr(github, t.proof.as_deref()))
}

fn prefix_at(branch: &str, at: usize, prefix: &str) -> Option<i64> {
    let rest = &branch[at..];
    let mut bi = rest.chars();
    for pc in prefix.chars() {
        let bc = bi.next()?;
        if !(bc == pc
            || bc.to_lowercase().eq(pc.to_lowercase())
            || bc.to_uppercase().eq(pc.to_uppercase()))
        {
            return None;
        }
    }
    let tail = bi.as_str();
    let digits = tail.bytes().take_while(u8::is_ascii_digit).count();
    if digits == 0 || digits > 9 {
        return None;
    }
    let after = tail.as_bytes().get(digits);
    if after.is_none_or(|c| matches!(c, b'-' | b'_' | b'/' | b'.')) {
        tail[..digits].parse().ok()
    } else {
        None
    }
}

/// SHIM: from prs.ts. `taskOfBranch(branch, prefix)`:
/// `^(?:[\w.-]+\/)?PREFIX(\d{1,9})(?:$|[-_/.])`, case-insensitive.
pub fn task_of_branch(branch: Option<&str>, prefix: Option<&str>) -> Option<i64> {
    let branch = branch.filter(|b| !b.is_empty())?;
    let prefix = prefix.filter(|p| !p.is_empty())?;
    let bytes = branch.as_bytes();
    let lead = bytes
        .iter()
        .take_while(|c| word_byte(**c) || **c == b'.' || **c == b'-')
        .count();
    if lead > 0 && bytes.get(lead) == Some(&b'/') {
        if let Some(n) = prefix_at(branch, lead + 1, prefix) {
            return Some(n);
        }
    }
    prefix_at(branch, 0, prefix)
}

// ======================================================================
// SHIM: from state/specs.ts
// ======================================================================

const MAX_BACKS: usize = 20;
const MAX_EDITORS: usize = 40;
const MAX_COMMENTS: usize = 100;

fn changed_since_approval(spec: &Spec) -> bool {
    spec.approved
        .as_ref()
        .is_some_and(|a| unticked(&spec.text) != unticked(&a.text))
}

/// SHIM: from state/specs.ts. `specGate(specs, ask)`.
pub fn spec_gate(specs: &OMap<i64, Spec>, ask: Option<i64>) -> Option<String> {
    let Some(ask) = ask else {
        return Some("a task is a step of a spec: file it under the person's message whose approved spec it serves (--ask N)".to_owned());
    };
    let Some(spec) = specs.get(&ask) else {
        return Some(format!(
            "#{ask} has no spec yet: write one (kiwi spec write {ask} --file spec.md), and a person approves it before any task is filed"
        ));
    };
    if let Some(r) = &spec.result {
        return Some(format!(
            "#{ask}'s spec is {}: no new work goes under it",
            if r.verdict == crate::wire_tmp::SpecVerdict::Accepted {
                "accepted"
            } else {
                "dropped"
            }
        ));
    }
    if spec.approved.is_none() {
        return Some(format!(
            "#{ask}'s spec isn't approved yet: a person approves it, then its tasks are filed"
        ));
    }
    if changed_since_approval(spec) {
        return Some(format!(
            "#{ask}'s spec changed since it was approved: a person approves the change before new work goes under it"
        ));
    }
    None
}

/// SHIM: from state/specs.ts. `judgesSpec(members, head, name)`.
pub fn judges_spec(members: &OMap<String, Member>, head_by: &str, name: &str) -> bool {
    let Some(m) = members.get(name) else {
        return false;
    };
    if !m.active || !is_person(m) {
        return false;
    }
    m.owner || same_author(members.get(head_by), Some(m)) || answers_decisions(members, name)
}

const JUDGES: &str = "only the person who asked, the owner or a person who answers decisions approves a spec or judges what it delivered";

/// A spec event as `foldSpec` reads it.
pub struct SpecEv<'a> {
    pub op: &'a str,
    pub ask: i64,
    pub text: Option<&'a str>,
    pub v: Option<i64>,
    pub verdict: Option<&'a str>,
    pub note: Option<&'a str>,
}

fn slice_last<T: Clone>(v: Vec<T>, n: usize) -> Vec<T> {
    let cut = v.len().saturating_sub(n);
    v[cut..].to_vec()
}

/// SHIM: from state/specs.ts. `foldSpec(specs, askHeads, members, m, ev, at, lead)`.
#[allow(clippy::too_many_arguments)]
pub fn fold_spec(
    specs: &mut OMap<i64, Spec>,
    ask_heads: &OMap<i64, AskHead>,
    members: &OMap<String, Member>,
    seq: i64,
    from: &str,
    ev: &SpecEv,
    at: i64,
    lead: bool,
) -> Option<String> {
    let ask = ev.ask;
    let Some(head) = ask_heads.get(&ask).filter(|_| ask < seq) else {
        return Some(format!(
            "#{ask} isn't a person's message that a spec is written for"
        ));
    };
    let spec = specs.get(&ask).cloned();
    let judge = judges_spec(members, &head.by, from);
    if ev.op == "spec.delete" {
        if spec.is_none() {
            return Some(format!("#{ask} has no spec to delete"));
        }
        if !lead && !judge {
            return Some("only the lead, or a person who approves the spec, deletes it".to_owned());
        }
        specs.delete(&ask);
        return None;
    }
    if let Some(r) = spec.as_ref().and_then(|s| s.result.as_ref()) {
        return Some(format!(
            "#{ask}'s spec is {}, so it no longer changes",
            if r.verdict == crate::wire_tmp::SpecVerdict::Accepted {
                "accepted"
            } else {
                "dropped"
            }
        ));
    }
    let mark = SpecMark {
        seq,
        by: from.to_owned(),
        at,
    };
    if ev.op == "spec.set" {
        let text = ev.text.unwrap_or("").to_owned();
        if ev.v.is_some() && ev.v != spec.as_ref().map(|s| s.v) {
            return Some(format!(
                "#{ask}'s spec changed since that version: read it again, then change it"
            ));
        }
        let Some(spec) = spec else {
            specs.insert(
                ask,
                Spec {
                    ask,
                    text,
                    v: seq,
                    by: from.to_owned(),
                    at,
                    started: mark,
                    edits: 1,
                    editors: vec![from.to_owned()],
                    ready: None,
                    approved: None,
                    result: None,
                    backs: Vec::new(),
                    comments: None,
                    changes: None,
                    room: None,
                },
            );
            return None;
        };
        let editors = if spec.editors.iter().any(|e| e == from) {
            spec.editors.clone()
        } else {
            let mut e = spec.editors.clone();
            e.push(from.to_owned());
            slice_last(e, MAX_EDITORS)
        };
        let mut next = spec.clone();
        if let Some(a) = &spec.approved {
            if !changed_since_approval(&spec) && (lead || judge) {
                next.approved = Some(SpecApproved {
                    v: seq,
                    text: text.clone(),
                    ..a.clone()
                });
            }
            if unticked(&text) != unticked(&spec.text) {
                let mut c = spec.changes.clone().unwrap_or_default();
                c.push(seq);
                next.changes = Some(slice_last(c, MAX_BACKS));
            }
        }
        next.text = text;
        next.v = seq;
        next.by = from.to_owned();
        next.at = at;
        next.edits = spec.edits + 1;
        next.editors = editors;
        specs.insert(ask, next);
        return None;
    }
    let Some(spec) = spec else {
        return Some(format!("#{ask} has no spec yet"));
    };
    if ev.op == "spec.ready" {
        if !lead && !judge && !spec.editors.iter().any(|e| e == from) {
            return Some(
                "only who wrote the spec, the lead or a person who approves it marks it ready"
                    .to_owned(),
            );
        }
        if ev.v != Some(spec.v) {
            return Some(format!(
                "#{ask}'s spec changed since that version: read it again, then mark it ready"
            ));
        }
        let mut next = spec.clone();
        next.ready = Some(SpecReady {
            seq,
            by: from.to_owned(),
            at,
            v: spec.v,
        });
        specs.insert(ask, next);
        return None;
    }
    if ev.op == "spec.unready" {
        if !lead && !judge && !spec.editors.iter().any(|e| e == from) {
            return Some("only who wrote the spec, the lead or a person who approves it takes back its ready mark".to_owned());
        }
        if ev.v != Some(spec.v) {
            return Some(format!(
                "#{ask}'s spec changed since that version: read it again, then take back its ready mark"
            ));
        }
        if spec.ready.as_ref().map(|r| r.v) != Some(spec.v) {
            return Some(format!(
                "#{ask}'s spec isn't marked ready at this version, so there's no mark to take back"
            ));
        }
        let mut next = spec.clone();
        next.ready = None;
        specs.insert(ask, next);
        return None;
    }
    if ev.op == "spec.approve" {
        if !judge {
            return Some(JUDGES.to_owned());
        }
        if ev.v != Some(spec.v) {
            return Some(format!(
                "#{ask}'s spec changed since that version: read it again, then approve"
            ));
        }
        let mut next = spec.clone();
        next.approved = Some(SpecApproved {
            seq,
            by: from.to_owned(),
            at,
            v: spec.v,
            text: spec.text.clone(),
        });
        specs.insert(ask, next);
        return None;
    }
    let verdict = ev.verdict.unwrap_or("");
    if !judge {
        if !lead || verdict == "back" {
            return Some(JUDGES.to_owned());
        }
        if verdict == "accepted" && spec.approved.is_none() {
            return Some(format!(
                "#{ask}'s spec isn't approved: a person approves it before the lead closes it"
            ));
        }
        if verdict == "accepted" && !done_when(&spec.text).iter().all(|b| b.1) {
            return Some(format!(
                "#{ask}'s spec has boxes left to tick under Done when: the lead closes it once every one is ticked"
            ));
        }
    }
    if verdict == "back" {
        if spec.approved.is_none() {
            return Some(format!(
                "#{ask}'s spec isn't approved, so nothing was delivered to send back"
            ));
        }
        let mut next = spec.clone();
        let mut backs = spec.backs.clone();
        backs.push(SpecBack {
            seq,
            by: from.to_owned(),
            at,
            note: ev.note.unwrap_or("").to_owned(),
        });
        next.backs = slice_last(backs, MAX_BACKS);
        specs.insert(ask, next);
        return None;
    }
    let mut next = spec.clone();
    next.result = Some(SpecResult {
        seq,
        by: from.to_owned(),
        at,
        verdict: serde_json::from_value(Value::String(verdict.to_owned()))
            .unwrap_or(crate::wire_tmp::SpecVerdict::Dropped),
        note: ev.note.filter(|n| !n.is_empty()).map(str::to_owned),
        auto: false,
    });
    specs.insert(ask, next);
    None
}

/// SHIM: from state/specs.ts. `commentedSpec(specs, seq)`.
pub fn commented_spec(specs: &OMap<i64, Spec>, seq: i64) -> Option<i64> {
    if specs.get(&seq).is_some_and(|s| s.result.is_none()) {
        return Some(seq);
    }
    specs
        .values()
        .find(|s| s.result.is_none() && s.comments.iter().flatten().any(|c| c.seq == seq))
        .map(|s| s.ask)
}

/// SHIM: from state/specs.ts. `noteSpecComment(specs, parent, root, m)`.
pub fn note_spec_comment(
    specs: &mut OMap<i64, Spec>,
    parent: Option<i64>,
    root: i64,
    seq: i64,
    from: &str,
) {
    let Some(parent) = parent else { return };
    let ask = commented_spec(specs, parent).or_else(|| {
        if root < seq {
            commented_spec(specs, root)
        } else {
            None
        }
    });
    let Some(spec) = ask.and_then(|a| specs.get_mut(&a)) else {
        return;
    };
    let mut comments = spec.comments.clone().unwrap_or_default();
    comments.push(SpecComment {
        seq,
        by: from.to_owned(),
    });
    spec.comments = Some(slice_last(comments, MAX_COMMENTS));
}

/// SHIM: from state/specs.ts. `closesOnItsOwn(state, spec)`.
pub fn closes_on_its_own(tasks: &OMap<i64, Task>, spec: &Spec) -> bool {
    spec.result.is_none()
        && !done_when(&spec.text).is_empty()
        && spec_stage(tasks, spec) == "delivered"
}

/// SHIM: from state/specs.ts. `cancelledWithSpec(state, ask)`: the task ids.
pub fn cancelled_with_spec(tasks: &OMap<i64, Task>, ask: i64) -> Vec<i64> {
    spec_tasks(tasks, ask)
        .into_iter()
        .filter(|id| {
            let t = &tasks[id];
            t.state != TaskState::Done && !t.archived.unwrap_or(false)
        })
        .collect()
}

/// SHIM: from state/specs.ts. `specTitleOf(text)`.
pub fn spec_title_of(text: &str) -> Option<String> {
    let line = text.split('\n').find(|l| {
        let Some(rest) = l.strip_prefix('#') else {
            return false;
        };
        let after = rest.trim_start_matches(js::is_space);
        after.len() < rest.len() && !after.is_empty()
    })?;
    let rest = &line[1..];
    Some(js::trim(rest.trim_start_matches(js::is_space)).to_owned())
}

/// SHIM: from state/specs.ts. `specTitle(spec, head)`.
pub fn spec_title(spec: &Spec, head: Option<&AskHead>) -> String {
    if let Some(t) = spec_title_of(&spec.text) {
        return t;
    }
    if let Some(goal) = head.and_then(|h| h.goal.clone()) {
        return goal;
    }
    match head.map(|h| h.words.as_str()).filter(|w| !w.is_empty()) {
        Some(w) => w.to_owned(),
        None => format!("#{}", spec.ask),
    }
}

/// `BOX_RE`: `^(\s*[-*+]\s+)\[([ xX])\]\s+(.*)$` on one line: (lead, mark, rest).
fn box_of(line: &str) -> Option<(&str, char, &str)> {
    let ws = line.len() - line.trim_start_matches(js::is_space).len();
    let after = &line[ws..];
    let bullet = after
        .chars()
        .next()
        .filter(|c| matches!(c, '-' | '*' | '+'))?;
    let after_bullet = &after[bullet.len_utf8()..];
    let gap = after_bullet.len() - after_bullet.trim_start_matches(js::is_space).len();
    if gap == 0 {
        return None;
    }
    let lead_len = ws + 1 + gap;
    let rest = &line[lead_len..];
    let b = rest.as_bytes();
    if b.len() < 3 || b[0] != b'[' || !matches!(b[1], b' ' | b'x' | b'X') || b[2] != b']' {
        return None;
    }
    let tail = &rest[3..];
    let gap2 = tail.len() - tail.trim_start_matches(js::is_space).len();
    if gap2 == 0 {
        return None;
    }
    // `(.*)$` can't cross a line break; `.` stops at \r,  ,   too.
    let text = &tail[gap2..];
    if text.contains(['\r', '\u{2028}', '\u{2029}']) {
        return None;
    }
    Some((&line[..lead_len], b[1] as char, text))
}

fn unticked(text: &str) -> String {
    let lines: Vec<String> = text
        .split('\n')
        .map(|l| {
            let replaced = match box_of(l) {
                Some((lead, _, rest)) => format!("{lead}[ ] {rest}"),
                None => l.to_owned(),
            };
            js::trim_end(&replaced).to_owned()
        })
        .collect();
    js::trim(&lines.join("\n")).to_owned()
}

/// SHIM: from state/specs.ts. `doneWhen(text)`: (text, done).
pub fn done_when(text: &str) -> Vec<(String, bool)> {
    let mut under = false;
    let mut all: Vec<(String, bool, bool)> = Vec::new();
    for line in text.split('\n') {
        let hashes = line.bytes().take_while(|c| *c == b'#').count();
        if (1..=6).contains(&hashes) && line[hashes..].starts_with(|c: char| js::is_space(c)) {
            let words = line[hashes..].trim_start_matches(js::is_space);
            let lowered = words.to_ascii_lowercase();
            under = lowered.starts_with("done")
                && !lowered[4..]
                    .chars()
                    .next()
                    .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
            continue;
        }
        if let Some((_, mark, rest)) = box_of(line) {
            all.push((js::trim(rest).to_owned(), mark != ' ', under));
        }
    }
    let any_under = all.iter().any(|b| b.2);
    all.into_iter()
        .filter(|b| !any_under || b.2)
        .map(|(t, d, _)| (t, d))
        .collect()
}

/// SHIM: from state/specs.ts. `specTasks(state, ask)`: ids, sorted.
pub fn spec_tasks(tasks: &OMap<i64, Task>, ask: i64) -> Vec<i64> {
    let mut ids: Vec<i64> = tasks
        .values()
        .filter(|t| t.ask == Some(ask))
        .map(|t| t.id)
        .collect();
    ids.sort_unstable();
    ids
}

/// SHIM: from state/specs.ts. `specStage(state, spec)`.
pub fn spec_stage(tasks: &OMap<i64, Task>, spec: &Spec) -> &'static str {
    if let Some(r) = &spec.result {
        return if r.verdict == crate::wire_tmp::SpecVerdict::Accepted {
            "accepted"
        } else {
            "dropped"
        };
    }
    if spec.approved.is_none() {
        return "draft";
    }
    let work: Vec<&Task> = spec_tasks(tasks, spec.ask)
        .iter()
        .map(|id| &tasks[id])
        .filter(|t| !t.cancelled.unwrap_or(false))
        .collect();
    let working = |t: &Task| {
        t.state != TaskState::Done && !t.archived.unwrap_or(false) && !t.cancelled.unwrap_or(false)
    };
    if work.iter().any(|t| working(t)) {
        return "working";
    }
    let back = spec.backs.last().map_or(0, |b| b.seq);
    let closed = work
        .iter()
        .map(|t| t.closed_seq.unwrap_or(0))
        .fold(0, i64::max);
    if !work.is_empty() && closed > back && done_when(&spec.text).iter().all(|b| b.1) {
        "delivered"
    } else {
        "queued"
    }
}

// ======================================================================
// SHIM: from state/asks.ts
// ======================================================================

const ASK_WORDS_MAX: usize = 200;

/// SHIM: from state/asks.ts. `askHeadOf(m, at)`.
pub fn ask_head_of(seq: i64, from: &str, body: &str, at: i64) -> AskHead {
    AskHead {
        id: seq,
        by: from.to_owned(),
        words: js::slice_to(js::trim(body), ASK_WORDS_MAX).to_owned(),
        at,
        goal: None,
        goal_by: None,
    }
}

/// What `askOfMessage` and `fileTask` look things up in.
pub struct AskLookup<'a> {
    pub ask_heads: &'a OMap<i64, AskHead>,
    pub thread_of: &'a OMap<i64, i64>,
    pub place_of: &'a OMap<i64, Place>,
    pub tasks: &'a OMap<i64, Task>,
    pub specs: &'a OMap<i64, Spec>,
}

/// SHIM: from state/asks.ts. `askOfMessage(look, seq)`.
pub fn ask_of_message(look: &AskLookup, seq: i64) -> Option<i64> {
    if let Some(spec) = commented_spec(look.specs, seq) {
        return Some(spec);
    }
    let root = look.thread_of.get(&seq).copied().unwrap_or(seq);
    let said: Vec<i64> = if root == seq {
        vec![seq]
    } else {
        vec![seq, root]
    };
    for s in said {
        if let Some(Place::Task { task }) = look.place_of.get(&s) {
            if let Some(held) = look.tasks.get(task).and_then(|t| t.ask) {
                return Some(held);
            }
        }
    }
    if look.ask_heads.contains_key(&root) {
        return Some(root);
    }
    look.ask_heads.contains_key(&seq).then_some(seq)
}

/// SHIM: from state/asks.ts. `fileTask(look, task, re, byPerson, at)`: the ask it files under,
/// and the head to add (`look.askHeads.set`) when it starts one.
pub fn file_task(
    look: &AskLookup,
    task: &Task,
    re: Option<i64>,
    by_person: bool,
    at: i64,
) -> (Option<i64>, Option<AskHead>) {
    if let Some(r) = re {
        if let Some(a) = ask_of_message(look, r) {
            return (Some(a), None);
        }
    }
    if let Some(a) = task
        .from
        .and_then(|f| look.tasks.get(&f))
        .and_then(|t| t.ask)
    {
        return (Some(a), None);
    }
    if !by_person && task.issue.is_none() {
        return (None, None);
    }
    (
        Some(task.id),
        Some(AskHead {
            id: task.id,
            by: task.created_by.clone(),
            words: js::slice_to(&task.title, ASK_WORDS_MAX).to_owned(),
            at,
            goal: None,
            goal_by: None,
        }),
    )
}

/// SHIM: from state/asks.ts. `readHandedOver(body)`: only who handed it (`.from`), which is all the fold reads.
pub fn read_handed_over_from(body: &str) -> Option<String> {
    let cut = body.rfind("\n\n")?;
    let tail = &body[cut + 2..];
    let last = tail.split('\n').next_back().unwrap_or("");
    let rest = last.strip_prefix("Handed to you, the Lead: ")?;
    // `(.+) doesn't ask people\. ` with a greedy `.+`: the last such marker on the line.
    let marker = " doesn't ask people. ";
    let at = rest.rfind(marker)?;
    let from = &rest[..at];
    if from.is_empty() || from.contains(['\r', '\u{2028}', '\u{2029}']) {
        return None;
    }
    Some(from.to_owned())
}

// ======================================================================
// SHIM: from state/compact.ts
// ======================================================================

fn named_ids(summary: &str, lead: char) -> HashSet<i64> {
    // `\bT(\d+)\b` or `#(\d+)\b`.
    let chars: Vec<char> = summary.chars().collect();
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let mut out = HashSet::new();
    for i in 0..chars.len() {
        if chars[i] != lead {
            continue;
        }
        if lead == 'T' && i > 0 && word(chars[i - 1]) {
            continue;
        }
        let mut j = i + 1;
        while j < chars.len() && chars[j].is_ascii_digit() {
            j += 1;
        }
        if j == i + 1 || (j < chars.len() && word(chars[j])) {
            continue;
        }
        let digits: String = chars[i + 1..j].iter().collect();
        if let Ok(n) = digits.parse::<f64>() {
            out.insert(n as i64);
        }
    }
    out
}

/// SHIM: from state/compact.ts. `unnamedTasks(summary, tasks, open)`.
pub fn unnamed_tasks<'a>(
    summary: &str,
    tasks: impl Iterator<Item = &'a Task>,
    open: &[TaskState],
) -> Vec<i64> {
    let named = named_ids(summary, 'T');
    tasks
        .filter(|t| {
            open.contains(&t.state) && !t.archived.unwrap_or(false) && !named.contains(&t.id)
        })
        .map(|t| t.id)
        .collect()
}

/// SHIM: from state/compact.ts. `unnamedAsks(summary, asks)`.
pub fn unnamed_asks(summary: &str, asks: impl Iterator<Item = i64>) -> Vec<i64> {
    let named = named_ids(summary, '#');
    asks.filter(|s| !named.contains(s)).collect()
}

/// SHIM: from state/compact.ts.
pub const COMPACT_OPEN: [TaskState; 3] = [TaskState::Todo, TaskState::Doing, TaskState::Review];

// ======================================================================
// SHIM: from state/lead.ts
// ======================================================================

const LEAD_PREFIX: &str = "lead checkpoint/";

/// SHIM: from state/lead.ts. `handoverCheckpointRefusal(text, tasks, openAsks, open)`.
pub fn handover_checkpoint_refusal<'a>(
    text: Option<&str>,
    tasks: impl Iterator<Item = &'a Task>,
    open_asks: impl Iterator<Item = i64>,
) -> Option<String> {
    let Some(text) = text.filter(|t| !js::trim(t).is_empty()) else {
        return Some("the lead on duty hands over with a checkpoint: where the channel stands (kiwi lead hand NAME --file checkpoint.md)".to_owned());
    };
    let n = js::len(text);
    if n > crate::wire_tmp::CHECKPOINT_MAX_LENGTH {
        return Some(format!(
            "a handover checkpoint holds at most {} characters; this one has {n}",
            crate::wire_tmp::CHECKPOINT_MAX_LENGTH
        ));
    }
    let mut left: Vec<String> = unnamed_tasks(text, tasks, &COMPACT_OPEN)
        .into_iter()
        .map(|id| format!("T{id}"))
        .collect();
    left.extend(
        unnamed_asks(text, open_asks)
            .into_iter()
            .map(|s| format!("#{s}")),
    );
    (!left.is_empty()).then(|| {
        format!(
            "a handover checkpoint names everything still open, each task (T7) and question (#123) by its id; this one leaves out {}",
            left.join(", ")
        )
    })
}

/// SHIM: from state/lead.ts. `leadCheckpointKey(name)`.
pub fn lead_checkpoint_key(name: &str) -> String {
    format!("{LEAD_PREFIX}{name}")
}

/// SHIM: from state/lead.ts. `leadCheckpointKeyRefusal(key, from, ttl)`.
pub fn lead_checkpoint_key_refusal(key: &str, from: &str, ttl: bool) -> Option<String> {
    let rest = key.strip_prefix(LEAD_PREFIX)?;
    if key != lead_checkpoint_key(from) {
        return Some(format!(
            "only {} writes {key}",
            if rest.is_empty() { "nobody" } else { rest }
        ));
    }
    ttl.then(|| "a lead checkpoint never expires".to_owned())
}

// ======================================================================
// SHIM: from state/duty-notes.ts
// ======================================================================

/// SHIM: from state/duty-notes.ts.
pub const DUTY_SAID_MAX: usize = 160;

fn ticked_boxes(text: &str) -> HashSet<String> {
    text.split('\n')
        .filter_map(|line| {
            let t = line.trim_start_matches(js::is_space);
            let rest = t.strip_prefix("- [")?;
            let rest = rest.strip_prefix(['x', 'X'])?;
            let rest = rest.strip_prefix(']')?;
            Some(js::trim(rest.trim_start_matches(js::is_space)).to_owned())
        })
        .collect()
}

/// SHIM: from state/duty-notes.ts. `newlyTicked(before, after)`.
pub fn newly_ticked(before: &str, after: &str) -> i64 {
    let was = ticked_boxes(before);
    // A Set keeps one of each box, as `tickedBoxes` does.
    ticked_boxes(after)
        .iter()
        .filter(|b| !was.contains(*b))
        .count() as i64
}

/// SHIM: from state/duty-notes.ts. `keptOffDuty(left, notes)`.
pub fn kept_off_duty(left: &OMap<String, i64>, notes: &[DutyNote]) -> Option<OffDuty> {
    if left.is_empty() {
        return None;
    }
    let floor = left.values().copied().min().unwrap_or(0);
    Some(OffDuty {
        left: left.iter().map(|(k, v)| (k.clone(), *v)).collect(),
        notes: notes
            .iter()
            .filter(|n| duty_note_seq(n) > floor)
            .cloned()
            .collect(),
    })
}

pub fn duty_note_seq(n: &DutyNote) -> i64 {
    match n {
        DutyNote::Answer { seq, .. }
        | DutyNote::Hold { seq, .. }
        | DutyNote::Unhold { seq, .. }
        | DutyNote::Ticked { seq, .. }
        | DutyNote::Closed { seq, .. } => *seq,
    }
}

// ======================================================================
// SHIM: from state/authors.ts
// ======================================================================

/// SHIM: from state/authors.ts. `packAuthors(by)`.
pub fn pack_authors(by: &OMap<i64, String>) -> Authors {
    let mut seqs: Vec<i64> = by.keys().copied().collect();
    seqs.sort_unstable();
    let mut names: Vec<String> = Vec::new();
    let mut index: HashMap<String, i64> = HashMap::new();
    let mut runs: Vec<i64> = Vec::new();
    let mut end = 0;
    let mut i = 0;
    while i < seqs.len() {
        let who = &by[&seqs[i]];
        let mut j = i;
        while j + 1 < seqs.len() && seqs[j + 1] == seqs[j] + 1 && &by[&seqs[j + 1]] == who {
            j += 1;
        }
        let at = *index.entry(who.clone()).or_insert_with(|| {
            names.push(who.clone());
            names.len() as i64 - 1
        });
        runs.push(seqs[i] - end);
        runs.push((j - i + 1) as i64);
        runs.push(at);
        end = seqs[j];
        i = j + 1;
    }
    Authors { names, runs }
}

/// SHIM: from state/authors.ts. `unpackAuthors(a)`.
pub fn unpack_authors(a: Option<&Value>) -> Option<Vec<(i64, String)>> {
    let a = a?.as_object()?;
    let names = a.get("names")?.as_array()?;
    let runs = a.get("runs")?.as_array()?;
    if !names.iter().all(Value::is_string) || runs.len() % 3 != 0 {
        return None;
    }
    let names: Vec<&str> = names.iter().filter_map(Value::as_str).collect();
    let mut out = Vec::new();
    let mut end = 0i64;
    for c in runs.chunks(3) {
        let (Some(gap), Some(len), Some(at)) = (c[0].as_i64(), c[1].as_i64(), c[2].as_i64()) else {
            return None;
        };
        if gap < 1 || len < 1 || at < 0 || at as usize >= names.len() {
            return None;
        }
        let start = end + gap;
        for s in start..start + len {
            out.push((s, names[at as usize].to_owned()));
        }
        end = start + len - 1;
    }
    Some(out)
}

// ======================================================================
// SHIM: from state/places.ts
// ======================================================================

/// SHIM: from state/places.ts. `placeKey(p)`.
pub fn place_key(p: &Place) -> String {
    match p {
        Place::Main => "main".to_owned(),
        Place::Task { task } => format!("task:{task}"),
        Place::Dm { with } => format!("dm:{}~{}", with[0], with[1]),
    }
}

/// SHIM: from state/places.ts. `dmPlace(a, b)`.
pub fn dm_place(a: &str, b: &str) -> Place {
    if a < b {
        Place::Dm {
            with: [a.to_owned(), b.to_owned()],
        }
    } else {
        Place::Dm {
            with: [b.to_owned(), a.to_owned()],
        }
    }
}

/// SHIM: from state/places.ts. `summarize(placeOf, tasks, trust, before)`.
pub fn summarize(
    place_of: &OMap<i64, Place>,
    tasks: &OMap<i64, Task>,
    trust: &OMap<i64, Trust>,
    before: &[(Place, i64, i64)],
) -> OMap<String, PlaceSummary> {
    let mut found: OMap<String, PlaceSummary> = OMap::new();
    let mut add = |place: &Place, count: i64, last: i64| {
        let real = match place {
            Place::Task { task } if !tasks.contains_key(task) => Place::Main,
            p => p.clone(),
        };
        let key = match &real {
            Place::Task { task } => format!("#{task}"),
            p => place_key(p),
        };
        if let Some(s) = found.get_mut(&key) {
            s.count += count;
            s.last = s.last.max(last);
        } else {
            let done = matches!(&real, Place::Task { task } if tasks.get(task).is_some_and(|t| t.state == TaskState::Done));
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
    for (seq, place) in place_of.iter() {
        if !crate::wire_tmp::ignored(trust.get(seq).copied()) {
            add(place, 1, *seq);
        }
    }
    let mut out = OMap::new();
    for s in found.into_iter().map(|(_, s)| s) {
        out.insert(place_key(&s.place), s);
    }
    out
}

// ======================================================================
// SHIM: from state/rooms.ts
// ======================================================================

/// SHIM: from state/rooms.ts. `roomName(name)`.
pub fn room_name(name: Option<&str>) -> String {
    inline_text(name, MAX_ROOM_NAME)
}

/// SHIM: from state/rooms.ts. `specRoomId(ask)`.
pub fn spec_room_id(ask: i64) -> String {
    format!("spec:{ask}")
}

/// SHIM: from state/rooms.ts. `specRoom(rooms, spec, head, by, at)`.
pub fn spec_room(
    rooms: &OMap<String, Room>,
    spec: &Spec,
    head: Option<&AskHead>,
    by: &str,
    at: i64,
) -> Room {
    let id = spec_room_id(spec.ask);
    let lowered = js::lower(&spec_title(spec, head));
    let mut dashed = String::new();
    let mut run = false;
    for c in lowered.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            dashed.push(c);
            run = false;
        } else if !run {
            dashed.push('-');
            run = true;
        }
    }
    let trimmed = dashed.trim_matches('-');
    let cut = js::slice_to(trimmed, MAX_ROOM_NAME).trim_end_matches('-');
    let slug = if cut.is_empty() {
        format!("spec-{}", spec.ask)
    } else {
        cut.to_owned()
    };
    let taken = |name: &str| {
        rooms
            .values()
            .any(|r| r.members.is_none() && js::lower(&r.name) == name)
    };
    let tail = format!("-{}", spec.ask);
    let name = if taken(&slug) {
        format!(
            "{}{tail}",
            js::slice_to(&slug, MAX_ROOM_NAME - tail.len()).trim_end_matches('-')
        )
    } else {
        slug
    };
    Room {
        id,
        name,
        created_by: Some(by.to_owned()),
        at,
        posters: None,
        members: None,
        dm: false,
        self_: false,
        spec: Some(spec.ask),
        forked_from: None,
    }
}

// ======================================================================
// SHIM: from state/repos.ts
// ======================================================================

/// SHIM: from state/repos.ts. `reposOf(list)`.
pub fn repos_of(list: &[Value]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for r in list {
        let Some(r) = r.as_str() else { continue };
        let t = js::trim(r);
        if !repo_re(t) || seen.contains(&js::lower(t)) {
            continue;
        }
        seen.insert(js::lower(t));
        out.push(t.to_owned());
    }
    out.truncate(MAX_REPOS);
    out
}

// ======================================================================
// SHIM: from needs.ts
// ======================================================================

/// SHIM: from needs.ts. `cleanNeeds(given)` for a list (a string splits on spaces and commas).
pub fn clean_needs(given: &Value) -> Vec<String> {
    let words: Vec<String> = match given {
        Value::String(s) => s
            .split(|c: char| js::is_space(c) || c == ',')
            .map(str::to_owned)
            .collect(),
        Value::Array(a) => a.iter().map(js_string).collect(),
        _ => Vec::new(),
    };
    let mut out: Vec<String> = Vec::new();
    for w in words {
        let w = js::lower(js::trim(&w));
        if !w.is_empty() && js::len(&w) <= 40 && !out.contains(&w) {
            out.push(w);
        }
    }
    out
}

/// `String(x)` for a JSON value.
pub fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => "null".to_owned(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::Array(a) => a
            .iter()
            .map(|x| match x {
                Value::Null => String::new(),
                other => js_string(other),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_owned(),
    }
}

// ======================================================================
// SHIM: from state/checkpoint-asks.ts
// ======================================================================

const CHECKPOINT_ASKS_KEPT: usize = 20;

fn owes_checkpoints(m: &Member) -> bool {
    !is_person(m) && m.kind != Some(MemberKind::Computer)
}

/// SHIM: from state/checkpoint-asks.ts. `checkpointAskRefusal(c, m, ev, member)`; `trusted` is
/// `member.owner || c.trusted(m.pk, member)` worked out by the caller.
#[allow(clippy::too_many_arguments)]
pub fn checkpoint_ask_refusal(
    members: &OMap<String, Member>,
    daily: Option<&CheckpointDaily>,
    kept: &[CheckpointAsk],
    rts: Option<i64>,
    rocc: Option<&str>,
    asks: &[crate::wire_tmp::CheckpointOwed],
    unreachable: &[String],
    occurrence: Option<&str>,
    trusted: bool,
) -> Option<String> {
    for name in asks.iter().map(|a| &a.agent).chain(unreachable) {
        let named = members.get(name).filter(|m| m.active);
        let Some(named) = named else {
            return Some(format!("no member named {name}"));
        };
        if !owes_checkpoints(named) {
            return Some(format!(
                "{name} isn't an agent: only agents are asked for checkpoints"
            ));
        }
    }
    if let Some(occurrence) = occurrence {
        let Some(daily) = daily else {
            return Some("this channel has no daily checkpoint time".to_owned());
        };
        if rocc != Some(occurrence) {
            return Some(format!(
                "the relay didn't take this message as the daily checkpoint request for {occurrence}"
            ));
        }
        if !rts.is_some_and(|r| crate::checkpoint_schedule::within_window(daily, occurrence, r)) {
            return Some(format!(
                "the daily checkpoint request for {occurrence} came outside its time"
            ));
        }
        if kept
            .iter()
            .any(|a| a.occurrence.as_deref() == Some(occurrence))
        {
            return Some(format!(
                "the daily checkpoint request for {occurrence} was already made"
            ));
        }
        return None;
    }
    if trusted {
        return None;
    }
    Some("only the owner or a person they trust asks every agent for its checkpoints".to_owned())
}

/// SHIM: from state/checkpoint-asks.ts. `keepAsk(kept, ask)`.
pub fn keep_ask(kept: &[CheckpointAsk], ask: CheckpointAsk) -> Vec<CheckpointAsk> {
    let mut all = kept.to_vec();
    all.push(ask);
    let cut = all.len().saturating_sub(CHECKPOINT_ASKS_KEPT);
    all.split_off(cut)
}

// ======================================================================
// SHIM: from permission.ts
// ======================================================================

/// SHIM: from permission.ts. `answersAsHuman(state, agent, name)`.
pub fn answers_as_human(members: &OMap<String, Member>, agent: &str, name: &str) -> bool {
    let Some(human) = human_of(members, agent) else {
        return false;
    };
    if name == human {
        return true;
    }
    let (Some(seat), Some(their)) = (members.get(name), members.get(&human)) else {
        return false;
    };
    if !seat.active || !is_person(seat) {
        return false;
    }
    let seats: Vec<&Member> = members.values().collect();
    let person = person_of(their, &seats);
    person.starts_with("person:") && person_of(seat, &seats) == person
}

/// Whether a permission answer allows or denies.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PermissionAnswer {
    Allow,
    Deny,
}

fn rest_str<'a>(m: &'a Message, k: &str) -> Option<&'a str> {
    m.rest.get(k).and_then(Value::as_str)
}

/// SHIM: from permission.ts. `permissionAnswer(ask, reply, state)`. `by_seq_is_reply` is
/// `state.bySeq.get(reply.seq) === reply`, which the caller knows.
pub fn permission_answer(
    ask: &Message,
    reply: &Message,
    trust: &OMap<i64, Trust>,
    members: &OMap<String, Member>,
    by_seq_is_reply: bool,
) -> Option<PermissionAnswer> {
    let shown = ask.rest.get("permission").filter(|p| truthy(Some(p)))?;
    if ask.esc != Some(true) || trust.get(&ask.seq) != Some(&Trust::Verified) {
        return None;
    }
    let perm = reply.rest.get("perm").filter(|p| truthy(Some(p)))?;
    let sig = rest_str(ask, "sig").filter(|s| !s.is_empty());
    let field = |k: &str| perm.get(k).and_then(Value::as_str);
    if !by_seq_is_reply
        || sig.is_none()
        || field("ask") != Some(ask.id.as_str())
        || field("by") != Some(ask.from.as_str())
        || field("of") != sig
        || !reply.re.as_ref().is_some_and(|r| r.contains(&ask.seq))
        || reply.seq <= ask.seq
        || reply.from == ask.from
        || reply.kind == "event"
    {
        return None;
    }
    let expires = shown.get("expiresAt").and_then(Value::as_f64);
    let latest = reply.ts.max(reply.rts.unwrap_or(reply.ts)) as f64;
    if trust.get(&reply.seq) != Some(&Trust::Verified)
        || !ask.to.as_ref().is_some_and(|t| t.contains(&reply.from))
        || expires.is_none_or(|e| latest > e)
    {
        return None;
    }
    let replier = members.get(&reply.from)?;
    if !is_person(replier) {
        return None;
    }
    let as_human = answers_as_human(members, &ask.from, &reply.from);
    if truthy(perm.get("allow")) {
        return (truthy(shown.get("canAllow")) && as_human).then_some(PermissionAnswer::Allow);
    }
    (as_human || Some(reply.from.as_str()) == owner_of(members).as_deref())
        .then_some(PermissionAnswer::Deny)
}

// ======================================================================
// SHIM: from state/leases.ts
// ======================================================================

/// SHIM: from state/leases.ts.
pub const LEASE_WAIT_MS: i64 = 2 * 3_600_000;

/// SHIM: from state/leases.ts. `LeftLine`: (who left the line, when).
pub type LeftLine<'a> = &'a mut dyn FnMut(&LeaseWaiter, i64);

fn expire(queue: Vec<LeaseWaiter>, at: i64, left: &mut Option<LeftLine>) -> Vec<LeaseWaiter> {
    let (kept, gone): (Vec<LeaseWaiter>, Vec<LeaseWaiter>) = queue
        .into_iter()
        .partition(|q| q.joined + LEASE_WAIT_MS > at);
    if let Some(l) = left {
        for q in &gone {
            l(q, q.joined + LEASE_WAIT_MS);
        }
    }
    kept
}

/// SHIM: from state/leases.ts. `settle(lease, t, left)`.
pub fn settle(lease: &mut Lease, t: i64, mut left: Option<LeftLine>) {
    while lease.holder.is_some() && lease.until <= t {
        let ended = lease.until;
        lease.queue = expire(std::mem::take(&mut lease.queue), ended, &mut left);
        if lease.queue.is_empty() {
            lease.holder = None;
            lease.note = None;
            break;
        }
        let next = lease.queue.remove(0);
        if let Some(l) = &mut left {
            l(&next, ended);
        }
        lease.holder = Some(next.name.clone());
        lease.note = next.note.clone();
        lease.since = ended;
        lease.until = ended + next.ttl;
    }
    lease.queue = expire(std::mem::take(&mut lease.queue), t, &mut left);
}

/// SHIM: from state/leases.ts. `take(lease, who, ttl, at, note, task, left)`.
#[allow(clippy::too_many_arguments)]
pub fn take(
    lease: &mut Lease,
    who: &str,
    ttl: i64,
    at: i64,
    note: Option<&str>,
    task: Option<i64>,
    left: LeftLine,
) {
    settle(lease, at, Some(&mut *left));
    let queued = lease.queue.iter().position(|q| q.name == who);
    if lease.holder.is_none() || lease.holder.as_deref() == Some(who) {
        if lease.holder.as_deref() != Some(who) {
            lease.since = at;
        }
        lease.holder = Some(who.to_owned());
        lease.until = at + ttl;
        lease.note = note.map(str::to_owned);
        if let Some(i) = queued {
            left(&lease.queue[i], at);
        }
        lease.queue.retain(|q| q.name != who);
        return;
    }
    let Some(i) = queued else {
        lease.queue.push(LeaseWaiter {
            name: who.to_owned(),
            ttl,
            joined: at,
            note: note.map(str::to_owned),
            task,
        });
        return;
    };
    if let Some(t) = lease.queue[i].task {
        if Some(t) != task {
            let copy = lease.queue[i].clone();
            left(&copy, at);
        }
    }
    let q = &mut lease.queue[i];
    q.ttl = ttl;
    if let Some(n) = note {
        q.note = Some(n.to_owned());
    }
    q.task = task;
}

/// SHIM: from state/leases.ts. `free(lease, who, at, breaking, left)`.
pub fn free(lease: &mut Lease, who: &str, at: i64, breaking: bool, left: LeftLine) -> bool {
    settle(lease, at, Some(&mut *left));
    if lease.holder.is_some() && (lease.holder.as_deref() == Some(who) || breaking) {
        lease.until = at;
        settle(lease, at, Some(&mut *left));
        return true;
    }
    let Some(i) = lease.queue.iter().position(|q| q.name == who) else {
        return false;
    };
    left(&lease.queue[i], at);
    lease.queue.remove(i);
    true
}

/// SHIM: from state/leases.ts. `leftAt(lease, who, now)`.
pub fn left_at(lease: &Lease, who: &str, now: i64) -> Option<i64> {
    let mut copy = lease.clone();
    let mut found = None;
    let mut cb = |q: &LeaseWaiter, at: i64| {
        if q.name == who {
            found = Some(at);
        }
    };
    settle(&mut copy, now, Some(&mut cb));
    found
}

// ======================================================================
// SHIM: from state/clocks.ts
// ======================================================================

/// SHIM: from state/clocks.ts.
pub const QUIET_MS: i64 = crate::wire_tmp::QUIET_MINUTES * 60_000;
/// SHIM: from state/clocks.ts.
pub const QUEUE_MS: i64 = 24 * 60 * 60_000;
/// SHIM: from state/clocks.ts.
pub const UNREAD_MS: i64 = 5 * 60_000;

/// SHIM: from state/clocks.ts. What a task's clock reads: `Pick<ChannelState, "tasks" | "openAsks" |
/// "github" | "branchPrefix" | "quietMs" | "members" | "leases">`. `open_asks` holds the open
/// asks' (seq, holds).
pub struct ClockView<'a> {
    pub tasks: &'a OMap<i64, Task>,
    pub open_asks: Vec<(i64, &'a [i64])>,
    pub github: &'a GithubState,
    pub branch_prefix: Option<&'a str>,
    pub quiet_ms: i64,
    pub members: &'a OMap<String, Member>,
    pub leases: &'a OMap<String, Lease>,
}

const WAITING: &str = "~waiting|";
const CLOCK_LEAD: &str = "@lead";

struct Party {
    key: String,
    mover: String,
}

fn none_party() -> Party {
    Party {
        key: "~none".to_owned(),
        mover: String::new(),
    }
}

fn lead_party(mv: &str) -> Party {
    Party {
        key: format!("{CLOCK_LEAD}|{mv}"),
        mover: CLOCK_LEAD.to_owned(),
    }
}

fn member_party(name: &str, mv: &str, more: &str) -> Party {
    Party {
        key: format!("{name}|{mv}|{more}"),
        mover: name.to_owned(),
    }
}

/// SHIM: from state/clocks.ts. `queuedKey(key)`.
pub fn queued_key(key: &str) -> bool {
    key.starts_with(WAITING)
}

/// SHIM: from state/clocks.ts. `memberKey(key)`.
pub fn member_key(key: &str) -> bool {
    !key.starts_with('~') && !key.starts_with('?')
}

/// SHIM: from state/clocks.ts. `partyOfKey(key)`.
pub fn party_of_key(key: &str) -> String {
    if queued_key(key) {
        key[WAITING.len()..].to_owned()
    } else if key.starts_with('~') {
        String::new()
    } else {
        key.split('|').next().unwrap_or("").to_owned()
    }
}

fn some_name(s: Option<&str>) -> Option<&str> {
    s.filter(|x| !x.is_empty())
}

fn landing_party(view: &ClockView, t: &Task, now: i64) -> Party {
    let step = current_step(t.steps.as_deref());
    let lander = some_name(lander_of(t));
    let Some(i) = step else {
        return match lander {
            Some(l) => member_party(l, "land", ""),
            None => lead_party("assign"),
        };
    };
    let step = &t.steps.as_ref().unwrap()[i];
    let sight = if step.run.is_some() {
        run_sight(view.github, t, step)
    } else {
        RunSight::Blind
    };
    match step_move(step, lander_of(t), now, sight) {
        StepMove::Waiting { .. } | StepMove::Run { .. } | StepMove::Held { .. } => none_party(),
        StepMove::Member { name, why } => {
            member_party(&name, "land", &format!("{}|{}", step.id, why.unwrap_or("")))
        }
        StepMove::Nobody => lead_party("assign"),
    }
}

fn queue_party(view: &ClockView, t: &Task, owner: &str) -> Party {
    for x in view.tasks.values() {
        if x.owner.as_deref() == Some(owner)
            && !x.archived.unwrap_or(false)
            && (x.state == TaskState::Doing || (x.state == TaskState::Todo && x.id < t.id))
        {
            return Party {
                key: format!("{WAITING}{owner}"),
                mover: owner.to_owned(),
            };
        }
    }
    member_party(owner, "start", "")
}

fn lock_waits<'a>(view: &'a ClockView, id: i64) -> Vec<(&'a Lease, &'a str)> {
    let mut waits = Vec::new();
    for lease in view.leases.values() {
        for q in &lease.queue {
            if q.task == Some(id) {
                waits.push((lease, q.name.as_str()));
            }
        }
    }
    waits
}

fn in_line(view: &ClockView, t: &Task, now: i64) -> bool {
    lock_waits(view, t.id)
        .iter()
        .any(|(lease, name)| left_at(lease, name, now).is_none())
}

fn line_ends(view: &ClockView, t: &Task, now: i64) -> Vec<Option<i64>> {
    lock_waits(view, t.id)
        .iter()
        .map(|(lease, name)| left_at(lease, name, now))
        .collect()
}

fn party_of(view: &ClockView, t: &Task, now: i64) -> Party {
    let party = mover_party(view, t, now);
    if !party.key.starts_with('?') && in_line(view, t, now) {
        none_party()
    } else {
        party
    }
}

fn mover_party(view: &ClockView, t: &Task, now: i64) -> Party {
    let question = view
        .open_asks
        .iter()
        .filter(|(_, holds)| holds.contains(&t.id))
        .map(|(seq, _)| *seq)
        .min();
    if let Some(q) = question {
        return Party {
            key: format!("?{q}"),
            mover: format!("?{q}"),
        };
    }
    if pausing_step(view.github, t, now) {
        return none_party();
    }
    if wait_active(t, now) {
        return none_party();
    }
    let owner = some_name(t.owner.as_deref());
    match t.state {
        TaskState::Doing => {
            return match owner {
                Some(o) => member_party(o, "work", ""),
                None => lead_party("assign"),
            };
        }
        TaskState::Todo => {
            return match owner {
                Some(o) => queue_party(view, t, o),
                None => lead_party("assign"),
            };
        }
        TaskState::Landing => return landing_party(view, t, now),
        _ => {}
    }
    let Some(round) = open_round(t) else {
        return match owner {
            Some(o) => member_party(o, "revise", ""),
            None => lead_party("assign"),
        };
    };
    let review = some_name(t.review.as_deref()).filter(|r| *r != "*");
    if let Some(r) = review {
        if needs_reset(view.members, Some(r)).is_some() {
            return lead_party(&format!("reset|{r}"));
        }
        return member_party(r, "review", &t.rounds[round].n.to_string());
    }
    lead_party("route")
}

fn held_end(view: &ClockView, t: &Task) -> Option<i64> {
    let i = held_step(t)?;
    let step = &t.steps.as_ref().unwrap()[i];
    let hold = step.hold.as_ref()?;
    let sight = if step.run.is_some() {
        run_sight(view.github, t, step)
    } else {
        RunSight::Blind
    };
    let running = step.run.as_ref().is_some_and(|r| r.id.is_some())
        && (sight == RunSight::Running || sight == RunSight::Unseen);
    match (running, hold.due) {
        (true, Some(due)) => Some(hold.until.unwrap_or(due).max(due)),
        _ => hold.until,
    }
}

/// SHIM: from state/clocks.ts. `waitActive(t, now)`.
pub fn wait_active(t: &Task, now: i64) -> bool {
    match &t.wait {
        Some(w) => t.state != TaskState::Done && w.until.is_none_or(|u| now < u),
        None => false,
    }
}

/// SHIM: from state/clocks.ts. `waitEndedBy(view, t, by, now, lead)`.
pub fn wait_ended_by(view: &ClockView, t: &Task, by: &str, now: i64, lead: Option<&str>) -> bool {
    let mut free = t.clone();
    free.wait = None;
    let mover = party_of(view, &free, now).mover;
    if mover == CLOCK_LEAD {
        Some(by) == lead
    } else {
        mover == by
    }
}

fn deadlines(view: &ClockView, t: &Task) -> Vec<Option<i64>> {
    let wait_until = t.wait.as_ref().and_then(|w| w.until);
    if t.state != TaskState::Landing {
        return vec![held_end(view, t), wait_until];
    }
    let step = current_step(t.steps.as_deref()).map(|i| &t.steps.as_ref().unwrap()[i]);
    vec![
        step.and_then(timed_of).flatten(),
        step.and_then(|s| s.run.as_ref()).and_then(|r| r.due),
        wait_until,
    ]
}

fn passed_deadline(view: &ClockView, t: &Task, now: i64, ended: Option<i64>) -> Option<i64> {
    let mut all = deadlines(view, t);
    all.extend(line_ends(view, t, now));
    all.push(ended);
    all.into_iter().flatten().filter(|x| *x <= now).max()
}

/// SHIM: from state/clocks.ts. `timedStep(t)`.
pub fn timed_step(t: &Task) -> bool {
    if t.wait.as_ref().is_some_and(|w| w.until.is_some()) {
        return true;
    }
    if t.state != TaskState::Landing {
        return held_step(t).is_some();
    }
    match current_step(t.steps.as_deref()) {
        Some(i) => {
            let step = &t.steps.as_ref().unwrap()[i];
            timed_of(step).is_some() || step.run.is_some()
        }
        None => false,
    }
}

fn head_of(view: &ClockView, t: &Task) -> Option<String> {
    pr_of_task(view.github, view.branch_prefix, t).and_then(|p| p.sha.clone())
}

/// SHIM: from state/clocks.ts. `rolled(view, t, now, ended)`.
pub fn rolled(view: &ClockView, t: &Task, now: i64, ended: Option<i64>) -> Option<TaskClock> {
    if t.state == TaskState::Done || t.archived.unwrap_or(false) {
        return None;
    }
    let cur = party_of(view, t, now);
    let was = t.clock.as_ref();
    if was.is_some_and(|w| w.key == cur.key) {
        return was.cloned();
    }
    let deadline = passed_deadline(view, t, now, ended);
    let floor = if t.state == TaskState::Landing {
        None
    } else {
        was.map(|w| w.at)
    };
    let at = match (deadline, floor) {
        (Some(d), Some(f)) => d.max(f),
        _ => deadline.or(was.map(|w| w.at)).unwrap_or(t.created_at),
    };
    Some(TaskClock {
        key: cur.key,
        seq: was.map_or(t.id, |w| w.seq),
        at,
        step: None,
        day: None,
        head: was.and_then(|w| w.head.clone()).filter(|h| !h.is_empty()),
        acts: None,
        woke: None,
    })
}

/// SHIM: from state/clocks.ts. `tick(view, t, mark)`: the clock `t` gets.
pub fn tick(view: &ClockView, t: &Task, seq: i64, at: i64, by: Option<&str>) -> Option<TaskClock> {
    if t.state == TaskState::Done || t.archived.unwrap_or(false) {
        return None;
    }
    let cur = party_of(view, t, at);
    let head = head_of(view, t);
    let was = t.clock.as_ref();
    let theirs = member_key(&cur.key) && cur.mover != CLOCK_LEAD;
    let pushed = theirs
        && was.is_some()
        && head.is_some()
        && head != was.and_then(|w| w.head.clone())
        && Some(cur.mover.as_str()) == t.owner.as_deref();
    let progressed = theirs && by.is_some() && by == Some(cur.mover.as_str());
    if let Some(w) = was {
        if w.key == cur.key && !pushed && !progressed {
            let mut next = w.clone();
            if let Some(h) = head.filter(|h| !h.is_empty()) {
                next.head = Some(h);
            }
            if cur.mover == CLOCK_LEAD {
                if let Some(by) = by {
                    let mut acts: Vec<ClockAct> = w
                        .acts
                        .iter()
                        .flatten()
                        .filter(|a| a.name != by)
                        .cloned()
                        .collect();
                    acts.push(ClockAct {
                        name: by.to_owned(),
                        seq,
                        at,
                        step: None,
                    });
                    next.acts = Some(acts);
                }
            }
            return Some(next);
        }
    }
    Some(TaskClock {
        key: cur.key,
        seq,
        at,
        step: None,
        day: None,
        head: head.filter(|h| !h.is_empty()),
        acts: None,
        woke: None,
    })
}

/// A task.nudge as `nudge` reads it.
pub struct NudgeEv<'a> {
    pub mover: &'a str,
    pub since: i64,
    pub step: u8,
    pub day: Option<i64>,
    pub wake: Option<&'a str>,
}

/// SHIM: from state/clocks.ts. `NudgeWho`.
pub struct NudgeWho<'a> {
    pub agent_queue: &'a dyn Fn(&str) -> bool,
    pub lead: &'a dyn Fn() -> Option<String>,
    pub stands: &'a dyn Fn(&str) -> Option<String>,
}

fn woke_for(clock: &TaskClock, since: i64) -> Option<&Woke> {
    clock.woke.as_ref().filter(|w| w.since == since)
}

fn wake_seen(woke: Option<&Woke>) -> &'static str {
    match woke {
        None => "none",
        Some(w) if w.read.is_some() => "read",
        Some(w) if w.delivered.is_some() => "delivered",
        Some(_) => "attempted",
    }
}

fn reached(clock: &TaskClock, ev: &NudgeEv, quiet_from: i64, at: i64, every: i64) -> bool {
    if at - quiet_from >= i64::from(ev.step) * every {
        return true;
    }
    if ev.step != 2 || at - quiet_from < every {
        return false;
    }
    match woke_for(clock, ev.since) {
        Some(w) => w.read.is_none() && at - w.at >= UNREAD_MS,
        None => ev.wake == Some("none"),
    }
}

fn attempted(clock: TaskClock, ev: &NudgeEv, seq: i64, by: &str, at: i64) -> TaskClock {
    if ev.step != 1 || woke_for(&clock, ev.since).is_some() {
        return clock;
    }
    TaskClock {
        woke: Some(Woke {
            since: ev.since,
            seq,
            by: by.to_owned(),
            at,
            delivered: None,
            read: None,
        }),
        ..clock
    }
}

enum OnAct {
    Early,
    Clock(TaskClock),
}

fn step_on_act(
    clock: &TaskClock,
    ev: &NudgeEv,
    seq: i64,
    by: &str,
    at: i64,
    every: i64,
    lead: Option<&str>,
) -> Option<OnAct> {
    let acts = clock.acts.as_deref().unwrap_or(&[]);
    let pos = acts
        .iter()
        .position(|a| a.seq == ev.since && a.seq > clock.seq)?;
    let act = &acts[pos];
    if Some(act.name.as_str()) != lead {
        return None;
    }
    if !reached(clock, ev, act.at, at, every) {
        return Some(OnAct::Early);
    }
    let stepped = if ev.step <= act.step.unwrap_or(0) {
        clock.clone()
    } else {
        let mut c = clock.clone();
        let list = c.acts.as_mut().unwrap();
        list[pos].step = Some(ev.step);
        c
    };
    Some(OnAct::Clock(attempted(stepped, ev, seq, by, at)))
}

/// SHIM: from state/clocks.ts. `nudge(view, t, ev, mark, who)`: (the clock `t` gets, the refusal).
pub fn nudge(
    view: &ClockView,
    t: &Task,
    ev: &NudgeEv,
    seq: i64,
    at: i64,
    by: &str,
    who: &NudgeWho,
) -> (Option<TaskClock>, Option<String>) {
    let id = task_id(t.id);
    let rolled_clock = rolled(view, t, at, None);
    let Some(held) = rolled_clock.clone() else {
        return (None, Some(format!("{id} is already done")));
    };
    let keep = |c: Option<TaskClock>, why: Option<String>| (c, why);
    if ev.step > 0 && held.key.starts_with('?') {
        return keep(
            rolled_clock,
            Some(format!(
                "{id} waits on an answer to #{}: that is in Needs you, not on the clock",
                &held.key[1..]
            )),
        );
    }
    let party = party_of_key(&held.key);
    let early = format!(
        "{id} hasn't been quiet long enough for step {} of its clock",
        ev.step
    );
    let rung = ev.step != 0;
    let seat_of = |party: &str| -> Option<String> {
        if party == CLOCK_LEAD {
            (who.lead)()
        } else {
            (who.stands)(party)
        }
    };
    let unfit = || -> Option<String> {
        if rung && ev.step == 1 && Some(by.to_owned()) != seat_of(&party) {
            return Some(format!(
                "only the daemon hosting {id}'s mover records its wake, as that seat"
            ));
        }
        let stands = wake_seen(woke_for(&held, ev.since));
        match ev.wake {
            Some(w) if rung && w != stands => {
                Some(format!("{id}'s wake stands as {stands}, not {w}"))
            }
            _ => None,
        }
    };
    if rung && party == ev.mover && held.seq != ev.since {
        let lead = if party == CLOCK_LEAD {
            (who.lead)()
        } else {
            None
        };
        let on_act = step_on_act(&held, ev, seq, by, at, view.quiet_ms, lead.as_deref());
        if on_act.is_some() {
            if let Some(why) = unfit() {
                return keep(rolled_clock, Some(why));
            }
        }
        match on_act {
            Some(OnAct::Early) => return keep(rolled_clock, Some(early)),
            Some(OnAct::Clock(c)) => return keep(Some(c), None),
            None => {}
        }
    }
    if !(party == ev.mover && held.seq == ev.since) {
        return keep(
            rolled_clock,
            Some(format!(
                "{id}'s clock moved on: it is {}'s since #{}",
                if party.is_empty() { "nobody" } else { &party },
                held.seq
            )),
        );
    }
    let clock = held.clone();
    if rung && member_key(&clock.key) {
        if let Some(why) = unfit() {
            return keep(rolled_clock, Some(why));
        }
    }
    if !rung {
        let day = ev.day.unwrap_or(0);
        if !queued_key(&clock.key) {
            return keep(rolled_clock, Some(format!("{id} isn't waiting in a queue")));
        }
        if !(who.agent_queue)(&party) {
            return keep(
                rolled_clock,
                Some(format!(
                    "{id} isn't in an agent's queue: {party} is a person, or has left"
                )),
            );
        }
        if day < 1 || at - clock.at < day * QUEUE_MS {
            return keep(
                rolled_clock,
                Some(format!("{id} hasn't waited that long in its queue")),
            );
        }
        if day > clock.day.unwrap_or(0) {
            return keep(
                Some(TaskClock {
                    day: Some(day),
                    ..clock
                }),
                None,
            );
        }
        return keep(rolled_clock, None);
    }
    if !member_key(&clock.key) {
        return keep(
            rolled_clock,
            Some(format!("{id} has no member on the clock")),
        );
    }
    if !reached(&clock, ev, clock.at, at, view.quiet_ms) {
        return keep(rolled_clock, Some(early));
    }
    let stepped = if ev.step > clock.step.unwrap_or(0) {
        TaskClock {
            step: Some(ev.step),
            ..clock
        }
    } else {
        clock
    };
    keep(Some(attempted(stepped, ev, seq, by, at)), None)
}

/// SHIM: from state/clocks.ts. `wakeGot(view, t, ev, mark)`: (the clock `t` gets, the refusal).
#[allow(clippy::too_many_arguments)]
pub fn wake_got(
    view: &ClockView,
    t: &Task,
    mover: &str,
    since: i64,
    got: &str,
    by: &str,
    at: i64,
) -> (Option<TaskClock>, Option<String>) {
    let id = task_id(t.id);
    let clock = rolled(view, t, at, None);
    let woke = clock
        .as_ref()
        .filter(|c| party_of_key(&c.key) == mover)
        .and_then(|c| woke_for(c, since))
        .cloned();
    let (Some(c), Some(woke)) = (clock.clone(), woke) else {
        return (
            clock,
            Some(format!("{id} has no wake attempt for that clock")),
        );
    };
    if by != woke.by {
        return (
            clock,
            Some(format!(
                "only {}, the seat that was woken, says what came of {id}'s wake",
                woke.by
            )),
        );
    }
    let mut w = woke.clone();
    let field = match got {
        "delivered" => &mut w.delivered,
        _ => &mut w.read,
    };
    if field.is_none() {
        *field = Some(at);
        return (Some(TaskClock { woke: Some(w), ..c }), None);
    }
    (clock, None)
}
