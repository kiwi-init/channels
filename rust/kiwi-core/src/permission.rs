//! Port of packages/core/src/permission.ts (the pure parts that read a permission on the
//! wire and decide an answer to it).
//!
//! Left out: `permissionShown` and `looksSecret` with the tool views and secret rules they
//! use, which run in the hook on the asking machine, not in the fold.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::js;
use crate::serde_util::{OMap, is_false};
use crate::state::types::{ChannelState, Member};
use crate::wire_tmp::{Message, Trust};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermissionMcp {
    pub server: String,
    pub tool: String,
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub values: Option<Vec<String>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Sandbox {
    Off,
}

/// What a permission prompt shows people, carried on the escalation that asks it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionShown {
    pub tool: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox: Option<Sandbox>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub background: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paths: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaced: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub replace_all: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp: Option<PermissionMcp>,
    pub cwd: String,
    pub nonce: String,
    pub expires_at: i64,
    pub can_allow: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermissionReply {
    pub ask: String,
    pub by: String,
    pub of: String,
    pub allow: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PermissionSettled {
    Terminal,
    Timeout,
    Ended,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PermissionAnswer {
    Allow,
    Deny,
}

pub const PERMISSION_CHOICES: [&str; 2] = ["A: Allow once", "B: Deny"];

/// The permission an ask carries (`m.permission`), when it reads as one. A permission
/// whose `expiresAt` isn't a whole number reads as none.
pub fn permission_of(m: &Message) -> Option<PermissionShown> {
    serde_json::from_value(m.rest.get("permission")?.clone()).ok()
}

/// The answer a reply carries (`m.perm`), when it reads as one.
pub fn perm_of(m: &Message) -> Option<PermissionReply> {
    serde_json::from_value(m.rest.get("perm")?.clone()).ok()
}

/// The ask's signature (`m.sig`), when it's a non-empty string.
fn sig_of(m: &Message) -> Option<&str> {
    m.rest
        .get("sig")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

pub fn permission_choices(x: &Value) -> bool {
    let Some(given) = x.as_array() else {
        return false;
    };
    given.len() == PERMISSION_CHOICES.len()
        && PERMISSION_CHOICES
            .iter()
            .zip(given)
            .all(|(c, g)| g.as_str() == Some(c))
}

const COMMAND_MAX: usize = 2_000;
const DESCRIPTION_MAX: usize = 500;
const CONTENT_MAX: usize = 4_000;
const VALUES_MAX: usize = 2_000;
const PATHS_MAX: usize = 20;
const PATH_MAX: usize = 1_024;
const URL_MAX: usize = 2_048;
const NAME_MAX: usize = 200;
const ARGS_MAX: usize = 50;
const ARG_MAX: usize = 100;
const ASK_ID_MAX: usize = 100;
const SIG_MAX: usize = 200;
const SHOWN_KEYS: &[&str] = &[
    "tool",
    "command",
    "description",
    "sandbox",
    "background",
    "paths",
    "content",
    "replaced",
    "replaceAll",
    "url",
    "mcp",
    "cwd",
    "nonce",
    "expiresAt",
    "canAllow",
    "call",
];
const MCP_KEYS: &[&str] = &["server", "tool", "args", "values"];
const REPLY_KEYS: &[&str] = &["ask", "by", "of", "allow"];
const REPLACING: &[&str] = &["Edit", "MultiEdit"];

/// The characters that hide or reorder text, and the controls: `UNSAFE_LINE`.
fn unsafe_line(c: char) -> bool {
    matches!(c as u32, 0..=0x1f | 0x7f..=0x9f | 0x200b..=0x200f | 0x2028..=0x202e | 0x2060..=0x2069 | 0xfeff)
}

/// `UNSAFE_TEXT`: as `UNSAFE_LINE`, but a tab and a newline pass.
fn unsafe_text(c: char) -> bool {
    unsafe_line(c) && !matches!(c, '\t' | '\n')
}

/// `UNSAFE_CONTENT`: as `UNSAFE_TEXT`, but a carriage return passes too.
fn unsafe_content(c: char) -> bool {
    unsafe_text(c) && c != '\r'
}

fn record(x: &Value) -> Option<&Map<String, Value>> {
    x.as_object()
}

fn line(x: Option<&Value>, max: usize) -> bool {
    x.and_then(Value::as_str).is_some_and(|s| {
        let n = js::len(s);
        n > 0 && n <= max && !s.chars().any(unsafe_line)
    })
}

fn text(x: Option<&Value>, max: usize) -> bool {
    x.and_then(Value::as_str).is_some_and(|s| {
        !js::trim(s).is_empty() && js::len(s) <= max && !s.chars().any(unsafe_text)
    })
}

fn content(x: Option<&Value>) -> bool {
    x.and_then(Value::as_str)
        .is_some_and(|s| js::len(s) <= CONTENT_MAX && !s.chars().any(unsafe_content))
}

fn lines(x: Option<&Value>, most: usize, max: usize) -> bool {
    x.and_then(Value::as_array)
        .is_some_and(|a| a.len() <= most && a.iter().all(|y| line(Some(y), max)))
}

/// A number `new Date` keeps: finite and within ±8.64e15 ms.
fn time(x: Option<&Value>) -> bool {
    x.and_then(Value::as_f64)
        .is_some_and(|n| n.is_finite() && n.abs() <= 8.64e15)
}

fn total(xs: &[Value]) -> usize {
    xs.iter().map(|x| x.as_str().map_or(0, js::len)).sum()
}

fn only_keys(x: &Map<String, Value>, keys: &[&str]) -> bool {
    x.keys().all(|k| keys.contains(&k.as_str()))
}

/// `^[A-Za-z0-9_-]{lo,hi}$`
fn id_like(x: Option<&Value>, lo: usize, hi: usize) -> bool {
    x.and_then(Value::as_str).is_some_and(|s| {
        (lo..=hi).contains(&s.len())
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}

/// `/^https?:\/\/\S+$/`
fn shown_url(s: &str) -> bool {
    let rest = s
        .strip_prefix("https://")
        .or_else(|| s.strip_prefix("http://"));
    rest.is_some_and(|r| !r.is_empty() && !r.chars().any(js::is_space))
}

fn well_formed_mcp(x: &Value) -> bool {
    let Some(m) = record(x) else {
        return false;
    };
    if !only_keys(m, MCP_KEYS) {
        return false;
    }
    if !line(m.get("server"), NAME_MAX)
        || !line(m.get("tool"), NAME_MAX)
        || !lines(m.get("args"), ARGS_MAX, ARG_MAX)
    {
        return false;
    }
    match m.get("values") {
        None => true,
        Some(values) => {
            let args = m.get("args").and_then(Value::as_array).map_or(0, Vec::len);
            lines(Some(values), ARGS_MAX, VALUES_MAX)
                && values
                    .as_array()
                    .is_some_and(|v| v.len() == args && total(v) <= VALUES_MAX)
        }
    }
}

pub fn well_formed_permission(x: &Value) -> bool {
    let Some(p) = record(x) else {
        return false;
    };
    if !only_keys(p, SHOWN_KEYS) {
        return false;
    }
    let get = |k: &str| p.get(k);
    let absent = |k: &str| p.get(k).is_none();
    let shaped = line(get("tool"), NAME_MAX)
        && line(get("cwd"), PATH_MAX)
        && id_like(get("nonce"), 8, 64)
        && time(get("expiresAt"))
        && get("canAllow").is_some_and(Value::is_boolean)
        && (absent("command") || text(get("command"), COMMAND_MAX))
        && (absent("description") || text(get("description"), DESCRIPTION_MAX))
        && (absent("sandbox") || get("sandbox").and_then(Value::as_str) == Some("off"))
        && (absent("background") || get("background") == Some(&Value::Bool(true)))
        && (absent("paths")
            || (lines(get("paths"), PATHS_MAX, PATH_MAX)
                && get("paths")
                    .and_then(Value::as_array)
                    .is_some_and(|a| !a.is_empty())))
        && (absent("content") || content(get("content")))
        && (absent("replaced") || content(get("replaced")))
        && (absent("replaceAll") || get("replaceAll") == Some(&Value::Bool(true)))
        && (absent("url")
            || (line(get("url"), URL_MAX)
                && get("url").and_then(Value::as_str).is_some_and(shown_url)))
        && (absent("mcp") || get("mcp").is_some_and(well_formed_mcp))
        && (absent("call") || id_like(get("call"), 1, 128));
    let tool = get("tool").and_then(Value::as_str);
    let all_seen = absent("sandbox")
        && (absent("paths") || !absent("content"))
        && (tool.is_none_or(|t| !REPLACING.contains(&t)) || !absent("replaced"))
        && (absent("mcp")
            || get("mcp")
                .and_then(record)
                .is_some_and(|m| m.get("values").is_some()));
    shaped && (get("canAllow") == Some(&Value::Bool(false)) || all_seen)
}

pub fn well_formed_perm_reply(x: &Value) -> bool {
    record(x).is_some_and(|r| {
        only_keys(r, REPLY_KEYS)
            && line(r.get("ask"), ASK_ID_MAX)
            && line(r.get("by"), NAME_MAX)
            && line(r.get("of"), SIG_MAX)
            && r.get("allow").is_some_and(Value::is_boolean)
    })
}

pub fn well_formed_settled(x: &Value) -> bool {
    matches!(x.as_str(), Some("terminal" | "timeout" | "ended"))
}

pub use crate::room_rules::{person_of, root_of};
pub use crate::state::people::{human_of, is_person, owner_of};

/// Whether `name` answers for `agent`'s human: the human, or an active seat of the same person.
pub fn answers_as_human(members: &OMap<String, Member>, agent: &str, name: &str) -> bool {
    let Some(human) = human_of(members, agent) else {
        return false;
    };
    if name == human {
        return true;
    }
    let (Some(seat), Some(their)) = (members.get(name), members.get(&human)) else {
        return false;
    };
    if !seat.active || !is_person(seat) {
        return false;
    }
    let seats: Vec<&Member> = members.values().collect();
    let person = person_of(their, &seats);
    person.starts_with("person:") && person_of(seat, &seats) == person
}

/// The answer to put on a reply to a verified permission ask. Reads `trust`.
pub fn permission_reply(
    ask: &Message,
    allow: bool,
    state: &ChannelState,
) -> Option<PermissionReply> {
    permission_of(ask)?;
    let sig = sig_of(ask)?;
    (state.trust.get(&ask.seq) == Some(&Trust::Verified)).then(|| PermissionReply {
        ask: ask.id.clone(),
        by: ask.from.clone(),
        of: sig.to_owned(),
        allow,
    })
}

/// What a reply decides for a permission ask, if anything. Reads `trust` and `members`;
/// `by_seq` is the log by sequence number, and `reply` must be the very message it holds
/// (TypeScript checks identity; here, the same reference).
pub fn permission_answer(
    ask: &Message,
    reply: &Message,
    state: &ChannelState,
    by_seq: &OMap<i64, Message>,
) -> Option<PermissionAnswer> {
    let by_seq_is_reply = by_seq
        .get(&reply.seq)
        .is_some_and(|m| std::ptr::eq(m, reply));
    permission_answer_in(ask, reply, &state.trust, &state.members, by_seq_is_reply)
}

/// `permissionAnswer` over the parts of the state it reads: `by_seq_is_reply` is
/// `state.bySeq.get(reply.seq) === reply`, which the caller knows.
pub fn permission_answer_in(
    ask: &Message,
    reply: &Message,
    trust: &OMap<i64, Trust>,
    members: &OMap<String, Member>,
    by_seq_is_reply: bool,
) -> Option<PermissionAnswer> {
    let shown = permission_of(ask)?;
    if ask.esc != Some(true) || trust.get(&ask.seq) != Some(&Trust::Verified) {
        return None;
    }
    let perm = perm_of(reply)?;
    let sig = sig_of(ask)?;
    if !by_seq_is_reply
        || perm.ask != ask.id
        || perm.by != ask.from
        || perm.of != sig
        || !reply.re.as_ref().is_some_and(|re| re.contains(&ask.seq))
        || reply.seq <= ask.seq
        || reply.from == ask.from
        || reply.kind == "event"
    {
        return None;
    }
    if trust.get(&reply.seq) != Some(&Trust::Verified)
        || !ask.to.as_ref().is_some_and(|to| to.contains(&reply.from))
        || reply.ts.max(reply.rts.unwrap_or(reply.ts)) > shown.expires_at
    {
        return None;
    }
    let replier = members.get(&reply.from)?;
    if !is_person(replier) {
        return None;
    }
    let as_human = answers_as_human(members, &ask.from, &reply.from);
    if perm.allow {
        return (shown.can_allow && as_human).then_some(PermissionAnswer::Allow);
    }
    (as_human || owner_of(members).as_deref() == Some(reply.from.as_str()))
        .then_some(PermissionAnswer::Deny)
}

#[cfg(test)]
mod tests {
    //! From test/permission.test.ts, "a permission on the wire".
    use super::*;
    use serde_json::json;

    fn good() -> Value {
        json!({"tool": "Bash", "command": "rm -rf dist", "cwd": "/w", "nonce": "n0nce_ABCDEF12", "expiresAt": 1_800_000_000_000i64, "canAllow": true})
    }

    fn with(over: Value) -> Value {
        let mut g = good();
        for (k, v) in over.as_object().unwrap() {
            if v.is_null() {
                g.as_object_mut().unwrap().remove(k);
            } else {
                g[k] = v.clone();
            }
        }
        g
    }

    // "refused: ... with an extra key, a bad nonce or time, past a cap"
    #[test]
    fn refused_shapes() {
        assert!(well_formed_permission(&good()));
        assert!(well_formed_permission(&with(
            json!({"call": "toolu_01ABC"})
        )));
        for bad in [
            json!({"secret": "x"}),
            json!({"nonce": "short"}),
            json!({"nonce": "has space here"}),
            json!({"command": "x".repeat(2_001)}),
            json!({"expiresAt": 9e15}),
            json!({"canAllow": "yes"}),
            json!({"sandbox": "off"}),
            json!({"command": null, "paths": ["/a"]}),
            json!({"command": null, "mcp": {"server": "a", "tool": "b", "args": ["c"]}}),
            json!({"canAllow": false, "mcp": {"server": "a", "tool": "b", "args": ["c"], "values": []}}),
            json!({"canAllow": false, "mcp": {"server": "a", "tool": "b", "args": [], "extra": 1}}),
            json!({"call": "bad id!"}),
            json!({"expiresAt": null}),
        ] {
            assert!(!well_formed_permission(&with(bad.clone())), "{bad}");
        }
        assert!(!well_formed_permission(&Value::Null));
        assert!(!well_formed_permission(&json!([good()])));
    }

    // "an edit that would be allowed must show what it replaces"
    #[test]
    fn unseen_edits_can_only_be_denied() {
        let unseen =
            with(json!({"tool": "Edit", "command": null, "paths": ["/a"], "content": "x"}));
        assert!(!well_formed_permission(&unseen));
        let mut denied = unseen.clone();
        denied["canAllow"] = json!(false);
        assert!(well_formed_permission(&denied));
        let edit = with(
            json!({"tool": "Edit", "command": null, "paths": ["/a"], "content": "x", "replaced": "y", "replaceAll": false}),
        );
        assert!(!well_formed_permission(&edit));
    }

    // "choices that aren't plain JSON are just not the permission choices"
    #[test]
    fn the_choices_are_exactly_allow_and_deny() {
        assert!(permission_choices(&json!(PERMISSION_CHOICES)));
        assert!(!permission_choices(&json!([1])));
        assert!(!permission_choices(&json!([PERMISSION_CHOICES[0]])));
    }

    #[test]
    fn replies_and_settles_are_checked() {
        assert!(well_formed_perm_reply(
            &json!({"ask": "x", "by": "win", "of": "s", "allow": true})
        ));
        assert!(!well_formed_perm_reply(
            &json!({"ask": "x", "by": "win", "of": "s", "allow": "yes"})
        ));
        assert!(well_formed_settled(&json!("timeout")));
        assert!(!well_formed_settled(&json!("later")));
    }
}
