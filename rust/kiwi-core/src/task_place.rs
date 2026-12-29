use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::js;

const COMPUTER_MAX: usize = 100;
const PATH_MAX: usize = 500;
const BRANCH_MAX: usize = 255;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskPlace {
    pub computer: String,
    pub path: String,
    pub branch: Option<String>,
    pub head: String,
}

fn filled(x: Option<&Value>, max: usize) -> bool {
    x.and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty() && js::len(s) <= max)
}

pub fn is_hold_id(x: &Value) -> bool {
    x.as_str().is_some_and(|s| {
        (8..=64).contains(&s.len())
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}

fn on_a_drive(path: &str) -> bool {
    matches!(path.as_bytes(), [letter, b':', b'/' | b'\\', ..] if letter.is_ascii_alphabetic())
}

pub fn is_full_path(path: &str) -> bool {
    path.starts_with('/') || on_a_drive(path)
}

fn folder_key(path: &str) -> String {
    match on_a_drive(path) {
        true => path[..1].to_ascii_uppercase() + &path[1..].replace('\\', "/"),
        false => path.to_owned(),
    }
}

pub fn same_folder(a: &str, b: &str) -> bool {
    folder_key(a) == folder_key(b)
}

pub fn is_task_place(x: &Value) -> bool {
    let Some(p) = x.as_object() else { return false };
    p.len() == 4
        && filled(p.get("computer"), COMPUTER_MAX)
        && filled(p.get("path"), PATH_MAX)
        && p.get("path")
            .and_then(Value::as_str)
            .is_some_and(is_full_path)
        && (p.get("branch") == Some(&Value::Null) || filled(p.get("branch"), BRANCH_MAX))
        && p.get("head")
            .and_then(Value::as_str)
            .is_some_and(crate::task_snapshot::hex_head)
}
