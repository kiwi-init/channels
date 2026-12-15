//! Port of packages/core/src/personality.ts.
//!
//! A personality: the role, powers, areas and instructions the owner gives an agent.

use indexmap::IndexSet;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::js;
pub use crate::state::types::{Capability, Persona, Role, Scope};

pub const ROLES: [Role; 6] = [
    Role::Builder,
    Role::Reviewer,
    Role::BugHunter,
    Role::Explorer,
    Role::Releaser,
    Role::Lead,
];

pub const CAPABILITIES: [Capability; 8] = [
    Capability::Write,
    Capability::Tasks,
    Capability::Prs,
    Capability::Merge,
    Capability::Review,
    Capability::Release,
    Capability::Assign,
    Capability::Notes,
];

impl Role {
    pub fn as_str(self) -> &'static str {
        match self {
            Role::Builder => "builder",
            Role::Reviewer => "reviewer",
            Role::BugHunter => "bug-hunter",
            Role::Explorer => "explorer",
            Role::Releaser => "releaser",
            Role::Lead => "lead",
        }
    }

    pub fn parse(s: &str) -> Option<Role> {
        ROLES.into_iter().find(|r| r.as_str() == s)
    }
}

impl Capability {
    pub fn as_str(self) -> &'static str {
        match self {
            Capability::Write => "write",
            Capability::Tasks => "tasks",
            Capability::Prs => "prs",
            Capability::Merge => "merge",
            Capability::Review => "review",
            Capability::Release => "release",
            Capability::Assign => "assign",
            Capability::Notes => "notes",
        }
    }

    pub fn parse(s: &str) -> Option<Capability> {
        CAPABILITIES.into_iter().find(|c| c.as_str() == s)
    }
}

/// `ROLE_LABEL`.
pub fn role_label(r: Role) -> &'static str {
    match r {
        Role::Builder => "Builder",
        Role::Reviewer => "Reviewer",
        Role::BugHunter => "Bug hunter",
        Role::Explorer => "Explorer",
        Role::Releaser => "Releaser",
        Role::Lead => "Lead",
    }
}

fn capability_label(c: Capability) -> &'static str {
    match c {
        Capability::Write => "write and ask",
        Capability::Tasks => "work tasks",
        Capability::Prs => "open pull requests",
        Capability::Merge => "merge pull requests when the project's checks allow",
        Capability::Review => "review others' rounds",
        Capability::Release => "release",
        Capability::Assign => "assign work",
        Capability::Notes => "set notes",
    }
}

const ASKS_PEOPLE: [Role; 3] = [Role::Explorer, Role::Releaser, Role::Lead];

pub const MAX_NAME: usize = 40;
pub const MAX_AREAS: usize = 20;
pub const MAX_AREA: usize = 100;
pub const MAX_INSTRUCTIONS: usize = 2000;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Personality {
    pub id: String,
    pub name: String,
    pub glyph: String,
    pub role: Role,
    pub capabilities: Vec<Capability>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ask_people: Option<bool>,
    pub areas: Vec<String>,
    pub instructions: String,
}

/// `[\u0000-\u0008\u000b-\u001f\u007f]`: control characters a persona's text may not hold.
fn control(c: char) -> bool {
    matches!(c, '\u{0}'..='\u{8}' | '\u{b}'..='\u{1f}' | '\u{7f}')
}

fn text(x: Option<&Value>, max: usize) -> Option<&str> {
    let s = x?.as_str()?;
    (js::len(s) <= max && !s.chars().any(control)).then_some(s)
}

/// A persona as something sent or stored says it, if it reads as one.
pub fn clean_persona(x: &Value) -> Option<Persona> {
    let p = x.as_object()?;
    let name = js::trim(text(p.get("name"), MAX_NAME)?);
    let instructions = text(p.get("instructions"), MAX_INSTRUCTIONS);
    if name.is_empty() {
        return None;
    }
    let instructions = instructions?;
    let role = Role::parse(p.get("role")?.as_str()?)?;
    let caps = p.get("capabilities")?.as_array()?;
    if !caps
        .iter()
        .all(|c| c.as_str().and_then(Capability::parse).is_some())
    {
        return None;
    }
    let areas = p.get("areas")?.as_array()?;
    if areas.len() > MAX_AREAS
        || !areas
            .iter()
            .all(|a| text(Some(a), MAX_AREA).is_some_and(|a| !js::trim(a).is_empty()))
    {
        return None;
    }
    let ask_people = match p.get("askPeople") {
        None => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => return None,
    };
    let areas: IndexSet<String> = areas
        .iter()
        .filter_map(Value::as_str)
        .map(|a| js::trim(a).to_string())
        .collect();
    Some(Persona {
        name: name.to_string(),
        role,
        capabilities: CAPABILITIES
            .into_iter()
            .filter(|c| caps.iter().any(|x| x.as_str() == Some(c.as_str())))
            .collect(),
        ask_people,
        areas: areas.into_iter().collect(),
        instructions: instructions.to_string(),
    })
}

pub fn persona_of(p: &Personality) -> Persona {
    Persona {
        name: p.name.clone(),
        role: p.role,
        capabilities: p.capabilities.clone(),
        ask_people: p.ask_people,
        areas: p.areas.clone(),
        instructions: p.instructions.clone(),
    }
}

/// Whether a persona may ask people: it writes, and the owner said so or its role does.
pub fn asks_people(p: &Persona) -> bool {
    p.capabilities.contains(&Capability::Write)
        && p.ask_people.unwrap_or(ASKS_PEOPLE.contains(&p.role))
}

fn may_of(p: &Persona) -> Vec<&'static str> {
    let mut out = vec![];
    for &c in &p.capabilities {
        out.push(capability_label(c));
        if c == Capability::Write && asks_people(p) {
            out.push("ask people");
        }
    }
    out
}

/// The scopes a persona's capabilities hold.
pub fn persona_scopes(capabilities: &[Capability]) -> Vec<Scope> {
    let has = |c: Capability| capabilities.contains(&c);
    let mut out = vec![];
    if has(Capability::Write) {
        out.extend([Scope::Post, Scope::Ask]);
    }
    if has(Capability::Tasks) {
        out.push(Scope::Tasks);
    }
    if has(Capability::Notes) {
        out.push(Scope::Facts);
    }
    out
}

/// `UNSAFE`: control, direction and invisible characters.
fn unsafe_char(c: char) -> bool {
    matches!(c,
        '\u{0}'..='\u{8}'
        | '\u{b}'..='\u{1f}'
        | '\u{7f}'..='\u{9f}'
        | '\u{200b}'..='\u{200f}'
        | '\u{202a}'..='\u{202e}'
        | '\u{2060}'..='\u{2069}'
        | '\u{feff}')
}

fn one_line(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_space = false;
    for c in s.chars() {
        let c = if unsafe_char(c) { ' ' } else { c };
        if js::is_space(c) {
            if !in_space {
                out.push(' ');
            }
            in_space = true;
        } else {
            out.push(c);
            in_space = false;
        }
    }
    js::trim(&out).to_string()
}

/// What an agent's brief says of its persona. (TS default for `now`: false.)
pub fn persona_lines(p: &Persona, now: bool) -> Vec<String> {
    let may = may_of(p);
    let normalized = p
        .instructions
        .replace("\r\n", "\n")
        .replace(['\r', '\u{2028}', '\u{2029}'], "\n");
    let cleaned: String = normalized.chars().filter(|&c| !unsafe_char(c)).collect();
    let joined = cleaned
        .split('\n')
        .map(js::trim_end)
        .collect::<Vec<_>>()
        .join("\n  │ ");
    let told = js::trim(&joined);
    let mut first = format!(
        "You {} {}.",
        if now { "are now" } else { "join as" },
        one_line(&persona_label(Some((&p.name, p.role))).unwrap_or_default())
    );
    if may.is_empty() {
        first.push_str(" You may only read.");
    } else {
        first.push_str(&format!(" You may {}.", may.join(", ")));
    }
    if !p.areas.is_empty() {
        let areas: Vec<String> = p.areas.iter().map(|a| one_line(a)).collect();
        first.push_str(&format!(" You work in {}.", areas.join(", ")));
    }
    let mut out = vec![first];
    if !told.is_empty() {
        out.push(format!("Your instructions: {told}"));
    }
    out
}

/// The persona a member from before personalities carries: what their role, rules and
/// scopes said.
pub fn carried_persona(
    lead: bool,
    role: Option<&str>,
    about: Option<&str>,
    scopes: &[Scope],
) -> Option<Persona> {
    let name = role.map(|r| {
        let collapsed = js::words(r).collect::<Vec<_>>().join(" ");
        js::slice_to(&collapsed, MAX_NAME).to_string()
    });
    let name = name.filter(|n| !n.is_empty());
    if !lead && name.is_none() && about.is_none_or(|a| js::trim(a).is_empty()) {
        return None;
    }
    let capabilities = CAPABILITIES
        .into_iter()
        .filter(|&c| {
            (c == Capability::Write && scopes.contains(&Scope::Post))
                || (c == Capability::Tasks && scopes.contains(&Scope::Tasks))
                || (c == Capability::Notes && scopes.contains(&Scope::Facts))
                || (c == Capability::Assign && lead)
        })
        .collect();
    Some(Persona {
        name: if lead {
            "Lead".into()
        } else {
            name.unwrap_or_else(|| "Member".into())
        },
        role: if lead { Role::Lead } else { Role::Builder },
        capabilities,
        ask_people: None,
        areas: vec![],
        instructions: js::slice_to(about.unwrap_or(""), MAX_INSTRUCTIONS).to_string(),
    })
}

/// "Web only (Builder)", or just "Builder" when the name is the role's label.
pub fn persona_label(p: Option<(&str, Role)>) -> Option<String> {
    let (name, role) = p?;
    Some(if name == role_label(role) {
        name.to_string()
    } else {
        format!("{name} ({})", role_label(role))
    })
}

/// Whether a persona answers to `role`, by its role or its name.
pub fn persona_answers(p: Option<(&str, Role)>, role: &str) -> bool {
    let r = js::lower(js::trim(role));
    match p {
        Some((name, prole)) => !r.is_empty() && (prole.as_str() == r || js::lower(name) == r),
        None => false,
    }
}

#[cfg(test)]
mod tests {
    //! Ported from test/personality.test.ts and test/persona-line.test.ts (the pure parts).
    use super::*;
    use serde_json::json;

    fn caps(list: &[Capability]) -> Vec<Capability> {
        CAPABILITIES
            .into_iter()
            .filter(|c| list.contains(c))
            .collect()
    }

    /// presets.ts, which isn't ported: the six personalities the app offers.
    pub(crate) fn presets() -> Vec<Personality> {
        use Capability::*;
        let member = [Write, Tasks, Notes];
        let with = |more: &[Capability]| {
            let mut all = member.to_vec();
            all.extend_from_slice(more);
            caps(&all)
        };
        let p = |id: &str,
                 name: &str,
                 role: Role,
                 capabilities: Vec<Capability>,
                 instructions: &str| Personality {
            id: id.into(),
            name: name.into(),
            glyph: "*".into(),
            role,
            capabilities,
            ask_people: None,
            areas: vec![],
            instructions: instructions.into(),
        };
        vec![
            p(
                "builder",
                "Builder",
                Role::Builder,
                with(&[Prs, Merge]),
                "You build. Take one task at a time from start to done, and follow this repo's own rules (its AGENTS.md or CONTRIBUTING) for branches, checks and merging. Reproduce a bug before you fix it. Ask the person, with options, before anything destructive or outside the task.",
            ),
            p(
                "reviewer",
                "Reviewer",
                Role::Reviewer,
                with(&[Review]),
                "You review.",
            ),
            p(
                "bug-hunter",
                "Bug hunter",
                Role::BugHunter,
                with(&[Prs, Merge]),
                "You hunt bugs.",
            ),
            p(
                "explorer",
                "Explorer",
                Role::Explorer,
                with(&[]),
                "You explore.",
            ),
            p(
                "releaser",
                "Releaser",
                Role::Releaser,
                with(&[Prs, Merge, Release]),
                "You keep CI healthy.",
            ),
            p(
                "lead",
                "Lead",
                Role::Lead,
                with(&[Merge, Review, Assign]),
                "You keep the board.",
            ),
        ]
    }

    fn builder() -> Persona {
        persona_of(&presets()[0])
    }

    fn with(p: &Persona, key: &str, v: Value) -> Value {
        let mut j = serde_json::to_value(p).unwrap();
        j.as_object_mut().unwrap().insert(key.into(), v);
        j
    }

    #[test]
    fn every_preset_reads_back_as_itself_and_a_bad_one_reads_as_nothing() {
        for p in presets() {
            let persona = persona_of(&p);
            assert_eq!(
                clean_persona(&serde_json::to_value(&persona).unwrap()),
                Some(persona)
            );
        }
        let b = builder();
        assert_eq!(clean_persona(&with(&b, "role", json!("boss"))), None);
        assert_eq!(
            clean_persona(&with(&b, "capabilities", json!(["write", "root"]))),
            None
        );
        assert_eq!(clean_persona(&with(&b, "name", json!(" "))), None);
        assert_eq!(
            clean_persona(&with(&b, "name", json!("x".repeat(MAX_NAME + 1)))),
            None
        );
        assert_eq!(
            clean_persona(&with(
                &b,
                "instructions",
                json!("x".repeat(MAX_INSTRUCTIONS + 1))
            )),
            None
        );
        let areas: Vec<String> = (0..=MAX_AREAS).map(|i| format!("a{i}/")).collect();
        assert_eq!(clean_persona(&with(&b, "areas", json!(areas))), None);
        assert_eq!(
            clean_persona(&with(&b, "instructions", json!("line\u{0}"))),
            None
        );
        assert_eq!(clean_persona(&json!("builder")), None);
    }

    #[test]
    fn capabilities_are_held_like_scopes() {
        use crate::scopes::{Preset, preset_of};
        assert_eq!(
            preset_of(&persona_scopes(&builder().capabilities)),
            Some(Preset::Full)
        );
        assert_eq!(preset_of(&persona_scopes(&[])), Some(Preset::ReadOnly));
        assert_eq!(
            persona_scopes(&[Capability::Write]),
            [Scope::Post, Scope::Ask]
        );
    }

    #[test]
    fn asking_people_is_a_power_of_its_own() {
        let got: Vec<(String, bool)> = presets()
            .iter()
            .map(|p| (p.id.clone(), asks_people(&persona_of(p))))
            .collect();
        let want: Vec<(String, bool)> = [
            ("builder", false),
            ("reviewer", false),
            ("bug-hunter", false),
            ("explorer", true),
            ("releaser", true),
            ("lead", true),
        ]
        .iter()
        .map(|(a, b)| (a.to_string(), *b))
        .collect();
        assert_eq!(got, want);
        let lead = persona_of(&presets()[5]);
        assert!(asks_people(&Persona {
            ask_people: Some(true),
            ..builder()
        }));
        assert!(!asks_people(&Persona {
            ask_people: Some(false),
            ..lead.clone()
        }));
        assert!(!asks_people(&Persona {
            capabilities: vec![Capability::Tasks],
            ..lead
        }));
        assert!(persona_scopes(&builder().capabilities).contains(&Scope::Ask));
    }

    #[test]
    fn the_power_travels_beside_the_capabilities() {
        let b = builder();
        assert_eq!(
            clean_persona(&with(&b, "askPeople", json!(true))),
            Some(Persona {
                ask_people: Some(true),
                ..b.clone()
            })
        );
        assert_eq!(
            clean_persona(&with(&b, "askPeople", json!(false))),
            Some(Persona {
                ask_people: Some(false),
                ..b.clone()
            })
        );
        assert_eq!(
            clean_persona(&serde_json::to_value(&b).unwrap())
                .unwrap()
                .ask_people,
            None
        );
        assert_eq!(clean_persona(&with(&b, "askPeople", json!("yes"))), None);
    }

    #[test]
    fn the_brief_names_it_only_for_an_agent_that_has_it() {
        let b = builder();
        assert!(persona_lines(&b, false)[0].contains("You may write and ask, work tasks,"));
        assert!(
            persona_lines(
                &Persona {
                    ask_people: Some(true),
                    ..b.clone()
                },
                false
            )[0]
            .contains("You may write and ask, ask people, work tasks,")
        );
        let lines = persona_lines(
            &Persona {
                areas: vec!["web/".into()],
                ..b.clone()
            },
            false,
        );
        assert_eq!(
            lines[0],
            "You join as Builder. You may write and ask, work tasks, open pull requests, merge pull requests when the project's checks allow, set notes. You work in web/."
        );
        assert_eq!(lines[1], format!("Your instructions: {}", b.instructions));
        let reader = persona_lines(
            &Persona {
                capabilities: vec![],
                ..b
            },
            false,
        );
        assert!(reader[0].contains("You may only read."));
    }

    #[test]
    fn a_reviewer_is_told_as_it_is_now() {
        let reviewer = Persona {
            name: "Reviewer".into(),
            role: Role::Reviewer,
            capabilities: vec![Capability::Write, Capability::Review],
            ask_people: None,
            areas: vec![],
            instructions: "Use a sub agent for each review.".into(),
        };
        assert_eq!(
            persona_lines(&reviewer, true).join("\n"),
            "You are now Reviewer. You may write and ask, review others' rounds.\nYour instructions: Use a sub agent for each review."
        );
    }

    #[test]
    fn carried_personas_labels_and_answers() {
        assert_eq!(carried_persona(false, None, Some("  "), &[]), None);
        let p = carried_persona(
            false,
            Some("  web   dev "),
            Some("rules"),
            &[Scope::Post, Scope::Facts],
        )
        .unwrap();
        assert_eq!(p.name, "web dev");
        assert_eq!(p.role, Role::Builder);
        assert_eq!(p.capabilities, [Capability::Write, Capability::Notes]);
        assert_eq!(p.instructions, "rules");
        let lead = carried_persona(true, None, None, &[Scope::Tasks]).unwrap();
        assert_eq!(lead.name, "Lead");
        assert_eq!(lead.capabilities, [Capability::Tasks, Capability::Assign]);
        assert_eq!(
            persona_label(Some(("Web only", Role::Builder))).as_deref(),
            Some("Web only (Builder)")
        );
        assert!(persona_answers(
            Some(("Web only", Role::Builder)),
            " Builder "
        ));
        assert!(persona_answers(
            Some(("Web only", Role::Builder)),
            "web only"
        ));
        assert!(!persona_answers(Some(("Web only", Role::Builder)), " "));
        assert!(!persona_answers(None, "builder"));
    }
}
