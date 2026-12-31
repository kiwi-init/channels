//! Port of packages/core/src/state/people.ts.
//!
//! Who's a person, whose agents are whose, and who answers what.

use indexmap::IndexSet;

use crate::room_rules::{person_of, root_of};
use crate::scopes::can_post;
use crate::serde_util::OMap;
use crate::state::types::{ChannelState, LeadAsk, LeadOwned, Member, MemberKind};
use crate::wire::{Color, Message};

pub fn is_person(m: &Member) -> bool {
    m.kind == Some(MemberKind::Human) || m.owner
}

fn author_root(m: &Member) -> String {
    if is_person(m) {
        let user = m.sponsor.as_ref().map(|s| s.user.as_str());
        format!("person:{}", user.unwrap_or(&m.name))
    } else {
        format!("seat:{}", m.name)
    }
}

/// Whether two seats are the same author: one person's seats, or the same agent.
pub fn same_author(author: Option<&Member>, editor: Option<&Member>) -> bool {
    match (author, editor) {
        (Some(a), Some(e)) => author_root(a) == author_root(e),
        _ => false,
    }
}

fn seats(members: &OMap<String, Member>) -> Vec<&Member> {
    members.values().collect()
}

/// The seat of the person an agent acts for: the one their other seats root at, else
/// their first.
pub fn human_of(members: &OMap<String, Member>, name: &str) -> Option<String> {
    let m = members.get(name)?;
    if is_person(m) {
        return None;
    }
    let sponsor = m.sponsor.as_ref()?;
    let all = seats(members);
    let want = format!("person:{}", sponsor.user);
    let theirs: Vec<&Member> = all
        .iter()
        .copied()
        .filter(|x| x.active && is_person(x) && person_of(*x, &all) == want)
        .collect();
    theirs
        .iter()
        .find(|x| root_of(&x.name, members) == x.name)
        .or(theirs.first())
        .map(|x| x.name.clone())
}

/// A person's active seats: every person seat that roots at `person`.
pub fn seats_of(members: &OMap<String, Member>, person: &str) -> Vec<String> {
    members
        .values()
        .filter(|x| x.active && is_person(x) && root_of(&x.name, members) == person)
        .map(|x| x.name.clone())
        .collect()
}

/// Who an agent's question goes to: its person's seats, then the owner's.
pub fn escalation_targets(members: &OMap<String, Member>, agent: &str) -> Vec<String> {
    let human = human_of(members, agent);
    let owner = owner_of(members);
    let rooted = |name: Option<String>| match name {
        Some(n) => seats_of(members, &root_of(&n, members)),
        None => vec![],
    };
    let all: IndexSet<String> = rooted(human).into_iter().chain(rooted(owner)).collect();
    all.into_iter().collect()
}

/// Whether the person at seat `by` is the one `agent` acts for.
pub fn sponsors_agent(members: &OMap<String, Member>, by: &str, agent: &str) -> bool {
    let (Some(seat), Some(target)) = (members.get(by), members.get(agent)) else {
        return false;
    };
    if !is_person(seat) || is_person(target) {
        return false;
    }
    let user = match target.sponsor.as_ref() {
        Some(s) if !s.user.is_empty() => &s.user,
        _ => return false,
    };
    person_of(seat, &seats(members)) == format!("person:{user}")
}

/// Whether `seat` is another of the signer's own person seats (never the owner's).
pub fn own_seat(members: &OMap<String, Member>, by: &str, seat: &str) -> bool {
    let (Some(signer), Some(target)) = (members.get(by), members.get(seat)) else {
        return false;
    };
    if std::ptr::eq(signer, target) || !is_person(signer) || !is_person(target) || target.owner {
        return false;
    }
    let all = seats(members);
    let mine = person_of(signer, &all);
    mine.starts_with("person:") && person_of(target, &all) == mine
}

fn decides(members: &OMap<String, Member>, name: &str) -> bool {
    members
        .get(name)
        .is_some_and(|m| m.answers_decisions == Some(true))
}

pub fn answers_decisions(members: &OMap<String, Member>, name: &str) -> bool {
    members
        .get(name)
        .is_some_and(|m| m.active && m.answers_decisions == Some(true))
}

/// A person (not the owner) with every power and the right to post.
pub fn fully_trusted(m: Option<&Member>) -> bool {
    m.is_some_and(|m| {
        m.kind == Some(MemberKind::Human)
            && !m.owner
            && m.active
            && can_post(&m.scopes)
            && m.adds_agents == Some(true)
            && m.answers_decisions == Some(true)
            && m.manages_agents == Some(true)
    })
}

pub fn trusted_of(state: &ChannelState) -> Vec<String> {
    state
        .members
        .values()
        .filter(|m| fully_trusted(Some(m)))
        .map(|m| m.name.clone())
        .collect()
}

/// What `answersAsk` reads off an ask: who asked, whom it names, whether it escalates,
/// and whether it is plain (no handoff, no step).
pub struct AskShape<'a> {
    pub from: &'a str,
    pub to: &'a [String],
    pub esc: bool,
    pub plain: bool,
}

/// `answersAsk` over the shape of an ask (a message, or a step's question).
pub fn answers_shape(members: &OMap<String, Member>, ask: AskShape, name: &str) -> bool {
    if ask.esc {
        ask.to.iter().any(|t| t == name) || (ask.plain && decides(members, name))
    } else {
        name != ask.from
    }
}

/// Whether `name` may answer the ask `m`.
pub fn answers_ask(members: &OMap<String, Member>, m: &Message, name: &str) -> bool {
    answers_shape(
        members,
        AskShape {
            from: &m.from,
            to: m.to.as_deref().unwrap_or(&[]),
            esc: m.esc == Some(true),
            plain: !m.has_extra("handoff") && !m.has_extra("step"),
        },
        name,
    )
}

pub fn answers_lead_ask(
    members: &OMap<String, Member>,
    ask: &LeadAsk,
    lead: Option<&str>,
    name: &str,
) -> bool {
    lead == Some(name)
        || members.get(name).is_some_and(|m| m.owner)
        || (ask.plain && decides(members, name))
}

pub fn answers_lead_owned(members: &OMap<String, Member>, ask: &LeadOwned, name: &str) -> bool {
    answers_shape(
        members,
        AskShape {
            from: &ask.author,
            to: &ask.to,
            esc: ask.esc,
            plain: ask.plain,
        },
        name,
    )
}

/// The people who answer decisions, beside the ones an escalation names.
pub fn deciders_of(state: &ChannelState, m: &Message) -> Vec<String> {
    if m.esc != Some(true)
        || m.has_extra("handoff")
        || m.has_extra("permission")
        || m.has_extra("step")
    {
        return vec![];
    }
    let to = m.to.as_deref().unwrap_or(&[]);
    state
        .members
        .values()
        .filter(|x| answers_decisions(&state.members, &x.name) && !to.contains(&x.name))
        .map(|x| x.name.clone())
        .collect()
}

pub fn owner_of(members: &OMap<String, Member>) -> Option<String> {
    members
        .values()
        .find(|x| x.owner && x.active)
        .map(|x| x.name.clone())
}

/// A member's colour: a person's own, or an agent's own, else its person's.
pub fn color_of(state: &ChannelState, name: &str) -> Option<Color> {
    let m = state.members.get(name)?;
    if is_person(m) || m.color.is_some() {
        return m.color.clone();
    }
    let sponsor = m.sponsor.as_ref()?;
    let person = state.members.values().find(|x| {
        x.active && is_person(x) && x.sponsor.as_ref().map(|s| &s.user) == Some(&sponsor.user)
    })?;
    person.color.clone()
}

pub const LEAD: &str = "lead";
const LEGACY_LEAD: &str = "coordinator";

pub fn is_lead_role(role: Option<&str>) -> bool {
    match role {
        Some(r) => {
            let r = crate::js::lower(crate::js::trim(r));
            r == LEAD || r == LEGACY_LEAD
        }
        None => false,
    }
}

/// What may still be sent while the owner holds the channel: hello and release, or a
/// message only to people.
pub fn allowed_on_hold(m: &Message, is_person_name: impl Fn(&str) -> bool) -> bool {
    let leaves = m.op() == Some("member.gone")
        && m.ev.as_ref().and_then(|e| e.get("pk")?.as_str()) == m.pk.as_deref();
    leaves || allowed_on_hold_parts(&m.kind, m.op(), m.to.as_deref(), is_person_name)
}

/// [`allowed_on_hold`] for a message not built yet: its kind, its event's op and whom it is to.
pub fn allowed_on_hold_parts(
    kind: &str,
    op: Option<&str>,
    to: Option<&[String]>,
    is_person_name: impl Fn(&str) -> bool,
) -> bool {
    if kind == "event" {
        return matches!(op, Some("hello" | "release"));
    }
    match to {
        Some(to) if !to.is_empty() => {
            !to.iter().any(|t| t == "*") && to.iter().all(|t| is_person_name(t))
        }
        _ => false,
    }
}

pub const ON_HOLD: &str =
    "the owner put the channel on hold: agents may only answer people until it's lifted";
pub const MAIN_LEAD_ONLY: &str = "only the orchestrator and people post in the orchestrator's chat: write in your task's thread, or a DM";

pub fn main_chat_reply_refusal(asker: Option<&str>) -> String {
    let (who, name) = match asker {
        Some(a) => (format!("@{a}"), a),
        None => ("the one it's for".to_owned(), "name"),
    };
    format!(
        "only the coordinator and people post in the main chat, so nothing was sent: answer in the task's thread (kiwi send --to T7 \"…\") or write to {who} directly (kiwi send --to @{name} \"…\")"
    )
}

#[cfg(test)]
pub(crate) mod tests {
    //! Written from state/people.ts: its callers' tests all go through the fold.
    use super::*;
    use crate::state::types::{SCOPES, Sponsor};
    use serde_json::json;

    pub(crate) fn member(name: &str, kind: Option<MemberKind>) -> Member {
        Member {
            name: name.into(),
            kind,
            display: None,
            sponsor: None,
            pk: format!("pk-{name}"),
            color: None,
            picture: None,
            scopes: SCOPES.to_vec(),
            card: None,
            runs: None,
            persona: None,
            adds_agents: None,
            answers_decisions: None,
            manages_agents: None,
            owner: false,
            joined: 0,
            active: true,
            last_seen: 0,
            messages: 0,
            ops: None,
            reset: None,
            turn: None,
            role: None,
            about: None,
        }
    }

    fn sponsor(user: &str, handle: Option<&str>) -> Option<Sponsor> {
        Some(Sponsor {
            user: user.into(),
            name: user.into(),
            handle: handle.map(String::from),
        })
    }

    fn state(list: Vec<Member>) -> ChannelState {
        ChannelState {
            members: list.into_iter().map(|m| (m.name.clone(), m)).collect(),
            ..ChannelState::default()
        }
    }

    fn channel() -> ChannelState {
        let owner = Member {
            owner: true,
            color: Some("teal".into()),
            ..member("jow", Some(MemberKind::Human))
        };
        let phone = Member {
            sponsor: sponsor("p-jow", Some("jow")),
            ..member("jow-2", Some(MemberKind::Human))
        };
        let tia = Member {
            sponsor: sponsor("p-tia", Some("tia")),
            answers_decisions: Some(true),
            adds_agents: Some(true),
            manages_agents: Some(true),
            color: Some("red".into()),
            ..member("tia", Some(MemberKind::Human))
        };
        let bot = Member {
            sponsor: sponsor("p-tia", None),
            ..member("bot", Some(MemberKind::Agent))
        };
        let mine = Member {
            sponsor: sponsor("p-jow", None),
            ..member("mine", None)
        };
        state(vec![owner, phone, tia, bot, mine])
    }

    fn msg(v: serde_json::Value) -> Message {
        let mut base = json!({"v": 1, "id": "m", "from": "bot", "kind": "ask", "body": "", "seq": 1, "sigOk": true});
        base.as_object_mut()
            .unwrap()
            .extend(v.as_object().unwrap().clone());
        serde_json::from_value(base).unwrap()
    }

    #[test]
    fn whose_agents_are_whose() {
        let s = channel();
        assert_eq!(human_of(&s.members, "bot").as_deref(), Some("tia"));
        assert_eq!(human_of(&s.members, "mine").as_deref(), Some("jow"));
        assert_eq!(human_of(&s.members, "tia"), None);
        assert_eq!(seats_of(&s.members, "jow"), ["jow", "jow-2"]);
        assert_eq!(
            escalation_targets(&s.members, "bot"),
            ["tia", "jow", "jow-2"]
        );
        assert_eq!(escalation_targets(&s.members, "mine"), ["jow", "jow-2"]);
        assert!(sponsors_agent(&s.members, "tia", "bot"));
        assert!(!sponsors_agent(&s.members, "jow", "bot"));
        assert!(sponsors_agent(&s.members, "jow", "mine"));
        assert!(own_seat(&s.members, "jow", "jow-2"));
        assert!(!own_seat(&s.members, "jow-2", "jow"));
        assert!(!own_seat(&s.members, "jow-2", "jow-2"));
        assert_eq!(owner_of(&s.members).as_deref(), Some("jow"));
        assert_eq!(color_of(&s, "bot").as_deref(), Some("red"));
        assert_eq!(color_of(&s, "mine"), None);
        assert_eq!(color_of(&s, "jow-2"), None);
        assert!(same_author(s.members.get("jow-2"), s.members.get("jow-2")));
        assert!(!same_author(s.members.get("jow"), s.members.get("jow-2")));
        assert!(!same_author(None, s.members.get("jow")));
    }

    #[test]
    fn who_answers_what() {
        let s = channel();
        assert_eq!(trusted_of(&s), ["tia"]);
        assert!(answers_decisions(&s.members, "tia"));
        let esc = msg(json!({"esc": true, "to": ["jow"]}));
        assert!(answers_ask(&s.members, &esc, "jow"));
        assert!(answers_ask(&s.members, &esc, "tia"));
        assert!(!answers_ask(&s.members, &esc, "jow-2"));
        let handed = msg(json!({"esc": true, "to": ["jow"], "handoff": {"task": 1}}));
        assert!(!answers_ask(&s.members, &handed, "tia"));
        let plain = msg(json!({}));
        assert!(answers_ask(&s.members, &plain, "jow-2"));
        assert!(!answers_ask(&s.members, &plain, "bot"));
        assert_eq!(deciders_of(&s, &esc), ["tia"]);
        assert!(deciders_of(&s, &handed).is_empty());
        let ask = LeadAsk {
            sent_to: "lead".into(),
            from: "bot".into(),
            plain: true,
            answer: None,
        };
        assert!(answers_lead_ask(&s.members, &ask, Some("bot"), "bot"));
        assert!(answers_lead_ask(&s.members, &ask, None, "jow"));
        assert!(answers_lead_ask(&s.members, &ask, None, "tia"));
        assert!(!answers_lead_ask(&s.members, &ask, None, "jow-2"));
        let owned = LeadOwned {
            author: "bot".into(),
            to: vec!["jow".into()],
            esc: false,
            plain: true,
            answer: None,
        };
        assert!(answers_lead_owned(&s.members, &owned, "jow-2"));
        assert!(!answers_lead_owned(&s.members, &owned, "bot"));
    }

    #[test]
    fn holds_and_lead_roles() {
        let people = |n: &str| n == "jow" || n == "tia";
        assert!(allowed_on_hold(&msg(json!({"to": ["jow", "tia"]})), people));
        assert!(!allowed_on_hold(&msg(json!({"to": ["jow", "*"]})), people));
        assert!(!allowed_on_hold(&msg(json!({})), people));
        assert!(allowed_on_hold(
            &msg(json!({"kind": "event", "ev": {"op": "hello"}})),
            people
        ));
        assert!(!allowed_on_hold(
            &msg(json!({"kind": "event", "ev": {"op": "fact.set"}, "to": ["jow"]})),
            people
        ));
        assert!(is_lead_role(Some(" Coordinator ")));
        assert!(is_lead_role(Some("lead")));
        assert!(!is_lead_role(Some("leader")));
        assert!(!is_lead_role(None));
    }
}
