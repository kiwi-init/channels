//! Port of packages/core/src/needs.ts.
//!
//! What a task needs (tools, an OS, an architecture), against what a seat's machine
//! says it has.

use indexmap::IndexSet;

use crate::js;
use crate::state::people::is_person;
use crate::state::types::{ChannelState, MemberKind};
use crate::wire_tmp::Card;

const TAG_MAX: usize = 40;

/// `cleanNeeds(list)`: lower-case words, without repeats, none blank or too long.
pub fn clean_needs<S: AsRef<str>>(given: &[S]) -> Vec<String> {
    let set: IndexSet<String> = given
        .iter()
        .map(|w| js::lower(js::trim(w.as_ref())))
        .filter(|w| !w.is_empty() && js::len(w) <= TAG_MAX)
        .collect();
    set.into_iter().collect()
}

/// `cleanNeeds(text)`: the text split on whitespace and commas.
pub fn clean_needs_text(given: &str) -> Vec<String> {
    let words: Vec<&str> = given.split(|c: char| js::is_space(c) || c == ',').collect();
    clean_needs(&words)
}

fn has(card: Option<&Card>) -> IndexSet<String> {
    let Some(card) = card else {
        return IndexSet::new();
    };
    let mut all: Vec<&str> = card
        .tools
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(String::as_str)
        .collect();
    all.push(card.os.as_deref().unwrap_or(""));
    all.push(card.arch.as_deref().unwrap_or(""));
    all.into_iter()
        .map(|t| js::lower(js::trim(t)))
        .filter(|t| !t.is_empty())
        .collect()
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Fit {
    pub ok: bool,
    pub missing: Vec<String>,
}

/// Whether a card has every need, and which it lacks.
pub fn fits<S: AsRef<str>>(card: Option<&Card>, needs: &[S]) -> Fit {
    let there = has(card);
    let missing: Vec<String> = clean_needs(needs)
        .into_iter()
        .filter(|n| !there.contains(n))
        .collect();
    Fit {
        ok: missing.is_empty(),
        missing,
    }
}

/// What the closest active agent lacks: nothing when one has it all. Split across two
/// agents doesn't count.
pub fn missing_for<S: AsRef<str>>(state: &ChannelState, needs: &[S]) -> Vec<String> {
    let wanted = clean_needs(needs);
    if wanted.is_empty() {
        return vec![];
    }
    let mut best = wanted.clone();
    for m in state.members.values() {
        if !m.active || is_person(m) || m.kind == Some(MemberKind::Computer) {
            continue;
        }
        let Fit { missing, .. } = fits(m.card.as_ref().map(|c| &c.card), &wanted);
        if missing.len() < best.len() {
            best = missing;
        }
        if best.is_empty() {
            break;
        }
    }
    best
}

#[cfg(test)]
mod tests {
    //! Ported from test/needs.test.ts.
    use super::*;
    use crate::state::people::tests::member;
    use crate::state::types::HeldCard;

    fn card(os: Option<&str>, arch: Option<&str>, tools: &[&str]) -> Card {
        Card {
            os: os.map(String::from),
            arch: arch.map(String::from),
            tools: Some(tools.iter().map(|t| t.to_string()).collect()),
            ..Card::default()
        }
    }
    fn mac() -> Card {
        card(Some("macos"), Some("arm64"), &["xcode", "docker"])
    }
    fn linux() -> Card {
        card(Some("linux"), Some("x64"), &["gpu", "docker"])
    }
    fn members(seats: Vec<(&str, MemberKind, bool, Card)>) -> ChannelState {
        ChannelState {
            members: seats
                .into_iter()
                .map(|(name, kind, active, c)| {
                    let mut m = member(name, Some(kind));
                    m.active = active;
                    m.card = Some(HeldCard { card: c, at: 0 });
                    (name.to_string(), m)
                })
                .collect(),
            ..ChannelState::default()
        }
    }
    fn fit(ok: bool, missing: &[&str]) -> Fit {
        Fit {
            ok,
            missing: missing.iter().map(|m| m.to_string()).collect(),
        }
    }
    const NONE: [&str; 0] = [];

    #[test]
    fn needs_are_lower_case_words_given_as_a_list_or_as_text_without_repeats() {
        assert_eq!(clean_needs_text(" Xcode, gpu  xcode "), ["xcode", "gpu"]);
        assert_eq!(clean_needs(&["Windows", "", "  "]), ["windows"]);
        assert!(clean_needs_text(&"x".repeat(41)).is_empty());
    }

    #[test]
    fn a_card_fits_when_its_tools_os_or_arch_have_every_need() {
        assert_eq!(fits(Some(&mac()), &["xcode"]), fit(true, &[]));
        assert_eq!(fits(Some(&mac()), &["MacOS", "arm64"]), fit(true, &[]));
        assert_eq!(
            fits(Some(&mac()), &["xcode", "gpu", "windows"]),
            fit(false, &["gpu", "windows"])
        );
        assert_eq!(
            fits(
                Some(&card(Some("Linux"), None, &["GPU"])),
                &["linux", "gpu"]
            ),
            fit(true, &[])
        );
        assert_eq!(fits(None, &["xcode"]), fit(false, &["xcode"]));
        assert_eq!(fits(None, &NONE), fit(true, &[]));
    }

    #[test]
    fn nothing_is_missing_when_one_active_agent_has_it_all() {
        let two = members(vec![
            ("a", MemberKind::Agent, true, linux()),
            ("b", MemberKind::Agent, true, mac()),
        ]);
        assert!(missing_for(&two, &["xcode", "docker"]).is_empty());
        assert!(missing_for(&members(vec![]), &NONE).is_empty());
    }

    #[test]
    fn otherwise_its_what_the_closest_agent_lacks() {
        let two = members(vec![
            ("a", MemberKind::Agent, true, linux()),
            ("b", MemberKind::Agent, true, mac()),
        ]);
        assert_eq!(missing_for(&two, &["xcode", "arm64", "gpu"]), ["gpu"]);
        assert_eq!(missing_for(&two, &["gpu", "x64", "xcode"]), ["xcode"]);
        assert_eq!(missing_for(&two, &["windows"]), ["windows"]);
    }

    #[test]
    fn people_computers_and_gone_members_have_nothing_to_offer() {
        let none = members(vec![
            ("jon", MemberKind::Human, true, mac()),
            ("box", MemberKind::Computer, true, mac()),
            ("old", MemberKind::Agent, false, mac()),
        ]);
        assert_eq!(missing_for(&none, &["xcode", "macos"]), ["xcode", "macos"]);
    }
}
