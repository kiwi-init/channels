//! Port of packages/core/src/task-snapshot.ts (all of it is pure).

use serde_json::{Map, Value};

use crate::js;
use crate::membership::inline_text;
use crate::state::types::{SnapshotBase, TaskSnapshot};

pub const SNAPSHOT_DIRTY_SHOWN: usize = 20;
const PATH_MAX: usize = 500;
const BRANCH_MAX: usize = 255;
const SUBJECT_MAX: usize = 200;
const FILE_MAX: usize = 300;

/// What a snapshot says about a checkout (a `TaskSnapshot` without who sent it, and when).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SnapshotFacts {
    pub path: String,
    pub branch: Option<String>,
    pub head: String,
    pub subject: String,
    pub dirty: Vec<String>,
    pub more: Option<i64>,
    pub base: Option<SnapshotBase>,
}

impl From<&TaskSnapshot> for SnapshotFacts {
    fn from(s: &TaskSnapshot) -> Self {
        SnapshotFacts {
            path: s.path.clone(),
            branch: s.branch.clone(),
            head: s.head.clone(),
            subject: s.subject.clone(),
            dirty: s.dirty.clone(),
            more: s.more,
            base: s.base.clone(),
        }
    }
}

fn str_max(x: Option<&Value>, max: usize) -> Option<&str> {
    x?.as_str().filter(|s| js::len(s) <= max)
}

/// `Number.isSafeInteger(x) && x >= 0`.
fn count(x: Option<&Value>) -> Option<f64> {
    let f = x?.as_f64()?;
    (f.fract() == 0.0 && f.abs() <= 9_007_199_254_740_991.0 && f >= 0.0).then_some(f)
}

pub(crate) fn hex_head(h: &str) -> bool {
    (h.len() == 40 || h.len() == 64)
        && h.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn well_formed_snapshot(e: &Map<String, Value>) -> bool {
    let path_ok = str_max(e.get("path"), PATH_MAX).is_some_and(crate::task_place::is_full_path);
    let branch_ok = match e.get("branch") {
        Some(Value::Null) => true,
        b => str_max(b, BRANCH_MAX).is_some_and(|b| !b.is_empty()),
    };
    let head_ok = e.get("head").and_then(Value::as_str).is_some_and(hex_head);
    let subject_ok = str_max(e.get("subject"), SUBJECT_MAX).is_some();
    let dirty_ok = e.get("dirty").and_then(Value::as_array).is_some_and(|d| {
        d.len() <= SNAPSHOT_DIRTY_SHOWN
            && d.iter()
                .all(|f| str_max(Some(f), FILE_MAX).is_some_and(|f| !f.is_empty()))
    });
    let more_ok = match e.get("more") {
        None => true,
        m => count(m).is_some_and(|m| m > 0.0),
    };
    let base_ok = match e.get("base") {
        None => true,
        Some(b) => match b.as_object() {
            Some(b) => {
                str_max(b.get("name"), BRANCH_MAX).is_some_and(|n| !n.is_empty())
                    && count(b.get("ahead")).is_some()
                    && count(b.get("behind")).is_some()
            }
            // An array is an object to `typeof`, but has no name.
            None => false,
        },
    };
    path_ok && branch_ok && head_ok && subject_ok && dirty_ok && more_ok && base_ok
}

pub fn same_facts(a: &SnapshotFacts, b: &SnapshotFacts) -> bool {
    crate::task_place::same_folder(&a.path, &b.path)
        && a.branch == b.branch
        && a.head == b.head
        && a.subject == b.subject
        && a.more.unwrap_or(0) == b.more.unwrap_or(0)
        && a.dirty == b.dirty
        && a.base.as_ref().map(|x| &x.name) == b.base.as_ref().map(|x| &x.name)
        && a.base.as_ref().map(|x| x.ahead) == b.base.as_ref().map(|x| x.ahead)
        && a.base.as_ref().map(|x| x.behind) == b.base.as_ref().map(|x| x.behind)
}

fn files(s: &SnapshotFacts) -> String {
    let named: Vec<String> = s.dirty.iter().map(|f| inline_text(f, 80)).collect();
    let rest = match s.more {
        Some(m) if m != 0 => format!(" and {m} more"),
        _ => String::new(),
    };
    format!("{}{rest}", named.join(", "))
}

pub fn snapshot_lines(s: &SnapshotFacts) -> Vec<String> {
    let place = match s.branch.as_deref().filter(|b| !b.is_empty()) {
        Some(b) => format!("branch {}", inline_text(b, 80)),
        None => "detached HEAD".to_owned(),
    };
    let at = format!(
        "{place} at {} “{}”",
        js::slice_to(&s.head, 9),
        inline_text(&s.subject, 100)
    );
    let base = match &s.base {
        Some(b) => format!(
            ", {} ahead and {} behind {}",
            b.ahead,
            b.behind,
            inline_text(&b.name, 60)
        ),
        None => String::new(),
    };
    vec![
        format!("{at}{base}"),
        if s.dirty.is_empty() {
            "nothing uncommitted in that checkout".to_owned()
        } else {
            format!(
                "uncommitted in that checkout, which may hold others' edits too: {}",
                files(s)
            )
        },
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lines_say_where_the_checkout_stands() {
        let s = SnapshotFacts {
            path: "/w".into(),
            branch: None,
            head: "0123456789abcdef0123456789abcdef01234567".into(),
            subject: "Fix it".into(),
            dirty: vec![],
            more: None,
            base: Some(SnapshotBase {
                name: "main".into(),
                ahead: 2,
                behind: 1,
            }),
        };
        assert_eq!(
            snapshot_lines(&s),
            [
                "detached HEAD at 012345678 “Fix it”, 2 ahead and 1 behind main",
                "nothing uncommitted in that checkout"
            ]
        );
        let other = SnapshotFacts {
            more: Some(0),
            ..s.clone()
        };
        assert!(same_facts(&s, &other));
        assert!(!same_facts(
            &s,
            &SnapshotFacts {
                base: None,
                ..s.clone()
            }
        ));
    }
}
