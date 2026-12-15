//! Port of packages/core/src/checks.ts.
//!
//! A check: a person asked to pass a piece of work (a PR head, a run, a published
//! package) before or after it ships.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::js;
pub use crate::state::types::CheckPhase;

pub const CHECK_PHASES: [CheckPhase; 2] = [CheckPhase::PreShip, CheckPhase::Post];

impl CheckPhase {
    pub fn as_str(self) -> &'static str {
        match self {
            CheckPhase::PreShip => "pre-ship",
            CheckPhase::Post => "post",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum CheckArtifact {
    Pr { repo: String, pr: i64, sha: String },
    Run { id: String },
    Npm { pkg: String, version: String },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckAsk {
    pub phase: CheckPhase,
    pub decider: String,
    pub artifact: CheckArtifact,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaces: Option<i64>,
}

/// `Number.MAX_SAFE_INTEGER`.
pub const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

/// `Number.isSafeInteger(x)` for a JSON value, as the i64 it is.
pub fn safe_integer(v: Option<&Value>) -> Option<i64> {
    let v = v?;
    let i = if let Some(i) = v.as_i64() {
        i
    } else {
        let f = v.as_f64()?;
        if !f.is_finite() || f.trunc() != f || f.abs() > MAX_SAFE_INTEGER as f64 {
            return None;
        }
        f as i64
    };
    (i.abs() <= MAX_SAFE_INTEGER).then_some(i)
}

/// `\w`: an ASCII letter, digit or underscore.
pub(crate) fn word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// `^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$`
fn is_repo(s: &str) -> bool {
    let part = |p: &str| {
        (1..=100).contains(&p.len()) && p.chars().all(|c| word(c) || c == '.' || c == '-')
    };
    match s.split_once('/') {
        Some((owner, name)) => part(owner) && part(name),
        None => false,
    }
}

/// `^[0-9a-f]{40}$`
fn is_full_sha(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// `^[\w.:/@+-]{1,200}$`
fn is_run_id(s: &str) -> bool {
    (1..=200).contains(&s.len())
        && s.chars()
            .all(|c| word(c) || matches!(c, '.' | ':' | '/' | '@' | '+' | '-'))
}

/// `[a-z0-9][\w.-]*`
fn npm_part(s: &str) -> bool {
    let mut cs = s.chars();
    cs.next()
        .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && cs.all(|c| word(c) || c == '.' || c == '-')
}

/// `^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$`
fn is_npm_name(s: &str) -> bool {
    match s.strip_prefix('@') {
        Some(rest) => match rest.split_once('/') {
            Some((scope, name)) => npm_part(scope) && npm_part(name),
            None => false,
        },
        None => npm_part(s),
    }
}

/// `^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$`
fn is_version(s: &str) -> bool {
    let digits = |p: &str| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit());
    let mut parts = s.splitn(3, '.');
    let (Some(major), Some(minor), Some(rest)) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    if !digits(major) || !digits(minor) {
        return false;
    }
    let end = rest
        .find(|c: char| !c.is_ascii_digit())
        .unwrap_or(rest.len());
    if end == 0 {
        return false;
    }
    let tail = &rest[end..];
    if tail.is_empty() {
        return true;
    }
    let mut cs = tail.chars();
    matches!(cs.next(), Some('-' | '+'))
        && !cs.as_str().is_empty()
        && cs.all(|c| word(c) || c == '.' || c == '-')
}

/// `^[\w.-]{1,50}$`
fn is_name(s: &str) -> bool {
    (1..=50).contains(&s.len()) && s.chars().all(|c| word(c) || c == '.' || c == '-')
}

pub fn well_formed_run_id(x: &Value) -> bool {
    x.as_str().is_some_and(is_run_id)
}

pub fn run_pin(id: &str) -> String {
    format!("run:{id}")
}

fn record(x: &Value) -> Option<&Map<String, Value>> {
    x.as_object()
}

pub fn well_formed_artifact(x: &Value) -> bool {
    let Some(a) = record(x) else { return false };
    let s = |k: &str| a.get(k).and_then(Value::as_str);
    match a.get("kind").and_then(Value::as_str) {
        Some("pr") => {
            a.len() == 4
                && s("repo").is_some_and(is_repo)
                && safe_integer(a.get("pr")).is_some_and(|n| n > 0)
                && s("sha").is_some_and(is_full_sha)
        }
        Some("run") => a.len() == 2 && a.get("id").is_some_and(well_formed_run_id),
        Some("npm") => {
            a.len() == 3
                && s("pkg").is_some_and(|p| js::len(p) <= 214 && is_npm_name(p))
                && s("version").is_some_and(|v| js::len(v) <= 100 && is_version(v))
        }
        _ => false,
    }
}

pub fn well_formed_check(x: &Value) -> bool {
    let Some(c) = record(x) else { return false };
    let replaces = c.get("replaces");
    let replaces_ok = replaces.is_none() || safe_integer(replaces).is_some_and(|n| n > 0);
    c.len() == (if replaces.is_none() { 3 } else { 4 })
        && replaces_ok
        && c.get("phase")
            .and_then(Value::as_str)
            .is_some_and(|p| CHECK_PHASES.iter().any(|x| x.as_str() == p))
        && c.get("decider")
            .and_then(Value::as_str)
            .is_some_and(is_name)
        && c.get("artifact").is_some_and(well_formed_artifact)
}

const ARTIFACT_USAGE: &str =
    "--artifact pr:owner/repo#N@SHA (the full 40-character head), run:ID or npm:package@version";

/// `Number(digits)` for a run of ASCII digits: None past `MAX_SAFE_INTEGER`, where
/// JavaScript's value would fail `isSafeInteger` anyway.
fn safe_digits(d: &str) -> Option<i64> {
    let t = d.trim_start_matches('0');
    if t.len() > 16 {
        return None;
    }
    let n: i64 = if t.is_empty() { 0 } else { t.parse().ok()? };
    (n <= MAX_SAFE_INTEGER).then_some(n)
}

/// `^([^#\s]+)#(\d+)@([0-9a-f]{40})$`
fn pr_parts(rest: &str) -> Option<(&str, &str, &str)> {
    let (repo, tail) = rest.split_once('#')?;
    if repo.is_empty() || repo.chars().any(js::is_space) {
        return None;
    }
    let (num, sha) = tail.split_once('@')?;
    if num.is_empty() || !num.bytes().all(|b| b.is_ascii_digit()) || !is_full_sha(sha) {
        return None;
    }
    Some((repo, num, sha))
}

/// An artifact as typed: `pr:owner/repo#N@SHA`, `run:ID` or `npm:package@version`; or
/// the usage, naming what was typed.
pub fn parse_artifact(spec: &str) -> Result<CheckArtifact, String> {
    let said = js::trim(spec);
    let colon = said.find(':');
    let kind = match colon {
        Some(i) if i > 0 => &said[..i],
        _ => "",
    };
    let rest = match colon {
        Some(i) => &said[i + 1..],
        None => said,
    };
    let at = rest.rfind('@');
    let artifact = match kind {
        "pr" => pr_parts(rest).and_then(|(repo, num, sha)| {
            // A number past the safe range reads as unsafe: not well-formed.
            safe_digits(num).map(|pr| CheckArtifact::Pr {
                repo: repo.into(),
                pr,
                sha: sha.into(),
            })
        }),
        "run" => Some(CheckArtifact::Run { id: rest.into() }),
        "npm" => match at {
            Some(at) if at > 0 => Some(CheckArtifact::Npm {
                pkg: rest[..at].into(),
                version: rest[at + 1..].into(),
            }),
            _ => None,
        },
        _ => None,
    };
    match artifact {
        Some(a) if well_formed_artifact(&serde_json::to_value(&a).unwrap_or(Value::Null)) => Ok(a),
        _ => Err(format!("{ARTIFACT_USAGE}, not \"{said}\"")),
    }
}

/// `^([A-Z])\s*[:.)-]`: the letter a choice is marked with, as in "A: ship it".
fn letter_of(choice: &str) -> Option<char> {
    let mut cs = choice.chars();
    let letter = cs.next().filter(char::is_ascii_uppercase)?;
    let rest = cs.as_str().trim_start_matches(js::is_space);
    matches!(rest.chars().next(), Some(':' | '.' | ')' | '-')).then_some(letter)
}

/// The choice a reply picks: one said exactly, or the one marked with the letter it
/// starts with.
pub fn choice_in<'a>(body: &str, choices: &'a [String]) -> Option<&'a String> {
    let said = js::trim(body);
    let exact = choices.iter().find(|c| js::trim(c) == said);
    if let Some(e) = exact {
        if !e.is_empty() {
            return Some(e);
        }
    }
    // `^([A-Z])(?:\s*[:.)-]|\s*$)`
    let mut cs = said.chars();
    let letter = cs.next().filter(char::is_ascii_uppercase)?;
    let rest = cs.as_str().trim_start_matches(js::is_space);
    if !(rest.is_empty() || matches!(rest.chars().next(), Some(':' | '.' | ')' | '-'))) {
        return None;
    }
    choices.iter().find(|c| letter_of(c) == Some(letter))
}

#[cfg(test)]
mod tests {
    //! Ported from test/checks.test.ts (the pure parts), and written from checks.ts.
    use super::*;
    use serde_json::json;

    const SHA: &str = "1be7a28f3c4d5e6f708192a3b4c5d6e7f8091a2b";

    #[test]
    fn a_pr_needs_its_repo_number_and_full_head_sha_a_run_its_id_npm_a_package_and_version() {
        assert_eq!(
            parse_artifact(&format!("pr:kiwi-init/channels#1796@{SHA}")),
            Ok(CheckArtifact::Pr {
                repo: "kiwi-init/channels".into(),
                pr: 1796,
                sha: SHA.into()
            })
        );
        assert!(
            parse_artifact("pr:kiwi-init/channels#1796@1be7a28")
                .unwrap_err()
                .starts_with("--artifact pr:")
        );
        assert_eq!(
            parse_artifact("run:deploy-api-42"),
            Ok(CheckArtifact::Run {
                id: "deploy-api-42".into()
            })
        );
        assert_eq!(
            parse_artifact("npm:@scope/lib@1.2.3"),
            Ok(CheckArtifact::Npm {
                pkg: "@scope/lib".into(),
                version: "1.2.3".into()
            })
        );
        assert!(
            parse_artifact("npm:lib")
                .unwrap_err()
                .starts_with("--artifact pr:")
        );
        assert_eq!(
            parse_artifact("tag:v1.2.3").unwrap_err(),
            format!("{ARTIFACT_USAGE}, not \"tag:v1.2.3\"")
        );
    }

    #[test]
    fn a_check_needs_a_phase_a_decider_and_a_well_formed_artifact() {
        let kde = json!({"phase": "pre-ship", "decider": "kde", "artifact": {"kind": "pr", "repo": "o/r", "pr": 1, "sha": SHA}});
        assert!(well_formed_check(&kde));
        let with = |k: &str, v: Value| {
            let mut c = kde.clone();
            c.as_object_mut().unwrap().insert(k.into(), v);
            c
        };
        assert!(!well_formed_check(&with(
            "artifact",
            json!({"kind": "pr", "repo": "o/r", "pr": 1, "sha": "abc1234"})
        )));
        assert!(!well_formed_check(&with("phase", json!("later"))));
        assert!(!well_formed_check(&with(
            "artifact",
            json!({"kind": "tag", "name": "v1"})
        )));
        assert!(well_formed_check(&with("replaces", json!(3))));
        assert!(!well_formed_check(&with("replaces", json!(0))));
        assert!(!well_formed_check(&with("extra", json!(0))));
    }

    #[test]
    fn a_reply_picks_a_choice_exactly_or_by_its_letter() {
        let choices: Vec<String> = ["A: ship it", "B) wait", "no"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(choice_in(" no ", &choices).map(String::as_str), Some("no"));
        assert_eq!(
            choice_in("A", &choices).map(String::as_str),
            Some("A: ship it")
        );
        assert_eq!(
            choice_in("B - why not", &choices).map(String::as_str),
            Some("B) wait")
        );
        assert_eq!(choice_in("Bad", &choices), None);
        assert_eq!(choice_in("C", &choices), None);
        assert_eq!(run_pin("x"), "run:x");
    }

    #[test]
    fn safe_integers_read_like_javascript() {
        assert_eq!(safe_integer(Some(&json!(5.0))), Some(5));
        assert_eq!(safe_integer(Some(&json!(5.5))), None);
        assert_eq!(safe_integer(Some(&json!(9_007_199_254_740_992_i64))), None);
        assert_eq!(safe_integer(Some(&json!("5"))), None);
        assert!(is_version("1.2.3-rc.1"));
        assert!(!is_version("1.2.3-"));
        assert!(!is_version("1.2"));
        assert!(is_npm_name("@a/b.c"));
        assert!(!is_npm_name("@a"));
        assert!(!is_npm_name("A"));
    }
}
