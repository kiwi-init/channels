//! Port of packages/core/src/state/checks.ts. `CheckState` and `CheckAnswer` live in
//! `state::types`.

use crate::serde_util::OMap;
use crate::state::shims_c::{CheckAsk, choice_in};
use crate::state::types::{CheckAnswer, CheckState};

/// `checkFrom`: a check copied field by field (the Rust type holds nothing else).
pub fn check_from(c: &CheckState) -> CheckState {
    c.clone()
}

pub fn check_passed(c: &CheckState) -> bool {
    c.closed.is_none() && c.superseded_by.is_none() && c.answer.as_ref().is_some_and(|a| a.pass)
}

pub fn replace_refusal(
    checks: &OMap<i64, CheckState>,
    seq: i64,
    from: &str,
    check: Option<&CheckAsk>,
) -> Option<String> {
    let id = check?.replaces?;
    let was = match checks.get(&id) {
        Some(was) if id < seq => was,
        _ => return Some(format!("#{id} isn't a check to replace")),
    };
    if was.by != from {
        return Some("a check replaces only a check its own asker made".to_owned());
    }
    if was.closed.is_some() || was.superseded_by.is_some() {
        return Some(format!("#{id} is already closed or replaced"));
    }
    None
}

/// The parts of an ask that open a check.
#[derive(Clone, Copy, Debug)]
pub struct CheckMessage<'a> {
    pub seq: i64,
    pub from: &'a str,
    pub choices: Option<&'a [String]>,
    pub holds: Option<&'a [i64]>,
    pub check: Option<&'a CheckAsk>,
}

pub fn open_check(checks: &mut OMap<i64, CheckState>, m: CheckMessage) -> Option<i64> {
    let check = m.check?;
    let choices = m.choices.filter(|c| !c.is_empty())?;
    let replaces = check.replaces;
    let mut was_seq = None;
    if let Some(was) = replaces.and_then(|r| checks.get_mut(&r)) {
        was.superseded_by = Some(m.seq);
        was_seq = Some(was.seq);
    }
    checks.insert(
        m.seq,
        CheckState {
            seq: m.seq,
            by: m.from.to_owned(),
            phase: check.phase,
            decider: check.decider.clone(),
            choices: choices.to_vec(),
            holds: m.holds.map(<[i64]>::to_vec).unwrap_or_default(),
            replaces,
            answer: None,
            answers: None,
            closed: None,
            superseded_by: None,
        },
    );
    was_seq
}

pub fn answer_checks(
    checks: &mut OMap<i64, CheckState>,
    seq: i64,
    from: &str,
    body: &str,
    re: Option<&[i64]>,
    owner: Option<&str>,
) {
    for id in re.unwrap_or(&[]) {
        let Some(c) = checks.get_mut(id) else {
            continue;
        };
        if c.closed.is_some() || c.superseded_by.is_some() {
            continue;
        }
        if from != c.decider && Some(from) != owner {
            continue;
        }
        let Some(choice) = choice_in(body, &c.choices).filter(|c| !c.is_empty()) else {
            continue;
        };
        let answer = CheckAnswer {
            pass: c.choices.first() == Some(&choice),
            choice,
            by: from.to_owned(),
            seq,
        };
        c.answers.get_or_insert_with(Vec::new).push(answer.clone());
        c.answer = Some(answer);
    }
}

pub fn close_check(checks: &mut OMap<i64, CheckState>, ask: i64, seq: i64) {
    if let Some(c) = checks.get_mut(&ask) {
        if c.closed.is_none() {
            c.closed = Some(seq);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::shims_c::CheckArtifact;
    use crate::state::types::CheckPhase;

    fn ask(replaces: Option<i64>) -> CheckAsk {
        CheckAsk {
            phase: CheckPhase::PreShip,
            decider: "ana".into(),
            artifact: CheckArtifact::Run { id: "ci".into() },
            replaces,
        }
    }

    #[test]
    fn a_check_opens_is_answered_replaced_and_closed() {
        let mut checks = OMap::new();
        let choices = vec!["A: ship".to_owned(), "B: hold".to_owned()];
        let first = ask(None);
        let m = |seq, check| CheckMessage {
            seq,
            from: "dev",
            choices: Some(&choices),
            holds: Some(&[7]),
            check,
        };
        assert_eq!(open_check(&mut checks, m(5, Some(&first))), None);
        assert_eq!(open_check(&mut checks, m(6, None)), None);
        assert_eq!(checks.len(), 1);
        // Only the decider or the owner answers, by the option or its letter.
        answer_checks(&mut checks, 8, "bob", "A", Some(&[5]), Some("jow"));
        assert!(!check_passed(&checks[&5]));
        answer_checks(&mut checks, 9, "ana", " a ", Some(&[5]), None);
        assert!(checks[&5].answer.is_none());
        answer_checks(&mut checks, 10, "jow", "A", Some(&[5]), Some("jow"));
        assert!(check_passed(&checks[&5]));
        answer_checks(&mut checks, 11, "ana", "B: hold", Some(&[5]), None);
        assert!(!check_passed(&checks[&5]));
        assert_eq!(checks[&5].answers.as_ref().map(Vec::len), Some(2));
        // A replacement names a check its own asker made, still open.
        let second = ask(Some(5));
        assert_eq!(replace_refusal(&checks, 12, "dev", Some(&second)), None);
        assert_eq!(
            replace_refusal(&checks, 12, "bob", Some(&second)).as_deref(),
            Some("a check replaces only a check its own asker made")
        );
        assert_eq!(
            replace_refusal(&checks, 4, "dev", Some(&second)).as_deref(),
            Some("#5 isn't a check to replace")
        );
        assert_eq!(open_check(&mut checks, m(12, Some(&second))), Some(5));
        assert_eq!(checks[&5].superseded_by, Some(12));
        assert_eq!(
            replace_refusal(&checks, 13, "dev", Some(&second)).as_deref(),
            Some("#5 is already closed or replaced")
        );
        close_check(&mut checks, 12, 14);
        close_check(&mut checks, 12, 15);
        assert_eq!(checks[&12].closed, Some(14));
        assert_eq!(check_from(&checks[&12]), checks[&12]);
    }
}
