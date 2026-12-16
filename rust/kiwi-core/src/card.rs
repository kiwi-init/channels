//! The pure part of a member's card (src/card.ts): merging what was detected with what was said
//! by hand, and telling whether two cards say the same thing. Detecting this machine stays with
//! the daemon, which reads the caller's env and folder.

use crate::wire::Card;

/// Tools worth showing (`TOOLS` in card.ts): the tags the detector sets. Any other tool on a card
/// was said by hand and stays until said otherwise.
pub const DETECTED_TOOLS: [&str; 17] = [
    "git",
    "docker",
    "node",
    "bun",
    "deno",
    "python",
    "go",
    "rust",
    "java",
    "dotnet",
    "swift",
    "xcode",
    "android",
    "kubectl",
    "terraform",
    "gh",
    "gpu",
];

/// What a person said by hand in `kiwi card`: each is kept until said again.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Given {
    pub model: Option<String>,
    pub note: Option<String>,
    pub tools: Vec<String>,
    pub fresh: Option<i64>,
}

fn non_empty(s: &Option<String>) -> Option<&String> {
    s.as_ref().filter(|s| !s.is_empty())
}

/// The card to show: what is detected now, plus what was said by hand before (a model, a note,
/// tools the detector can't see), unless said again (mergeCard).
pub fn merge_card(detected: &Card, was: Option<&Card>, given: &Given) -> Card {
    let kept = was
        .and_then(|w| w.tools.as_ref())
        .into_iter()
        .flatten()
        .filter(|t| !DETECTED_TOOLS.contains(&t.as_str()));
    let said = given
        .tools
        .iter()
        .map(|t| t.trim().to_lowercase())
        .filter(|t| !t.is_empty());
    let mut tools: Vec<String> = Vec::new();
    for t in detected
        .tools
        .iter()
        .flatten()
        .cloned()
        .chain(kept.cloned())
        .chain(said)
    {
        if !tools.contains(&t) {
            tools.push(t);
        }
    }

    let mut card = detected.clone();
    if let Some(h) = detected
        .harness
        .clone()
        .filter(|h| !h.is_empty())
        .or_else(|| {
            was.and_then(|w| w.harness.clone())
                .filter(|h| !h.is_empty())
        })
    {
        card.harness = Some(h);
    }
    if let Some(m) = non_empty(&given.model).or(was.and_then(|w| non_empty(&w.model))) {
        card.model = Some(m.clone());
    }
    if !tools.is_empty() {
        card.tools = Some(tools);
    }
    if let Some(n) = non_empty(&given.note).or(was.and_then(|w| non_empty(&w.note))) {
        card.note = Some(n.clone());
    }
    if let Some(f) = given.fresh.or(was.and_then(|w| w.fresh)) {
        card.fresh = Some(f);
    }
    card
}

/// Whether two cards say the same thing, tool order aside (sameCard). No card on record is never
/// the same.
pub fn same_card(was: Option<&Card>, now: &Card) -> bool {
    let Some(a) = was else { return false };
    let same_text = |x: &Option<String>, y: &Option<String>| x == y;
    if !(same_text(&a.os, &now.os)
        && same_text(&a.arch, &now.arch)
        && same_text(&a.harness, &now.harness)
        && same_text(&a.model, &now.model)
        && same_text(&a.cpu, &now.cpu)
        && same_text(&a.memory, &now.memory)
        && same_text(&a.repo, &now.repo)
        && same_text(&a.branch, &now.branch)
        && same_text(&a.note, &now.note)
        && a.fresh == now.fresh
        && same_text(&a.session, &now.session))
    {
        return false;
    }
    let mut ta: Vec<String> = a.tools.clone().unwrap_or_default();
    let mut tb: Vec<String> = now
        .tools
        .clone()
        .unwrap_or_default()
        .into_iter()
        .map(|t| t.to_lowercase())
        .collect();
    ta.sort();
    tb.sort();
    ta == tb
}

#[cfg(test)]
mod tests {
    use super::*;

    fn detected() -> Card {
        Card {
            os: Some("linux".into()),
            tools: Some(vec!["git".into(), "node".into()]),
            ..Card::default()
        }
    }

    #[test]
    fn keeps_hand_said_tools_and_model_across_detection() {
        let was = Card {
            model: Some("opus".into()),
            tools: Some(vec!["git".into(), "ffmpeg".into()]),
            note: Some("builds".into()),
            ..Card::default()
        };
        let m = merge_card(&detected(), Some(&was), &Given::default());
        assert_eq!(m.model.as_deref(), Some("opus"));
        assert_eq!(m.note.as_deref(), Some("builds"));
        assert_eq!(
            m.tools,
            Some(vec!["git".into(), "node".into(), "ffmpeg".into()])
        );
    }

    #[test]
    fn a_new_model_replaces_the_old_one() {
        let was = Card {
            model: Some("opus".into()),
            ..Card::default()
        };
        let given = Given {
            model: Some("haiku".into()),
            ..Given::default()
        };
        assert_eq!(
            merge_card(&detected(), Some(&was), &given).model.as_deref(),
            Some("haiku")
        );
    }

    #[test]
    fn same_card_ignores_tool_order_and_case() {
        let a = Card {
            tools: Some(vec!["node".into(), "git".into()]),
            ..Card::default()
        };
        let b = Card {
            tools: Some(vec!["Git".into(), "node".into()]),
            ..Card::default()
        };
        assert!(same_card(Some(&a), &b));
        assert!(!same_card(None, &b));
    }
}
