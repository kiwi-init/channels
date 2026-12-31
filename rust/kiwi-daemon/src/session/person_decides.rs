use super::holds::{
    Caller, caller, never_printed, reread, started, unknown_start, with_whom, words_of,
};
use super::send::SendError;
use super::shown::{Looks, Round, Started, UnknownStart, round_of};
use super::state::Session;
use crate::store::Store;
use kiwi_core::membership::inline_text;
use kiwi_core::prs::{open_heads, pr_of_task};
use kiwi_core::state::assignments::{ends, first_approval, landing_step, seen_by};
use kiwi_core::state::fold::Ev;
use kiwi_core::state::tasks::task_id;
use kiwi_core::state::types::{ChannelState, LandingStep, PrState, Task};
use kiwi_core::steps::{current_step, well_formed_step_id};
use kiwi_ipc::Question;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};

const SHA_SHOWN: usize = 9;
const TITLE_SHOWN: i64 = 80;

#[derive(Clone, Debug, Default)]
pub struct Asked(Arc<Mutex<Option<Question>>>);

impl Asked {
    fn put(&self, question: Question) {
        *self.0.lock().unwrap_or_else(|p| p.into_inner()) = Some(question);
    }

    pub fn take(&self) -> Option<Question> {
        self.0.lock().unwrap_or_else(|p| p.into_inner()).take()
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Target {
    Owner,
    Head(String),
    Round(Round),
    Step(String),
}

enum Shown {
    Now,
    Older,
    Never,
}

fn word(seen: i64, target: &Target) -> String {
    match target {
        Target::Owner => seen.to_string(),
        Target::Head(at) => format!("{seen}:@{at}"),
        Target::Round(Round { n, at: None }) => format!("{seen}:{n}"),
        Target::Round(Round { n, at: Some(at) }) => format!("{seen}:{n}@{at}"),
        Target::Step(step) => format!("{seen}:{step}"),
    }
}

fn said(word: &str) -> Option<(i64, Target)> {
    let Some((seen, round)) = word.split_once(':') else {
        return Some((word.parse().ok()?, Target::Owner));
    };
    if well_formed_step_id(&json!(round)) {
        return Some((seen.parse().ok()?, Target::Step(round.to_string())));
    }
    if let Some(at) = round.strip_prefix('@') {
        let head = Some(at.to_string()).filter(|a| !a.is_empty())?;
        return Some((seen.parse().ok()?, Target::Head(head)));
    }
    let (n, at) = match round.split_once('@') {
        Some((n, at)) if !at.is_empty() => (n, Some(at.to_string())),
        Some(_) => return None,
        None => (round, None),
    };
    let n = n.parse().ok()?;
    Some((seen.parse().ok()?, Target::Round(Round { n, at })))
}

fn short(at: &str) -> &str {
    let commit = at.len() == 40 && at.bytes().all(|b| b.is_ascii_hexdigit());
    if commit { &at[..SHA_SHOWN] } else { at }
}

fn step_now<'a>(ev: &Value, task: &'a Task) -> Option<&'a LandingStep> {
    if ends(&Ev(ev)) {
        return landing_step(task);
    }
    current_step(task.steps.as_deref()).filter(|s| ev["step"] == json!(s.id))
}

fn question(ev: &Value, numbered: i64, task: &Task, head: Option<&str>) -> Question {
    let id = task_id(task.id);
    let open = round_of(task);
    let owner = match task.owner.as_deref().filter(|o| !o.is_empty()) {
        Some(o) => format!("owner {o}"),
        None => "no owner".into(),
    };
    let at = |r: &Round| {
        let at = r.at.as_deref().map_or("no commit", short);
        format!("at {at}")
    };
    let step = step_now(ev, task);
    let deed = match (ev["op"].as_str(), ev["state"].as_str()) {
        (Some("task.delete"), _) => "Delete".to_string(),
        (Some("task.landed"), _) => match step {
            Some(s) => format!("End step {} of", words_of(s)),
            None => "End the landing of".into(),
        },
        _ if ev["verdict"] == "approved" => "Approve".into(),
        _ if ev["verdict"] == "rejected" => "Send back".into(),
        (_, Some("cancelled")) => "Cancel".into(),
        _ if ev.get("close").is_some() => "Close".into(),
        _ => "Finish".into(),
    };
    let what = match &open {
        Some(r) if ev.get("verdict").is_some() => {
            format!("round {} of {id} {}, {owner}", r.n, at(r))
        }
        Some(r) => format!("{id}, {owner}, with round {} open {}", r.n, at(r)),
        None => match (step.filter(|_| ev["op"] != "task.landed"), head) {
            (Some(s), _) => format!("{id}, {owner}, at step {}", words_of(s)),
            (None, Some(h)) => format!("{id} at {}, {owner}", short(h)),
            (None, None) => format!("{id}, {owner}"),
        },
    };
    Question {
        text: format!(
            "{deed} {what} (“{}”)?",
            inline_text(&task.title, TITLE_SHOWN)
        ),
        seen: word(
            seen_by(numbered, task),
            &match (step, open) {
                (Some(s), _) => Target::Step(s.id.clone()),
                (None, Some(r)) => Target::Round(r),
                (None, None) => match head {
                    Some(h) => Target::Head(h.to_string()),
                    None => Target::Owner,
                },
            },
        ),
    }
}

fn standing(ev: &Value, numbered: i64, task: &Task, head: Option<&str>) -> String {
    let who = with_whom(task, numbered);
    if let Some(step) = step_now(ev, task) {
        return format!("{who}, at step {}", words_of(step));
    }
    match round_of(task) {
        Some(r) => format!(
            "{who}, with round {} open at {}",
            r.n,
            r.at.as_deref().unwrap_or("no commit")
        ),
        None => match head {
            Some(h) => format!("{who}, at {h}, with no review round open"),
            None => format!("{who}, with no review round open"),
        },
    }
}

fn shown(ev: &Value, numbered: i64, task: &Task, looks: &Looks, reads: i64) -> Shown {
    if !looks.saw(numbered, task, reads) {
        return match looks.any(task.id, reads) {
            true => Shown::Older,
            false => Shown::Never,
        };
    }
    if ev["op"] == "task.landed" {
        let Some(step) = step_now(ev, task) else {
            return Shown::Now;
        };
        return match looks.step_shown(task.id, reads) {
            Some(Some(shown)) if shown == step.id => Shown::Now,
            Some(_) => Shown::Older,
            None => Shown::Never,
        };
    }
    if ends(&Ev(ev)) {
        let step = landing_step(task).map(|s| s.id.as_str());
        match looks.landing_shown(task.id, reads) {
            Some(shown) if shown == step => {}
            Some(_) => return Shown::Older,
            None if step.is_none() => {}
            None => return Shown::Never,
        }
    }
    let open = round_of(task);
    let judged = ev["round"].as_i64();
    if judged.is_some() && judged != open.as_ref().map(|r| r.n) {
        return Shown::Older;
    }
    match looks.round_shown(task.id, reads) {
        Some(round) if round == open => Shown::Now,
        Some(_) => Shown::Older,
        None if open.is_none() => Shown::Now,
        None => Shown::Never,
    }
}

enum Commit {
    Named(String),
    Offered(String),
    Other(String),
}

impl Commit {
    fn text(&self) -> &str {
        match self {
            Commit::Named(at) | Commit::Offered(at) | Commit::Other(at) => at,
        }
    }
}

fn commit_of(
    id: &str,
    heads: &[String],
    ended: Option<PrState>,
    said: Option<&str>,
    at: Option<&str>,
) -> Result<Commit, SendError> {
    let clash = said.is_some() && at.is_some() && said != at;
    match (said.or(at), heads) {
        (Some(c), []) if at.is_none() => Err(rejected(format!(
            "{id} was shown at {c}, and its pull request {}, so nothing was sent: look at it again with `kiwi task show {id}`, then decide",
            match ended {
                Some(PrState::Closed) => "is closed now",
                Some(PrState::Merged) => "has merged since",
                Some(PrState::Open) | None => "isn't open there any more",
            }
        ))),
        (Some(c), []) if !clash => Ok(Commit::Named(c.to_string())),
        (Some(c), []) => Ok(Commit::Other(c.to_string())),
        (Some(c), _) if !clash && heads.iter().any(|h| h == c) => Ok(Commit::Named(c.to_string())),
        (Some(_), _) => Ok(Commit::Other(heads.join(" and "))),
        (None, [head]) => Ok(Commit::Offered(head.clone())),
        (None, []) => Err(rejected(format!(
            "{id} lands in steps and no commit is known for it, so nothing was sent: open a review round first with `kiwi task review {id} --at COMMIT`, or name the commit you approve with `--at COMMIT`"
        ))),
        (None, _) => Err(rejected(format!(
            "{id} has open pull requests at {}, so nothing was sent: name the commit you approve with `--at COMMIT`",
            heads.join(" and ")
        ))),
    }
}

fn rejected(text: String) -> SendError {
    SendError::Rejected(text)
}

impl Session {
    pub(super) fn person_decides(
        &self,
        store: &Store,
        state: &ChannelState,
        numbered: i64,
        task: &Task,
        mut ev: Value,
    ) -> Result<Value, SendError> {
        let id = task_id(task.id);
        let from = caller();
        let at = ev["at"].as_str().map(str::trim).filter(|a| !a.is_empty());
        let at = at.map(str::to_string);
        let first = first_approval(task, &Ev(&ev));
        let stated = match from.as_ref().and_then(Caller::stated) {
            Some(stated) => Some(said(stated).ok_or_else(|| {
                rejected(format!(
                    "\"{stated}\" isn't what `--seen` takes: use the value Kiwi named for {id}"
                ))
            })?),
            None => None,
        };
        let commit = match first {
            true => {
                let prefix = state.branch_prefix.as_deref();
                let heads = open_heads(&state.github, prefix, task);
                let ended = pr_of_task(&state.github, prefix, task).map(|pr| pr.state);
                let said = match &stated {
                    Some((_, Target::Head(head))) => Some(head.as_str()),
                    _ => None,
                };
                Some(commit_of(&id, &heads, ended, said, at.as_deref())?)
            }
            false => None,
        };
        let head = commit.as_ref().map(Commit::text);
        let mut printed = true;
        let shown = match stated {
            Some((seen, target)) => {
                let stepless = !matches!(target, Target::Step(_));
                let misplaced = match target {
                    Target::Head(_) => !first,
                    Target::Step(_) => step_now(&ev, task).is_none(),
                    Target::Owner | Target::Round(_) => false,
                };
                let (round, step) = match target {
                    Target::Owner | Target::Head(_) => (None, None),
                    Target::Round(r) => (Some(r), None),
                    Target::Step(s) => (None, Some(s)),
                };
                let looks = Looks::stated(task.id, seen, round, step);
                match shown(&ev, numbered, task, &looks, 0) {
                    Shown::Older if stepless && step_now(&ev, task).is_some() => Shown::Never,
                    Shown::Now if misplaced => Shown::Never,
                    other => other,
                }
            }
            None => match (from.as_ref().and_then(Caller::terminal), started(store)) {
                (_, Started::Unknown(UnknownStart::Unsaid)) => {
                    return Err(unknown_start(UnknownStart::Unsaid, &self.home, task.id));
                }
                (Some(terminal), Started::After(reads)) => {
                    let looks = self.looks(store, &terminal);
                    printed = looks.printed(task.id);
                    shown(&ev, numbered, task, &looks, reads)
                }
                (Some(terminal), Started::Unknown(_)) => {
                    printed = self.looks(store, &terminal).printed(task.id);
                    Shown::Never
                }
                (None, _) => Shown::Never,
            },
        };
        let shown = match (&commit, shown) {
            (Some(Commit::Other(_)), _) => Shown::Older,
            (Some(Commit::Offered(_)), Shown::Now) => Shown::Never,
            (_, shown) => shown,
        };
        match shown {
            Shown::Now => {}
            Shown::Older => {
                return Err(reread(
                    "You haven't",
                    &standing(&ev, numbered, task, head),
                    task.id,
                    printed,
                ));
            }
            Shown::Never => {
                let question = question(&ev, numbered, task, head);
                let read = match printed {
                    true => "Read".to_string(),
                    false => format!("{}. Then read", never_printed(task.id)),
                };
                let text = format!(
                    "this terminal hasn't shown {id} as it is now, so nothing was sent. {}. {read} it with `kiwi task show {id}` and decide again here, or say that this is what you decide on: `--seen {}`",
                    standing(&ev, numbered, task, head),
                    question.seen
                );
                if let Some(Caller::Command { asked, .. }) = &from {
                    asked.put(question);
                }
                return Err(rejected(text));
            }
        }
        ev["seen"] = json!(seen_by(numbered, task));
        if let Some(head) = head {
            ev["at"] = json!(head);
        }
        if ev["op"] != "task.landed"
            && let Some(round) = round_of(task)
        {
            ev["round"] = json!(round.n);
            if let Some(at) = round.at {
                ev["at"] = json!(at);
            }
        }
        if let Some(step) = step_now(&ev, task).map(|s| s.id.clone()) {
            ev["step"] = json!(step);
        }
        Ok(ev)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_a_question_names_reads_back_as_the_same_round() {
        let round = |n, at: Option<&str>| Round {
            n,
            at: at.map(str::to_string),
        };
        for (text, seen, open) in [
            ("12", 12, Target::Owner),
            ("12:2", 12, Target::Round(round(2, None))),
            ("12:2@abc", 12, Target::Round(round(2, Some("abc")))),
            (
                "12:3@run:a/b@1",
                12,
                Target::Round(round(3, Some("run:a/b@1"))),
            ),
            ("12:s2", 12, Target::Step("s2".into())),
            ("12:@abc", 12, Target::Head("abc".into())),
        ] {
            assert_eq!(word(seen, &open), text);
            assert_eq!(said(text), Some((seen, open)));
        }
        for bad in [
            "", "x", "12:", "12:x", "12:2@", ":2@abc", "12:s", ":s1", "12:@",
        ] {
            assert_eq!(said(bad), None, "{bad}");
        }
    }
}
