use super::holds::{Caller, caller, reread, started, unknown_start, with_whom};
use super::send::SendError;
use super::shown::{Look, Looks, Round, Started, UnknownStart, round_of};
use super::state::Session;
use crate::store::Store;
use kiwi_core::membership::inline_text;
use kiwi_core::state::assignments::{decides, seen_by};
use kiwi_core::state::fold::Ev;
use kiwi_core::state::tasks::task_id;
use kiwi_core::state::types::Task;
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

enum Shown {
    Now,
    Older,
    Never,
}

fn word(seen: i64, round: Option<&Round>) -> String {
    match round {
        None => seen.to_string(),
        Some(Round { n, at: None }) => format!("{seen}:{n}"),
        Some(Round { n, at: Some(at) }) => format!("{seen}:{n}@{at}"),
    }
}

fn said(word: &str) -> Option<(i64, Option<Round>)> {
    let Some((seen, round)) = word.split_once(':') else {
        return Some((word.parse().ok()?, None));
    };
    let (n, at) = match round.split_once('@') {
        Some((n, at)) if !at.is_empty() => (n, Some(at.to_string())),
        Some(_) => return None,
        None => (round, None),
    };
    let n = n.parse().ok()?;
    Some((seen.parse().ok()?, Some(Round { n, at })))
}

fn short(at: &str) -> &str {
    let commit = at.len() == 40 && at.bytes().all(|b| b.is_ascii_hexdigit());
    if commit { &at[..SHA_SHOWN] } else { at }
}

fn question(ev: &Value, numbered: i64, task: &Task) -> Question {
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
    let step = ev["step"].as_str();
    let deed = match (ev["op"].as_str(), ev["state"].as_str()) {
        (Some("task.delete"), _) => "Delete".to_string(),
        (Some("task.landed"), _) => match step {
            Some(s) => format!("End step {s} of"),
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
        None => format!("{id}, {owner}"),
    };
    Question {
        text: format!(
            "{deed} {what} (“{}”)?",
            inline_text(&task.title, TITLE_SHOWN)
        ),
        seen: word(seen_by(numbered, task), open.as_ref()),
    }
}

fn standing(numbered: i64, task: &Task) -> String {
    let who = with_whom(task, numbered);
    match round_of(task) {
        Some(r) => format!(
            "{who}, with round {} open at {}",
            r.n,
            r.at.as_deref().unwrap_or("no commit")
        ),
        None => format!("{who}, with no review round open"),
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
        return Shown::Now;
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

fn rejected(text: String) -> SendError {
    SendError::Rejected(text)
}

impl Session {
    pub(super) fn person_decides(
        &self,
        store: &Store,
        numbered: i64,
        task: &Task,
        mut ev: Value,
    ) -> Result<Value, SendError> {
        if !decides(&Ev(&ev)) {
            return Ok(ev);
        }
        let id = task_id(task.id);
        let from = caller();
        let shown = match from.as_ref().and_then(Caller::stated) {
            Some(stated) => {
                let (seen, round) = said(stated).ok_or_else(|| {
                    rejected(format!(
                        "\"{stated}\" isn't what `--seen` takes: use the value Kiwi named for {id}"
                    ))
                })?;
                let looks = Looks::stated(task.id, Look::stated(seen, round));
                shown(&ev, numbered, task, &looks, 0)
            }
            None => match (from.as_ref().and_then(Caller::terminal), started(store)) {
                (_, Started::Unknown(UnknownStart::Unsaid)) => {
                    return Err(unknown_start(UnknownStart::Unsaid, &self.home, task.id));
                }
                (Some(terminal), Started::After(reads)) => {
                    let looks = self.looks(store, &terminal);
                    shown(&ev, numbered, task, &looks, reads)
                }
                (None, _) | (_, Started::Unknown(_)) => Shown::Never,
            },
        };
        match shown {
            Shown::Now => {}
            Shown::Older => {
                return Err(reread("You haven't", &standing(numbered, task), task.id));
            }
            Shown::Never => {
                let question = question(&ev, numbered, task);
                let text = format!(
                    "this terminal hasn't shown {id} as it is now, so nothing was sent. {}. Read it with `kiwi task show {id}` and decide again here, or say that this is what you decide on: `--seen {}`",
                    standing(numbered, task),
                    question.seen
                );
                if let Some(Caller::Command { asked, .. }) = &from {
                    asked.put(question);
                }
                return Err(rejected(text));
            }
        }
        ev["seen"] = json!(seen_by(numbered, task));
        if ev["op"] != "task.landed"
            && let Some(round) = round_of(task)
        {
            ev["round"] = json!(round.n);
            if let Some(at) = round.at {
                ev["at"] = json!(at);
            }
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
            ("12", 12, None),
            ("12:2", 12, Some(round(2, None))),
            ("12:2@abc", 12, Some(round(2, Some("abc")))),
            ("12:3@run:a/b@1", 12, Some(round(3, Some("run:a/b@1")))),
        ] {
            assert_eq!(word(seen, open.as_ref()), text);
            assert_eq!(said(text), Some((seen, open)));
        }
        for bad in ["", "x", "12:", "12:x", "12:2@", ":2@abc"] {
            assert_eq!(said(bad), None, "{bad}");
        }
    }
}
