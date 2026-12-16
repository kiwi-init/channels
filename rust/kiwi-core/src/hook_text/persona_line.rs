//! Port of src/hooks/persona-line.ts (the text and the mark): what an agent is told when
//! the owner changes its personality. The told-mark file (`personaTold`,
//! `notePersonaTold`) is the caller's: `personaTold` reads it trimmed, `None` when empty.

use serde_json::{Value, json};

use crate::js;
use crate::personality::persona_lines;
use crate::state::Persona;

/// `personaMark`: `"none"` without a persona, else the first 32 hex digits of the SHA-256
/// of `JSON.stringify([name, role, capabilities, areas, instructions, askPeople?])`.
pub fn persona_mark(p: Option<&Persona>) -> String {
    let Some(p) = p else {
        return "none".to_owned();
    };
    let mut parts: Vec<Value> = vec![
        json!(p.name),
        json!(p.role),
        json!(p.capabilities),
        json!(p.areas),
        json!(p.instructions),
    ];
    if let Some(ask) = p.ask_people {
        parts.push(json!(ask));
    }
    let text = serde_json::to_string(&parts).unwrap_or_default();
    // SHA-256 in hex; kiwi-proto's blob id is exactly that.
    let mut hex = kiwi_proto::crypto::blob_id(text.as_bytes());
    hex.truncate(32);
    hex
}

/// `personaChange`: what to tell the agent when its personality differs from the one it
/// was told (`told`, a `persona_mark`, or `None` when it was told none); `None` when
/// nothing changed or it doesn't fit even cut.
pub fn persona_change(
    told: Option<&str>,
    now: Option<&Persona>,
    mc: &str,
    max: i64,
) -> Option<String> {
    if told == Some(persona_mark(now).as_str()) || (told.is_none() && now.is_none()) {
        return None;
    }
    let text = match now {
        Some(p) => {
            let mut lines = vec!["The owner changed your personality:".to_owned()];
            lines.extend(persona_lines(p, true));
            lines.join("\n")
        }
        None => "The owner took your personality away: its role and instructions no longer apply."
            .to_owned(),
    };
    if js::len(&text) as i64 <= max {
        return Some(text);
    }
    let tail = format!("(`{mc} prompt` has all of it)");
    let room = max - js::len(&tail) as i64 - 3;
    if room > 0 {
        Some(format!("{} …\n{tail}", js::slice_to(&text, room as usize)))
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{Capability, Role};

    fn reviewer() -> Persona {
        Persona {
            name: "Reviewer".into(),
            role: Role::Reviewer,
            capabilities: vec![Capability::Write, Capability::Review],
            ask_people: None,
            areas: vec![],
            instructions: "Use a sub agent for each review.".into(),
        }
    }

    // persona-line.test.ts: "a personality is told when it changes, and only then"
    #[test]
    fn told_when_it_changes() {
        let r = reviewer();
        let told = persona_change(Some(&persona_mark(None)), Some(&r), "kiwi", 2_000);
        assert_eq!(
            told.as_deref(),
            Some(
                "The owner changed your personality:\nYou are now Reviewer. You may write and ask, review others' rounds.\nYour instructions: Use a sub agent for each review."
            )
        );
        assert_eq!(persona_change(None, Some(&r), "kiwi", 2_000), told);
        assert_eq!(
            persona_change(Some(&persona_mark(Some(&r))), Some(&r), "kiwi", 2_000),
            None
        );
        assert_eq!(persona_change(None, None, "kiwi", 2_000), None);
        assert_eq!(
            persona_change(Some(&persona_mark(None)), None, "kiwi", 2_000),
            None
        );
        let other = Persona {
            instructions: "Review alone.".into(),
            ..reviewer()
        };
        assert!(
            persona_change(Some(&persona_mark(Some(&r))), Some(&other), "kiwi", 2_000)
                .unwrap()
                .contains("Your instructions: Review alone.")
        );
        assert_eq!(
            persona_change(Some(&persona_mark(Some(&r))), None, "kiwi", 2_000).as_deref(),
            Some(
                "The owner took your personality away: its role and instructions no longer apply."
            )
        );
    }

    // "an agent is told when the owner changes whether it may ask people ..."
    #[test]
    fn ask_people_changes_the_mark() {
        let r = reviewer();
        let before = persona_mark(Some(&r));
        let asks = Persona {
            ask_people: Some(true),
            ..reviewer()
        };
        assert!(
            persona_change(Some(&before), Some(&asks), "kiwi", 2_000)
                .unwrap()
                .contains("You may write and ask, ask people, review others' rounds.")
        );
        let not = Persona {
            ask_people: Some(false),
            ..reviewer()
        };
        assert!(
            persona_change(Some(&persona_mark(Some(&asks))), Some(&not), "kiwi", 2_000)
                .unwrap()
                .contains("You may write and ask, review others' rounds.")
        );
    }

    // "a personality too long for the hook is cut, with where to read all of it"
    #[test]
    fn too_long_is_cut() {
        let long = Persona {
            instructions: "x".repeat(1_900),
            ..reviewer()
        };
        let cut = persona_change(None, Some(&long), "kiwi", 300).unwrap();
        assert!(js::len(&cut) <= 300);
        assert!(cut.starts_with("The owner changed your personality:\nYou are now Reviewer."));
        assert!(cut.ends_with(" …\n(`kiwi prompt` has all of it)"));
        assert_eq!(persona_change(None, Some(&long), "kiwi", 20), None);
    }
}
