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
    runs: bool,
    worked: bool,
    wrote: Option<String>,
}

#[derive(Debug, Default)]
pub struct Telling {
    now: Instructions,
    session: Option<String>,
    told: bool,
    carrier: Option<Carrier>,
    refused: Option<Refused>,
    looks_back: bool,
    looked_for: Option<SystemTime>,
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

    pub(crate) fn told(&mut self, session: &str) {
        self.told |= self.session.as_deref() == Some(session);
    }

    /// Nothing is written while the daemon looks whether the program kept a refused prompt.
    pub(crate) fn waits(&self) -> bool {
        self.looked_for.is_some()
    }

    pub(crate) fn looked(&mut self, session: &str, at: SystemTime, kept: bool) {
        if kept {
            self.told(session);
        }
        self.looked_for = self.looked_for.filter(|waited| *waited != at);
    }

    /// The session, and whether it has its instructions.
    pub(crate) fn state(&self) -> (Option<String>, bool) {
        (self.session.clone(), self.told)
    }

    pub(crate) fn take_refused(&mut self) -> Option<Refused> {
        self.refused.take()
    }

    /// Whether the next prompt that is written brings the instructions.
    pub(crate) fn is_due(&self) -> bool {
        !self.told && self.carrier.is_none() && !self.now.text.is_empty()
    }

    pub(crate) fn is_known(&self) -> bool {
        self.told || self.carrier.is_some()
    }

    pub(crate) fn complete(&mut self, prompt: &mut String) -> bool {
        if !self.is_due() {
            return false;
        }
        let parts = [self.now.text.as_str(), prompt.as_str()];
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
            self.told &= before.is_none_or(|before| before == *session_id);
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
            true => self.told = true,
            false => {
                self.looked_for = self.looks_back.then_some(c.refused.at);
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
        self.told = false;
        self.looked_for = None;
    }

    /// What aged while the agent was away is left out: a reminder says it as it is now.
    pub(crate) fn forget_standing(&mut self) {
        let old = std::mem::take(&mut self.now.standing);
        if !old.is_empty() {
            let text = &self.now.text;
            self.now.text =
                text.replacen(&format!("\n\n{old}"), "", 1)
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
            assert_eq!(t.state(), (Some("s1".into()), told), "{events:?}");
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
            assert!(!t.state().1);
            cut(&mut t);
            t.hear(&AgentEvent::turn_failed("busy"));
            assert!(!t.state().1);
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
                standing: String::new(),
            });
            written(&mut t);
            t.hear(&AgentEvent::turn_failed("no answer"));
            let at = t.take_refused().unwrap().at;
            assert!(t.waits());
            t.looked("s1", at - std::time::Duration::from_secs(1), false);
            assert!(t.waits(), "that was an earlier prompt");
            t.looked(session, at, kept);
            assert!(!t.waits());
            assert_eq!(t.state().1, kept && session == "s1");
        }
    }

    #[test]
    fn a_turn_before_the_one_with_the_instructions_proves_nothing() {
        let mut t = telling();
        written(&mut t);
        t.carrier_runs(false);
        t.hear(&AgentEvent::tool("1", "Bash", "ls"));
        t.hear(&AgentEvent::turn_ok());
        assert!(!t.state().1);
        t.lost();
        assert!(!t.state().1);
        assert!(t.is_due());
    }

    #[test]
    fn another_session_was_told_nothing() {
        let started = |id: &str| AgentEvent::started(id, None);
        let mut t = telling();
        t.told("s0");
        assert!(t.is_due());
        t.told("s1");
        t.hear(&started("s1"));
        assert!(!t.is_due());
        t.hear(&started("s2"));
        assert!(t.is_due());
        t.told("s2");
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
}
