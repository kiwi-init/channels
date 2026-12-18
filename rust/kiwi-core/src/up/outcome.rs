//! Port of packages/core/src/up-outcome.ts: the row `up --json` writes for each seat, and the
//! place suffix the app strips off again.

use serde_json::{Map, Value, json};

pub const PLACE_SUFFIX: &str = ", in ";

/// `placedWhy`: the reason with the tmux place it happened in.
pub fn placed_why(why: &str, place: Option<&str>) -> String {
    match place.filter(|p| !p.is_empty()) {
        Some(p) => format!("{why}{PLACE_SUFFIX}{p}"),
        None => why.to_string(),
    }
}

/// `unplacedWhy`.
pub fn unplaced_why(why: &str, place: Option<&str>) -> String {
    match place.filter(|p| !p.is_empty()) {
        Some(p) if why.ends_with(&format!("{PLACE_SUFFIX}{p}")) => {
            why[..why.len() - PLACE_SUFFIX.len() - p.len()].to_string()
        }
        _ => why.to_string(),
    }
}

const NOT_ANSWERING: &str = "started, but it is not answering: ";
const BY_HAND: &str = "; to start it by hand: ";

/// `notAnsweringWhy`.
pub fn not_answering_why(line: &str, by_hand: &str) -> String {
    format!("{NOT_ANSWERING}{line}{BY_HAND}{by_hand}")
}

/// The start of an outcome row: channel, handle, folder.
pub fn row(channel: &str, handle: &str, folder: &str) -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("channel".into(), json!(channel));
    m.insert("handle".into(), json!(handle));
    m.insert("folder".into(), json!(folder));
    m
}

/// Report ids are 16 to 64 lowercase hex digits.
pub fn is_report_id(id: &str) -> bool {
    (16..=64).contains(&id.len()) && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn placed_and_unplaced() {
        assert_eq!(
            placed_why("restored", Some("kiwi:2")),
            "restored, in kiwi:2"
        );
        assert_eq!(placed_why("restored", None), "restored");
        assert_eq!(
            unplaced_why("restored, in kiwi:2", Some("kiwi:2")),
            "restored"
        );
        assert_eq!(unplaced_why("restored", Some("kiwi:2")), "restored");
        assert!(is_report_id("0123456789abcdef"));
        assert!(!is_report_id("0123456789ABCDEF"));
        assert!(!is_report_id("abc"));
    }
}
