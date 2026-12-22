//! Port of packages/core/src/scopes.ts.
//!
//! Member scopes: what each member may do in a channel, besides read.
//!
//! The owner signs a member's scopes into their record at approval, and changes
//! them later with an owner-signed scope.set event, so nobody (the relay
//! included) can grant themselves more. Every client enforces them in fold: a
//! message outside its sender's scopes is refused there and never reaches agents
//! or the board. The relay learns one bit per key, "can post", so a read-only
//! member can't fill storage either.

use serde_json::Value;

use crate::js;
pub use crate::state::types::{SCOPES, Scope};
use crate::wire::{Kind, Message};

impl Scope {
    /// The scope's name on the wire.
    pub fn as_str(self) -> &'static str {
        match self {
            Scope::Post => "post",
            Scope::Ask => "ask",
            Scope::Tasks => "tasks",
            Scope::Facts => "facts",
        }
    }
}

/// What each scope covers, in the words the owner sees (`SCOPE_LABELS`).
pub fn scope_label(s: Scope) -> &'static str {
    match s {
        Scope::Post => "write messages",
        Scope::Ask => "ask questions and say they're blocked",
        Scope::Tasks => "add, claim and update tasks",
        Scope::Facts => "set and unset facts",
    }
}

/// The two levels the owner picks from: a member may do everything, or only read.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Preset {
    ReadOnly,
    Full,
}

impl Preset {
    pub fn as_str(self) -> &'static str {
        match self {
            Preset::ReadOnly => "read-only",
            Preset::Full => "full",
        }
    }

    fn scopes(self) -> &'static [Scope] {
        match self {
            Preset::ReadOnly => &[],
            Preset::Full => &SCOPES,
        }
    }
}

/// `PRESETS`, in the order the TypeScript object lists them.
const PRESETS: [Preset; 2] = [Preset::ReadOnly, Preset::Full];

/// The scopes in a record or event, in a fixed order. Names this version doesn't
/// know are dropped, so an older client reads a newer owner's grant as no more
/// than it understands.
pub fn read_scopes(x: &Value) -> Option<Vec<Scope>> {
    let arr = x.as_array()?;
    if arr.len() > 32
        || !arr
            .iter()
            .all(|s| s.as_str().is_some_and(|s| js::len(s) <= 32))
    {
        return None;
    }
    Some(
        SCOPES
            .into_iter()
            .filter(|s| arr.iter().any(|x| x.as_str() == Some(s.as_str())))
            .collect(),
    )
}

/// What goes on the wire: `None` (null) for full, so a member given full today also
/// gets scopes added later, the way members from before scopes do.
pub fn wire_scopes(scopes: Option<&[Scope]>) -> Option<Vec<Scope>> {
    let scopes = scopes?;
    let known: Vec<Scope> = SCOPES.into_iter().filter(|s| scopes.contains(s)).collect();
    if known.len() == SCOPES.len() {
        None
    } else {
        Some(known)
    }
}

/// A member's scopes: the owner has every one, and so does a member whose record has
/// none (full).
pub fn scopes_of(owner: bool, scopes: Option<&[Scope]>) -> Vec<Scope> {
    match scopes {
        Some(s) if !owner => SCOPES.into_iter().filter(|x| s.contains(x)).collect(),
        _ => SCOPES.to_vec(),
    }
}

/// The relay's one bit: a member with no scope at all may only read.
pub fn can_post(scopes: &[Scope]) -> bool {
    !scopes.is_empty()
}

/// What a message needs: one scope, any scope at all, or nothing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Need {
    Scope(Scope),
    /// Any scope at all (it's housekeeping: announcing yourself, your colour).
    Any,
    /// Nothing (letting go of a claim only ever shrinks what you hold).
    Nothing,
}

/// The scope a message needs. Owner-only events are checked as such in fold.
pub fn scope_for(kind: Kind, op: Option<&str>) -> Need {
    if kind == Kind::Ask || kind == Kind::Blocking {
        return Need::Scope(Scope::Ask);
    }
    if kind != Kind::Event {
        return Need::Scope(Scope::Post);
    }
    match op {
        Some("ask.close") => Need::Scope(Scope::Ask),
        Some(
            "task.add" | "task.claim" | "task.update" | "task.first" | "task.nudge" | "task.wake"
            | "task.snapshot" | "task.hold" | "task.wait" | "task.wait.end" | "ask.name"
            | "spec.set" | "spec.ready" | "spec.unready" | "claim",
        ) => Need::Scope(Scope::Tasks),
        Some("release") => Need::Nothing,
        Some("fact.set" | "fact.del") => Need::Scope(Scope::Facts),
        _ => Need::Any,
    }
}

/// Whether someone with `scopes` may send a message of this kind and op, and if not, why.
pub fn refusal_for(scopes: &[Scope], kind: Kind, op: Option<&str>) -> Option<String> {
    match scope_for(kind, op) {
        Need::Nothing => None,
        Need::Any => {
            if can_post(scopes) {
                None
            } else {
                Some("can only read".into())
            }
        }
        Need::Scope(need) => {
            if scopes.contains(&need) {
                None
            } else {
                Some(format!("may not {}", scope_label(need)))
            }
        }
    }
}

/// Whether someone with `scopes` may send `m`, and if not, why.
pub fn refusal(scopes: &[Scope], m: &Message) -> Option<String> {
    // A kind this build doesn't know reads as a chat kind, as in TS (anything not ask, blocking or event).
    refusal_for(scopes, m.kind().unwrap_or(Kind::Msg), m.op())
}

/// The preset these scopes match, if any.
pub fn preset_of(scopes: &[Scope]) -> Option<Preset> {
    PRESETS.into_iter().find(|p| {
        let s = p.scopes();
        s.len() == scopes.len() && s.iter().all(|x| scopes.contains(x))
    })
}

/// "member", "read-only", or for a grant from before the two levels, what it still allows.
pub fn describe_scopes(scopes: &[Scope]) -> String {
    match preset_of(scopes) {
        Some(Preset::Full) => "member".into(),
        Some(Preset::ReadOnly) => "read-only".into(),
        None => format!(
            "limited (an older setting: {})",
            scopes
                .iter()
                .map(|s| s.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        ),
    }
}

/// What the owner typed: "member" (or "full"), or "read-only".
pub fn parse_scopes(s: &str) -> Option<Vec<Scope>> {
    let t = js::lower(js::trim(s));
    match t.as_str() {
        "member" | "full" => Some(SCOPES.to_vec()),
        "read-only" | "readonly" => Some(vec![]),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    //! Ported from test/scopes.test.ts (the pure parts) and test/personality.test.ts.
    use super::*;
    use serde_json::json;

    use Scope::*;

    #[test]
    fn garbled_or_unknown_scopes_give_no_more_than_they_can_be_read_as() {
        assert_eq!(
            read_scopes(&json!(["post", "admin", "facts"])),
            Some(vec![Post, Facts])
        );
        assert_eq!(read_scopes(&json!("post")), None);
        assert_eq!(read_scopes(&json!(vec!["post"; 40])), None);
        assert_eq!(wire_scopes(Some(&[Post, Ask, Tasks, Facts])), None);
        assert_eq!(wire_scopes(Some(&[])), Some(vec![]));
        assert_eq!(parse_scopes("read-only"), Some(vec![]));
        assert_eq!(parse_scopes("member"), Some(vec![Post, Ask, Tasks, Facts]));
        assert_eq!(parse_scopes("full"), Some(vec![Post, Ask, Tasks, Facts]));
        assert_eq!(parse_scopes("post, claims"), None);
        assert_eq!(parse_scopes("contributor"), None);
        assert_eq!(refusal_for(&[], Kind::Event, Some("release")), None);
    }

    #[test]
    fn the_claims_scope_is_gone() {
        let old = read_scopes(&json!(["post", "ask", "tasks", "claims", "facts"])).unwrap();
        assert_eq!(old, vec![Post, Ask, Tasks, Facts]);
        assert_eq!(preset_of(&old), Some(Preset::Full));
        assert_eq!(wire_scopes(Some(&old)), None);
        assert_eq!(read_scopes(&json!(["post", "claims"])), Some(vec![Post]));
        assert_eq!(
            refusal_for(&[Post], Kind::Event, Some("claim")).as_deref(),
            Some("may not add, claim and update tasks")
        );
        assert_eq!(refusal_for(&[Tasks], Kind::Event, Some("claim")), None);
    }

    #[test]
    fn each_scope_covers_its_kind_of_message() {
        assert_eq!(
            refusal_for(&[Post], Kind::Ask, None).as_deref(),
            Some("may not ask questions and say they're blocked")
        );
        assert_eq!(refusal_for(&[Ask], Kind::Blocking, None), None);
        assert_eq!(
            refusal_for(&[Ask], Kind::Msg, None).as_deref(),
            Some("may not write messages")
        );
        assert_eq!(refusal_for(&[Ask], Kind::Event, Some("ask.close")), None);
        assert_eq!(
            refusal_for(&[Post], Kind::Event, Some("fact.set")).as_deref(),
            Some("may not set and unset facts")
        );
        assert_eq!(
            refusal_for(&[], Kind::Event, Some("hello")).as_deref(),
            Some("can only read")
        );
        assert_eq!(refusal_for(&[Facts], Kind::Event, Some("hello")), None);
        assert_eq!(refusal_for(&[Facts], Kind::Event, None), None);
    }

    #[test]
    fn scopes_of_and_presets() {
        assert_eq!(scopes_of(true, Some(&[])), SCOPES.to_vec());
        assert_eq!(scopes_of(false, None), SCOPES.to_vec());
        assert_eq!(scopes_of(false, Some(&[Facts, Post])), vec![Post, Facts]);
        assert_eq!(preset_of(&[]), Some(Preset::ReadOnly));
        assert_eq!(preset_of(&[Post]), None);
        assert_eq!(describe_scopes(&SCOPES), "member");
        assert_eq!(describe_scopes(&[]), "read-only");
        assert_eq!(
            describe_scopes(&[Post, Facts]),
            "limited (an older setting: post, facts)"
        );
        assert_eq!(parse_scopes("  READONLY \n"), Some(vec![]));
        assert!(can_post(&[Ask]));
    }
}
