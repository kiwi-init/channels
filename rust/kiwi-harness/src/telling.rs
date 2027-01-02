//! Whether an agent's session has its instructions. They go in front of a prompt at the moment the
//! prompt is written, and count as told only once the turn of that very prompt ended, well or after
//! some work. In doubt they go again: reading them twice is a nuisance, never getting them a fault.

use crate::spec::AgentEvent;
use std::time::SystemTime;

/// What an agent is told once per session, and the part of it that ages (its open work).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Instructions {
    pub text: String,
    pub standing: String,
    /// What they say the agent is here for. Unknown for a text that was saved earlier.
    pub part: Option<Part>,
    pub change: Change,
}

/// What an agent is here for: it leads, or it has a role with these words about it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Part {
    Lead,
    Role(String),
}

impl Part {
    pub fn saved(&self) -> String {
        match self {
            Part::Lead => "lead".to_owned(),
            Part::Role(words) => format!("role:{words}"),
        }
    }

    pub fn read(saved: &str) -> Option<Part> {
        match saved.strip_prefix("role:") {
            Some(words) => Some(Part::Role(words.to_owned())),
            None => (saved == "lead").then_some(Part::Lead),
        }
    }
}

/// What a session reads that was told another part before: other words about its role, or
/// everything about what it is here for.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Change {
    pub role: String,
    pub anew: String,
}

/// Whether a session has its instructions, and which part of them, when somebody kept track.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Told {
    #[default]
    No,
    Yes(Option<Part>),
}

impl Told {
    pub fn is_yes(&self) -> bool {
        matches!(self, Told::Yes(_))
    }
}

/// A prompt with the instructions in it that came to nothing.
#[derive(Clone, Debug, PartialEq)]
pub struct Refused {
    pub prompt: String,
    pub at: SystemTime,
}

#[derive(Debug)]
struct Carrier {
    refused: Refused,
    part: Option<Part>,
    runs: bool,
    worked: bool,
    wrote: Option<String>,
}

#[derive(Debug, Default)]
pub struct Telling {
    now: Instructions,
    session: Option<String>,
    told: Told,
    carrier: Option<Carrier>,
    refused: Option<Refused>,
    looks_back: bool,
    looked_for: Option<(SystemTime, Option<Part>)>,
}

impl Telling {
    /// `looks_back`: whether the program writes down what it was given, so the daemon can look
    /// whether it kept a refused prompt.
    pub(crate) fn of(session: Option<String>, looks_back: bool) -> Telling {
        Telling {
            session,
            looks_back,
            ..Telling::default()
        }
    }

    pub(crate) fn instructions(&mut self, now: Instructions) {
        self.now = now;
    }

    pub(crate) fn told(&mut self, session: &str, part: Option<Part>) {
        if self.session.as_deref() == Some(session) {
            self.told = Told::Yes(part);
        }
    }

    /// Nothing is written while the daemon looks whether the program kept a refused prompt.
    pub(crate) fn waits(&self) -> bool {
        self.looked_for.is_some()
    }

    pub(crate) fn looked(&mut self, session: &str, at: SystemTime, kept: bool) {
        if let Some((_, part)) = self.looked_for.take_if(|(waited, _)| *waited == at)
            && kept
        {
            self.told(session, part);
        }
    }

    /// The session, and whether it has its instructions.
    pub(crate) fn state(&self) -> (Option<String>, Told) {
        (self.session.clone(), self.told.clone())
    }

    pub(crate) fn take_refused(&mut self) -> Option<Refused> {
        self.refused.take()
    }

    /// What goes in front of the next prompt that is written: all of the instructions, or the
    /// part that is another one than the session was told.
    fn due(&self) -> Option<&str> {
        let text = match &self.told {
            _ if self.carrier.is_some() => return None,
            Told::No => &self.now.text,
            Told::Yes(had) if self.now.part.is_none() || *had == self.now.part => return None,
            Told::Yes(Some(Part::Role(_))) if self.now.part != Some(Part::Lead) => {
                &self.now.change.role
            }
            Told::Yes(_) => &self.now.change.anew,
        };
        Some(text.as_str()).filter(|text| !text.is_empty())
    }

    pub(crate) fn is_due(&self) -> bool {
        self.due().is_some()
    }

    /// Whether the next prompt that is written brings all of the instructions.
    pub(crate) fn brings_all(&self) -> bool {
        !self.told.is_yes() && self.is_due()
    }

    pub(crate) fn is_known(&self) -> bool {
        self.told.is_yes() || self.carrier.is_some()
    }

    pub(crate) fn complete(&mut self, prompt: &mut String) -> bool {
        let Some(due) = self.due() else {
            return false;
        };
        let parts = [due, prompt.as_str()];
        *prompt = parts
            .into_iter()
            .filter(|p| !p.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n");
        self.refused = None;
        self.carrier = Some(Carrier {
            refused: Refused {
                prompt: prompt.clone(),
                at: SystemTime::now(),
            },
            part: self.now.part.clone(),
            runs: true,
            worked: false,
            wrote: None,
        });
        true
    }

    /// Whether the turn that runs now is the one of the prompt with the instructions.
    pub(crate) fn carrier_runs(&mut self, runs: bool) {
        if let Some(c) = &mut self.carrier {
            c.runs = runs;
            if !runs {
                c.worked = false;
                c.wrote = None;
            }
        }
    }

    pub(crate) fn hear(&mut self, e: &AgentEvent) {
        if let AgentEvent::Started { session_id, .. } = e
            && !session_id.is_empty()
        {
            let before = self.session.replace(session_id.clone());
            if before.is_some_and(|before| before != *session_id) {
                self.told = Told::No;
            }
        }
        let Some(c) = self.carrier.as_mut().filter(|c| c.runs) else {
            return;
        };
        match e {
            AgentEvent::Tool { .. } => c.worked = true,
            // Some programs write an error as if the agent had said it, and then end the turn
            // with the same words.
            AgentEvent::Text { text } => {
                let before = c.wrote.replace(text.clone());
                c.worked |= before.is_some_and(|before| before != *text);
            }
            AgentEvent::OwnTurn => {
                c.worked = false;
                c.wrote = None;
            }
            AgentEvent::TurnEnd {
                ok, result, error, ..
            } => {
                let wrote = c.wrote.as_ref();
                let said = wrote.is_some_and(|w| ![error, result].contains(&&Some(w.clone())));
                let worked = *ok || c.worked || said;
                self.carrier_ended(worked);
            }
            _ => {}
        }
    }

    fn carrier_ended(&mut self, worked: bool) {
        let Some(c) = self.carrier.take() else { return };
        match worked {
            true => self.told = Told::Yes(c.part),
            false => {
                self.looked_for = self.looks_back.then_some((c.refused.at, c.part));
                self.refused = Some(c.refused);
            }
        }
    }

    /// The program turned the prompt itself down, so the work seen since was another turn's.
    pub(crate) fn turned_down(&mut self) {
        self.carrier_ended(false);
    }

    /// The process is gone, and with it the turn that ran.
    pub(crate) fn lost(&mut self) {
        self.carrier_ended(false);
    }

    pub(crate) fn dropped(&mut self) {
        self.session = None;
        self.told = Told::No;
        self.looked_for = None;
    }

    /// What aged while the agent was away is left out: a reminder says it as it is now.
    pub(crate) fn forget_standing(&mut self) {
        let old = std::mem::take(&mut self.now.standing);
        if old.is_empty() {
            return;
        }
        for text in [&mut self.now.text, &mut self.now.change.anew] {
            *text = text
                .replacen(&format!("\n\n{old}"), "", 1)
                .replacen(old.as_str(), "", 1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn telling() -> Telling {
        let mut t = Telling::of(Some("s1".into()), false);
        t.instructions(Instructions {
            text: "INSTRUCTIONS\n\nBOARD".into(),
            standing: "BOARD".into(),
            ..Instructions::default()
        });
        t
    }

    fn written(t: &mut Telling) -> String {
        let mut prompt = "WORK".to_owned();
        t.complete(&mut prompt);
        prompt
    }

    #[test]
    fn instructions_count_as_told_once_the_agent_worked() {
        let text = AgentEvent::text;
        let note = |t: &str| AgentEvent::Note { text: t.into() };
        let tool = || AgentEvent::tool("1", "Bash", "ls");
        let limit = "You've hit your limit";
        let bad = || AgentEvent::turn_failed(limit);
        for (events, told) in [
            (vec![AgentEvent::turn_ok()], true),
            (vec![bad()], false),
            (vec![text(limit), bad()], false),
            (vec![text("Let me look."), bad()], true),
            (vec![text("Let me look."), text(limit), bad()], true),
            (vec![tool(), bad()], true),
            (vec![tool(), AgentEvent::OwnTurn, bad()], false),
            (vec![note("no gpt-9"), note("no max"), bad()], false),
        ] {
            let mut t = telling();
            assert_eq!(written(&mut t), "INSTRUCTIONS\n\nBOARD\n\nWORK");
            assert_eq!(written(&mut t), "WORK", "one prompt at a time has them");
            events.iter().for_each(|e| t.hear(e));
            assert_eq!(t.state().1.is_yes(), told, "{events:?}");
            assert_eq!(t.take_refused().is_none(), told, "{events:?}");
            assert_eq!(written(&mut t).contains("INSTRUCTIONS"), !told);
        }
    }

    #[test]
    fn work_proves_nothing_before_the_turn_ends_or_when_the_prompt_was_turned_down() {
        for cut in [Telling::turned_down, Telling::lost] {
            let mut t = telling();
            written(&mut t);
            t.hear(&AgentEvent::tool("1", "Bash", "ls"));
            assert!(!t.state().1.is_yes());
            cut(&mut t);
            t.hear(&AgentEvent::turn_failed("busy"));
            assert!(!t.state().1.is_yes());
            assert!(t.take_refused().is_some());
            assert!(t.is_due());
        }
    }

    #[test]
    fn nothing_is_written_until_somebody_looked_whether_a_refused_prompt_was_kept() {
        for (session, kept) in [("s1", true), ("s1", false), ("s0", true)] {
            let mut t = Telling::of(Some("s1".into()), true);
            t.instructions(Instructions {
                text: "INSTRUCTIONS".into(),
                ..Instructions::default()
            });
            written(&mut t);
            t.hear(&AgentEvent::turn_failed("no answer"));
            let at = t.take_refused().unwrap().at;
            assert!(t.waits());
            t.looked("s1", at - std::time::Duration::from_secs(1), false);
            assert!(t.waits(), "that was an earlier prompt");
            t.looked(session, at, kept);
            assert!(!t.waits());
            assert_eq!(t.state().1.is_yes(), kept && session == "s1");
        }
    }

    #[test]
    fn a_turn_before_the_one_with_the_instructions_proves_nothing() {
        let mut t = telling();
        written(&mut t);
        t.carrier_runs(false);
        t.hear(&AgentEvent::tool("1", "Bash", "ls"));
        t.hear(&AgentEvent::turn_ok());
        assert!(!t.state().1.is_yes());
        t.lost();
        assert!(!t.state().1.is_yes());
        assert!(t.is_due());
    }

    #[test]
    fn another_session_was_told_nothing() {
        let started = |id: &str| AgentEvent::started(id, None);
        let mut t = telling();
        t.told("s0", None);
        assert!(t.is_due());
        t.told("s1", None);
        t.hear(&started("s1"));
        assert!(!t.is_due());
        t.hear(&started("s2"));
        assert!(t.is_due());
        t.told("s2", None);
        t.dropped();
        t.hear(&started("s3"));
        assert!(t.is_due());
    }

    #[test]
    fn what_aged_is_left_out() {
        let mut t = telling();
        t.forget_standing();
        assert_eq!(written(&mut t), "INSTRUCTIONS\n\nWORK");
    }

    fn role(words: &str) -> Option<Part> {
        Some(Part::Role(words.into()))
    }

    fn here_for(part: Option<Part>) -> Instructions {
        Instructions {
            part,
            change: Change {
                role: "ROLE CHANGED".into(),
                anew: "ANEW\n\nBOARD".into(),
            },
            ..telling().now
        }
    }

    #[test]
    fn a_session_that_was_told_another_part_reads_what_replaces_it_once() {
        let lead = || Some(Part::Lead);
        for (had, now, brings) in [
            (role("a"), role("a"), "WORK"),
            (lead(), lead(), "WORK"),
            (role("a"), None, "WORK"),
            (role("a"), role("b"), "ROLE CHANGED\n\nWORK"),
            (role("a"), role(""), "ROLE CHANGED\n\nWORK"),
            (role("a"), lead(), "ANEW\n\nBOARD\n\nWORK"),
            (lead(), role("a"), "ANEW\n\nBOARD\n\nWORK"),
            (None, role("a"), "ANEW\n\nBOARD\n\nWORK"),
        ] {
            let mut t = telling();
            t.told("s1", had.clone());
            t.instructions(here_for(now.clone()));
            assert_eq!(written(&mut t), brings, "{had:?} {now:?}");
            t.hear(&AgentEvent::turn_ok());
            assert_eq!(written(&mut t), "WORK", "{had:?} {now:?}");
            let knows = now.clone().or(had);
            assert_eq!(t.state().1, Told::Yes(knows));
        }
    }

    #[test]
    fn a_part_that_changed_while_its_prompt_was_on_its_way_is_noticed_afterwards() {
        let mut t = telling();
        t.instructions(here_for(role("a")));
        assert!(written(&mut t).starts_with("INSTRUCTIONS"));
        t.instructions(here_for(role("b")));
        assert_eq!(written(&mut t), "WORK");
        t.hear(&AgentEvent::turn_ok());
        assert_eq!(t.state().1, Told::Yes(role("a")));
        assert_eq!(written(&mut t), "ROLE CHANGED\n\nWORK");
    }

    #[test]
    fn a_change_that_is_taken_back_before_the_next_prompt_is_not_told() {
        let mut t = telling();
        t.told("s1", role("a"));
        t.instructions(here_for(role("b")));
        t.instructions(here_for(role("a")));
        assert_eq!(written(&mut t), "WORK");
    }

    #[test]
    fn a_change_whose_prompt_came_to_nothing_goes_again_unless_the_program_kept_it() {
        for kept in [true, false] {
            let mut t = Telling::of(Some("s1".into()), true);
            t.told("s1", role("a"));
            t.instructions(here_for(role("b")));
            written(&mut t);
            t.hear(&AgentEvent::turn_failed("no answer"));
            assert_eq!(t.state().1, Told::Yes(role("a")));
            let at = t.take_refused().unwrap().at;
            assert!(t.waits());
            t.looked("s1", at, kept);
            assert!(!t.waits());
            assert_eq!(written(&mut t) == "WORK", kept);
        }
    }

    #[test]
    fn a_change_brings_no_open_work_that_aged_and_not_all_of_the_instructions() {
        let mut t = telling();
        t.told("s1", role("a"));
        t.instructions(here_for(Some(Part::Lead)));
        assert!(t.is_due() && !t.brings_all());
        t.forget_standing();
        assert_eq!(written(&mut t), "ANEW\n\nWORK");
    }

    #[test]
    fn a_part_is_read_as_it_was_saved() {
        for part in [
            Part::Lead,
            Part::Role(String::new()),
            Part::Role("lead".into()),
        ] {
            assert_eq!(Part::read(&part.saved()), Some(part));
        }
        assert_eq!(Part::read(""), None);
    }
}
