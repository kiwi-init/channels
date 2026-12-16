//! Port of packages/core/src/permission.ts: what a permission prompt shows
//! (`permissionShown` with its tool views, and the secret rules `looksSecret` and
//! `revealsSecret` that keep a prompt in the terminal), and the rules that read a permission
//! on the wire and decide an answer to it.
//!
//! The secret rules are JavaScript regular expressions with lookbehind; they run on
//! `crate::js_regex`, which matches with JavaScript's semantics over UTF-16 code units.
//! `WebFetch` URLs go through `crate::js_url` (WHATWG `new URL`); a host that would need IDNA
//! (non-ASCII, or an `xn--` label) reads as no prompt here, where TypeScript shows it.

use std::sync::LazyLock;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::js;
use crate::js_regex::Regex;
use crate::js_url;
use crate::serde_util::{OMap, is_false};
use crate::state::types::{ChannelState, Member};
use crate::wire::{Message, Trust};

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
    /// Before `cwd`, where `permissionShown` puts it (the tool's view ends with it).
    pub can_allow: bool,
    pub cwd: String,
    pub nonce: String,
    pub expires_at: i64,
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

// ---- What a prompt shows, and the secrets that keep it in the terminal ----

const EDIT_TOOLS: &[&str] = &["Edit", "Write", "MultiEdit", "NotebookEdit"];
const PATH_FIELDS: [&str; 2] = ["file_path", "notebook_path"];

const SHELL_END: &str = r"(?=[\s;&|)]|$)";
const TEXT_END: &str = r#"[^\S\n]*(?:[,;)}\]](?![^\s,;)}\]"':.[])|(?<=\s)#|(?=\n|$))"#;
const SWITCH_WORDS: [&str; 11] = [
    "true", "false", "yes", "no", "on", "off", "none", "null", "nil", "0", "1",
];
const PLAIN_KEYS: &str = "sort|primary|partition|cache|foreign|range|row|unique|composite|public|routing|idempotency|s3|object";
const TYPE_VALUE: &str = r"(?:string|number|boolean|str|bytes|int|bool)[^\S\n]*(?:[,;)}\]|]|$)";
const SUDO_STDIN: &str = r"sudo(?:\s+(?:-[A-Za-z]*[CDghpRrTtUu]\s+[^\s-]\S*|--?[A-Za-z][\w-]*(?:=\S*)?))*?\s+(?:-[A-Za-z]*S|--stdin(?![\w-]))";
const SECRET_NAME: &str = r"[\w-]*(?:token(?!s|iz)|secret|password|passwd|passphrase|(?<![a-z0-9])pass(?![a-z])|api[_-]?key|private[_-]?key|database[_-]?url)[\w-]*";

fn switch_of(words: &str) -> String {
    format!(r#"(?:"(?:{words})"|'(?:{words})'|(?:{words}))"#)
}

fn flagged(switched: &str) -> Vec<Regex> {
    let sn = SECRET_NAME;
    let te = TEXT_END;
    let tv = TYPE_VALUE;
    let ss = SUDO_STDIN;
    let r = Regex::new;
    vec![
        r(
            r"(?<![A-Za-z0-9])(?:gh[oprsu]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})",
            "",
        ),
        r(r"(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}", ""),
        r(
            r"(?<![A-Za-z0-9])(?:[sr]k_(?:live|test)_[A-Za-z0-9]{10,}|whsec_[A-Za-z0-9]{20,})",
            "",
        ),
        r(r"(?<![A-Za-z0-9])xox[abprs]-[A-Za-z0-9-]{8,}", ""),
        r(
            r"(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])",
            "",
        ),
        r(r"(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}", ""),
        r(r"(?<![A-Za-z0-9])glpat-[0-9A-Za-z_-]{16,}", ""),
        r(
            r"(?<![A-Za-z0-9])(?:npm_[A-Za-z0-9]{30,}|hf_[A-Za-z0-9]{30,}|pypi-AgE[A-Za-z0-9_-]{20,}|ya29\.[A-Za-z0-9_-]{20,})",
            "",
        ),
        r(r"(?<!\d)\d{6,12}:[A-Za-z0-9_-]{30,}", ""),
        r(
            r"hooks\.slack\.com\/(?:services|workflows|triggers)\/|discord(?:app)?\.com\/api\/webhooks\/",
            "i",
        ),
        r(
            r"(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]*",
            "",
        ),
        r(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY", ""),
        r(r"\bauthorization\s*[:=]", "i"),
        r(
            r"(?<![\w-])(?:[\w-]*-api-key|api-key|apikey|private-token|x-auth-token|x-access-token|cookie|set-cookie)\s*:\s*\S",
            "i",
        ),
        r(r"\bBearer\s+[A-Za-z0-9._~+/=-]{8,}", ""),
        r(
            r"\bbearer\s+(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{8,}",
            "i",
        ),
        r(
            r"(?<![\w-])--(?:password|passwd|pass|token|secret|api-?key|api_key|access-token|auth-token|client-secret)(?:=\S|\s+[^\s-])",
            "i",
        ),
        r(
            r"(?<![\w-])kubectl(?![\w-])(?=[^\n|;&]*\bsecret\b)[^\n|;&]*?--from-literal[=\s]",
            "",
        ),
        r(
            r"(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s/?#@:]*:[^\s/?#@]+@",
            "i",
        ),
        r(r"(?<![a-z0-9+.-])https?:\/\/[^\s/?#@]+@", "i"),
        r(
            r"(?<![\w-])(?:mysql[a-z]*|mariadb(?:-[a-z]+)?)(?![\w-])[^\n|;&]*\s-p[^\s]",
            "",
        ),
        r(r"(?<![\w-])sshpass(?:\s+-[^p\s]\S*)*\s+-p\s*[^\s-]", ""),
        r(
            r"(?<![\w-])(?:docker|podman)\s+login(?![\w-])[^\n|;&]*\s-p\s*[^\s-]",
            "",
        ),
        r(r"(?<![\w-])redis-cli(?![\w-])[^\n|;&]*\s-a\s*[^\s-]", ""),
        r(
            r#"(?<![\w-])(?:-u|--user)(?:\s+|=)?["']?(?!\d+:\d+(?:["'\s]|$))[^\s"':]+:[^\s"']"#,
            "",
        ),
        r(
            r#"(?:>>?|(?<![\w-])tee(?:\s+-a)?)\s*["']?(?:[^\s"'|;&<>]*\/)?(?:[\w-][\w.-]*)?\.env(?:\.[\w-]+)*["']?(?![^\s;|&)])"#,
            "",
        ),
        r(
            r#"[?&](?:(?:key|auth|sig|signature|x-amz-signature|x-amz-security-token|x-goog-signature)=|(?:access_?key|code)=(?=[^&\s#"']*\d|[^&\s#"']{20}))[^&\s#"']"#,
            "i",
        ),
        r(
            r"\bBasic\s+(?=[A-Za-z0-9+/]*[a-z])(?=[A-Za-z0-9+/]+[A-Z0-9+/])(?:[A-Za-z0-9+/]{4}){3,}(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?(?![\w+/=])",
            "",
        ),
        r(
            r"(?<![\w-])gh\s+secret\s+set(?![\w-])[^\n|;&]*\s(?:--body|-b)(?:=|\s+)\S",
            "",
        ),
        r(
            r"(?<![\w-])openssl(?![\w-])[^\n|;&]*\s(?:-k\s+\S|-(?:pass|passin|passout)\s+pass:)",
            "",
        ),
        r(
            &format!(r"(?<![\w-])(?:echo|printf)\s[^\n|;&]*\|\s*{ss}"),
            "",
        ),
        r(&format!(r#"(?<![\w-]){ss}[^\n|;&]*<<<\s*["']?[^\s"']"#), ""),
        r(
            &format!(
                r#"(?:["']{sn}["']|^[ \t]*(?:-[ \t]+)?{sn}|[{{,][ \t]*{sn})\s*:\s*(?!{switched}{te})(?!{tv})["']?[^\s"']"#
            ),
            "im",
        ),
        r(
            &format!(r#"["']{sn}\s*:\s*(?!{switched}["'])["']?[^\s"']"#),
            "i",
        ),
    ]
}

fn shapes(shell: bool, switched: &str) -> Vec<Regex> {
    let end = if shell { SHELL_END } else { TEXT_END };
    let value = format!(r#"(?!{switched}["']?{end})"#);
    let pk = PLAIN_KEYS;
    let upper = PLAIN_KEYS.to_uppercase();
    let sn = SECRET_NAME;
    vec![
        Regex::new(
            &format!(
                r#"(?<![\w-])(?:[A-Z0-9_]*_)?(?:(?<!(?:^|[^A-Z0-9])(?:{upper})_)KEY|AUTH|CREDENTIALS?)\s*=(?!=)\s*{value}["']?[^\s"']"#
            ),
            "",
        ),
        Regex::new(
            &format!(
                r#"(?<![\w-])[a-z0-9_]*_(?:(?<!(?:^|[^a-z0-9])(?:{pk})_)key|auth|credentials?)\s*=(?!=)\s*{value}["']?[^\s"']"#
            ),
            "",
        ),
        Regex::new(
            &format!(
                r#"(?<![\w-])(?:[A-Za-z0-9_]*_)?(?:{pk})_key\s*=(?!=)\s*{value}["']?(?=[^\s"';&|]*\d)[^\s"';&|]{{20}}"#
            ),
            "i",
        ),
        Regex::new(
            &format!(r#"(?<![\w-]){sn}\s*=(?!=)\s*{value}["']?[^\s"']"#),
            "i",
        ),
    ]
}

struct Rules {
    shell: Vec<Regex>,
    text: Vec<Regex>,
    quoted_text: Regex,
    run: Regex,
    folder: Regex,
    hex: Regex,
    digest_label: Regex,
    sri: Regex,
    checksum_tool: Regex,
    env_file: Regex,
    mcp_tool: Regex,
}

static RULES: LazyLock<Rules> = LazyLock::new(|| {
    let words = SWITCH_WORDS
        .iter()
        .flat_map(|w| {
            let mut cap = w[..1].to_uppercase();
            cap.push_str(&w[1..]);
            [w.to_string(), cap, w.to_uppercase()]
        })
        .collect::<Vec<_>>()
        .join("|");
    let switched = switch_of(&words);
    let mut shell = flagged(&switched);
    let mut text = flagged(&switched);
    shell.extend(shapes(true, &switched));
    text.extend(shapes(false, &switched));
    Rules {
        shell,
        text,
        quoted_text: Regex::new(
            r#"<<-?\s*(?:\\|(['"]))?([A-Za-z_]\w*)\1[^\n]*\n([\s\S]*?)(?:\n[ \t]*\2(?=\n|$)|$)|'([^']*)'|"([^"]*)""#,
            "",
        ),
        run: Regex::new(r"[A-Za-z0-9+/_-]{40,}", ""),
        folder: Regex::new(r"^[A-Za-z][a-z]+$", ""),
        hex: Regex::new(r"^(?:0x)?[0-9a-fA-F]+$", ""),
        digest_label: Regex::new(
            r#"(?:sha(?:1|224|256|384|512)|sha3-(?:224|256|384|512)|blake2[bs]?|md5|digest|integrity)\s*[:=-]\s*["']?$"#,
            "i",
        ),
        sri: Regex::new(
            r"^(?:sha(?:256|384|512)|sha3-(?:256|384|512)|blake2[bs]?)-",
            "i",
        ),
        checksum_tool: Regex::new(
            r"(?<![\w-])(?:sha(?:1|224|256|384|512)sum|shasum|b2sum|md5sum|cksum)(?![\w-])",
            "",
        ),
        env_file: Regex::new(r"(?:^|[/\\])[^/\\]*\.env(?:\.[^/\\]*)?$", ""),
        mcp_tool: Regex::new(r"^mcp__(.+?)__(.+)$", ""),
    }
});

fn units(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}

fn hex_length(piece: &str) -> usize {
    if RULES.hex.test_str(piece) {
        piece.strip_prefix("0x").unwrap_or(piece).len()
    } else {
        0
    }
}

fn char_class(c: u8) -> u8 {
    match c {
        b'0'..=b'9' => 0,
        b'A'..=b'Z' => 1,
        _ => 2,
    }
}

fn reads_random(pieces: &[&str]) -> bool {
    let mut seen = [false; 3];
    let mut chars = 0usize;
    let mut pairs = 0usize;
    let mut switches = 0usize;
    for p in pieces.iter().filter(|p| hex_length(p) < 8) {
        let b = p.as_bytes();
        chars += b.len();
        for i in 0..b.len() {
            let c = char_class(b[i]);
            seen[usize::from(c)] = true;
            if i == 0 {
                continue;
            }
            pairs += 1;
            if c != char_class(b[i - 1]) {
                switches += 1;
            }
        }
    }
    let kinds = seen.iter().filter(|&&s| s).count();
    chars >= 32 && seen[0] && kinds >= 2 && switches as f64 >= pairs as f64 * 0.3
}

fn long_run(said: &[u16]) -> bool {
    let rules = &*RULES;
    let summed = rules.checksum_tool.test(said);
    for m in rules.run.match_all(said) {
        let Some((a, b)) = m[0] else {
            continue;
        };
        if rules.digest_label.test(&said[a.saturating_sub(24)..a]) {
            continue;
        }
        // The run is ASCII: its class has nothing else.
        let run = String::from_utf16_lossy(&said[a..b]);
        let parts: Vec<&str> = run.split('/').collect();
        let path =
            run.starts_with('/') && parts.iter().filter(|p| rules.folder.test_str(p)).count() >= 2;
        let runs: Vec<&str> = if path {
            parts.into_iter().filter(|p| p.len() >= 40).collect()
        } else {
            vec![run.as_str()]
        };
        for r in runs {
            if rules.sri.test_str(r) {
                continue;
            }
            let pieces: Vec<&str> = r.split(['+', '/', '_', '-']).collect();
            if !summed && pieces.iter().any(|p| hex_length(p) > 40) {
                return true;
            }
            if reads_random(&pieces) {
                return true;
            }
        }
    }
    false
}

fn shaped_secret(said: &[u16]) -> bool {
    RULES.text.iter().any(|re| re.test(said))
}

fn shell_secret(command: &[u16]) -> bool {
    let rules = &*RULES;
    if rules.shell.iter().any(|re| re.test(command)) {
        return true;
    }
    let mut quoted: Vec<u16> = Vec::new();
    for (n, m) in rules.quoted_text.match_all(command).iter().enumerate() {
        if n > 0 {
            quoted.push(u16::from(b'\n'));
        }
        if let Some((a, b)) = m[3].or(m[4]).or(m[5]) {
            quoted.extend_from_slice(&command[a..b]);
        }
    }
    shaped_secret(&quoted)
}

/// `looksSecret(said, shell)`: whether text reads as holding a secret. `shell` reads it as a
/// shell command (the shell rules, and the text rules over what it quotes).
pub fn looks_secret(said: &str, shell: bool) -> bool {
    let said = units(said);
    (if shell {
        shell_secret(&said)
    } else {
        shaped_secret(&said)
    }) || long_run(&said)
}

fn line_str(s: &str, max: usize) -> bool {
    let n = js::len(s);
    n > 0 && n <= max && !s.chars().any(unsafe_line)
}

fn content_str(s: &str) -> bool {
    js::len(s) <= CONTENT_MAX && !s.chars().any(unsafe_content)
}

/// A JSON object's keys in JavaScript's order: array indices ascending, then the rest as
/// given (`Object.keys`, and the order `JSON.stringify` writes).
fn js_keys(m: &Map<String, Value>) -> Vec<&String> {
    let index = |k: &str| -> Option<u32> {
        let ok = k == "0" || (!k.starts_with('0') && !k.is_empty());
        if !ok || !k.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        k.parse::<u32>().ok().filter(|&n| n < u32::MAX)
    };
    let mut indices: Vec<(u32, &String)> =
        m.keys().filter_map(|k| index(k).map(|n| (n, k))).collect();
    indices.sort_by_key(|&(n, _)| n);
    let mut keys: Vec<&String> = indices.into_iter().map(|(_, k)| k).collect();
    keys.extend(m.keys().filter(|k| index(k).is_none()));
    keys
}

/// `String(n)` for a finite number.
fn js_number_string(x: f64) -> String {
    if x == 0.0 {
        return "0".into();
    }
    let sign = if x < 0.0 { "-" } else { "" };
    let e = format!("{:e}", x.abs());
    let (mant, exp) = e.split_once('e').unwrap_or((&e, "0"));
    let digits: String = mant.chars().filter(|&c| c != '.').collect();
    let k = digits.len() as i64;
    let n = exp.parse::<i64>().unwrap_or(0) + 1;
    let body = if k <= n && n <= 21 {
        format!("{digits}{}", "0".repeat((n - k) as usize))
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat((-n) as usize))
    } else {
        let e = n - 1;
        let es = if e >= 0 {
            format!("+{e}")
        } else {
            e.to_string()
        };
        if k == 1 {
            format!("{digits}e{es}")
        } else {
            format!("{}.{}e{es}", &digits[..1], &digits[1..])
        }
    };
    format!("{sign}{body}")
}

/// `JSON.stringify(x)` for a value parsed from JSON.
fn js_stringify(x: &Value, out: &mut String) {
    match x {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => out.push_str(&js_number_string(n.as_f64().unwrap_or(0.0))),
        Value::String(s) => {
            out.push('"');
            for c in s.chars() {
                match c {
                    '"' => out.push_str("\\\""),
                    '\\' => out.push_str("\\\\"),
                    '\u{8}' => out.push_str("\\b"),
                    '\u{c}' => out.push_str("\\f"),
                    '\n' => out.push_str("\\n"),
                    '\r' => out.push_str("\\r"),
                    '\t' => out.push_str("\\t"),
                    c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
                    c => out.push(c),
                }
            }
            out.push('"');
        }
        Value::Array(a) => {
            out.push('[');
            for (i, y) in a.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                js_stringify(y, out);
            }
            out.push(']');
        }
        Value::Object(m) => {
            out.push('{');
            for (i, k) in js_keys(m).into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                js_stringify(&Value::String(k.clone()), out);
                out.push(':');
                js_stringify(&m[k], out);
            }
            out.push('}');
        }
    }
}

fn shown_value(x: &Value) -> String {
    let mut out = String::new();
    js_stringify(x, &mut out);
    out
}

/// `flag(x)`: absent or a boolean; `Some(true)` only for `true`.
fn flag(x: Option<&Value>) -> Option<bool> {
    match x {
        None => Some(false),
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => None,
    }
}

fn view() -> PermissionShown {
    PermissionShown {
        tool: String::new(),
        command: None,
        description: None,
        sandbox: None,
        background: false,
        paths: None,
        content: None,
        replaced: None,
        replace_all: false,
        url: None,
        mcp: None,
        can_allow: false,
        cwd: String::new(),
        nonce: String::new(),
        expires_at: 0,
        call: None,
    }
}

fn bash_view(given: &Map<String, Value>) -> Option<PermissionShown> {
    let command = given.get("command")?.as_str()?;
    let unsandboxed = flag(given.get("dangerouslyDisableSandbox"))?;
    let background = flag(given.get("run_in_background"))?;
    let description = match given.get("description") {
        None => None,
        Some(Value::String(d)) => Some(d),
        Some(_) => return None,
    };
    Some(PermissionShown {
        command: Some(command.to_owned()),
        description: description.filter(|d| !js::trim(d).is_empty()).cloned(),
        sandbox: unsandboxed.then_some(Sandbox::Off),
        background,
        can_allow: !unsandboxed,
        ..view()
    })
}

/// `writtenBy`: `Some(None)` when nothing is given, `None` when it isn't text.
fn written_by(tool: &str, given: &Map<String, Value>) -> Option<Option<String>> {
    if tool == "MultiEdit" {
        let Some(edits) = given.get("edits") else {
            return Some(None);
        };
        let parts = edits
            .as_array()?
            .iter()
            .map(|e| e.as_object()?.get("new_string")?.as_str())
            .collect::<Option<Vec<_>>>()?;
        return Some(Some(parts.join("\n\n")));
    }
    let field = match tool {
        "Write" => "content",
        "Edit" => "new_string",
        _ => "new_source",
    };
    match given.get(field) {
        None => Some(None),
        Some(Value::String(s)) => Some(Some(s.clone())),
        Some(_) => None,
    }
}

/// `replacedBy`: what the edits replace (when every edit says) and whether any replaces
/// every match; `None` when an edit isn't well typed.
fn replaced_by(tool: &str, given: &Map<String, Value>) -> Option<(Option<String>, bool)> {
    if !REPLACING.contains(&tool) {
        return Some((None, false));
    }
    let edits: Vec<&Value> = if tool == "MultiEdit" {
        match given.get("edits") {
            None => return Some((None, false)),
            Some(Value::Array(a)) => a.iter().collect(),
            Some(_) => return None,
        }
    } else {
        Vec::new()
    };
    let records: Vec<&Map<String, Value>> = if tool == "MultiEdit" {
        edits.iter().map(|e| e.as_object()).collect::<Option<_>>()?
    } else {
        vec![given]
    };
    let mut olds: Vec<&str> = Vec::new();
    let mut all = false;
    for e in &records {
        match e.get("replace_all") {
            None | Some(Value::Bool(_)) => {}
            Some(_) => return None,
        }
        match e.get("old_string") {
            None => {}
            Some(Value::String(s)) => olds.push(s),
            Some(_) => return None,
        }
        all = all || e.get("replace_all") == Some(&Value::Bool(true));
    }
    let replaced = (olds.len() == records.len()).then(|| olds.join("\n\n"));
    Some((replaced, all))
}

fn edit_view(tool: &str, given: &Map<String, Value>) -> Option<PermissionShown> {
    let mut paths = Vec::new();
    for field in PATH_FIELDS {
        match given.get(field) {
            None => {}
            Some(Value::String(p)) => paths.push(p.clone()),
            Some(_) => return None,
        }
    }
    if paths.is_empty() || paths.iter().any(|p| RULES.env_file.test_str(p)) {
        return None;
    }
    let written = written_by(tool, given)?;
    let (replaced, all) = replaced_by(tool, given)?;
    let shown_written = written.as_deref().is_some_and(content_str);
    let shown_replaced = replaced.as_deref().is_some_and(content_str);
    Some(PermissionShown {
        paths: Some(paths),
        content: written.filter(|_| shown_written),
        replaced: replaced.filter(|_| shown_replaced),
        replace_all: all,
        can_allow: shown_written && (shown_replaced || !REPLACING.contains(&tool)),
        ..view()
    })
}

fn fetch_view(given: &Map<String, Value>) -> Option<PermissionShown> {
    let url = js_url::parse_http(given.get("url")?.as_str()?)?;
    if url.credentials {
        return None;
    }
    Some(PermissionShown {
        url: Some(url.href),
        can_allow: true,
        ..view()
    })
}

/// `server.replace(/[^A-Za-z0-9_-]/g, "_")`, one `_` per UTF-16 code unit.
fn mcp_safe(server: &str) -> String {
    server
        .chars()
        .flat_map(|c| {
            let keep = c.is_ascii_alphanumeric() || c == '_' || c == '-';
            let n = if keep { 0 } else { c.len_utf16() };
            std::iter::once(c)
                .filter(move |_| keep)
                .chain(std::iter::repeat_n('_', n))
        })
        .collect()
}

fn mcp_name(tool: &str, server: Option<&str>) -> Option<(String, String)> {
    if let Some(server) = server {
        let safe = mcp_safe(server);
        for prefix in [server, safe.as_str()] {
            let head = format!("mcp__{prefix}__");
            if let Some(rest) = tool.strip_prefix(&head) {
                return Some((server.to_owned(), rest.to_owned()));
            }
        }
        return Some((server.to_owned(), tool.to_owned()));
    }
    let t = units(tool);
    let m = RULES.mcp_tool.exec_at(&t, 0)?;
    let (a, b) = m[1]?;
    let (c, d) = m[2]?;
    Some((
        String::from_utf16_lossy(&t[a..b]),
        String::from_utf16_lossy(&t[c..d]),
    ))
}

fn mcp_view(
    tool: &str,
    given: &Map<String, Value>,
    server: Option<&Value>,
) -> Option<PermissionShown> {
    let server = match server {
        None => None,
        Some(Value::String(s)) => Some(s.as_str()),
        Some(_) => return None,
    };
    let (server, tool) = mcp_name(tool, server)?;
    let keys = js_keys(given);
    let args: Vec<String> = keys.iter().map(|k| (*k).clone()).collect();
    let values: Vec<String> = keys.iter().map(|k| shown_value(&given[*k])).collect();
    let total: usize = values.iter().map(|v| js::len(v)).sum();
    let visible = total <= VALUES_MAX
        && values.len() <= ARGS_MAX
        && values.iter().all(|v| line_str(v, VALUES_MAX));
    Some(PermissionShown {
        mcp: Some(PermissionMcp {
            server,
            tool,
            args,
            values: visible.then_some(values),
        }),
        can_allow: visible,
        ..view()
    })
}

fn view_of(tool: &str, given: Option<&Value>, server: Option<&Value>) -> Option<PermissionShown> {
    let given = given?.as_object()?;
    if tool.starts_with("mcp__") {
        return mcp_view(tool, given, server);
    }
    if server.is_some() {
        return None;
    }
    match tool {
        "Bash" => bash_view(given),
        t if EDIT_TOOLS.contains(&t) => edit_view(t, given),
        "WebFetch" => fetch_view(given),
        _ => None,
    }
}

fn shown_texts(p: &PermissionShown) -> Vec<&str> {
    let mut out: Vec<&str> = vec![&p.tool];
    out.extend(
        [&p.description, &p.content, &p.replaced, &p.url]
            .into_iter()
            .flatten()
            .map(String::as_str),
    );
    if let Some(m) = &p.mcp {
        out.push(&m.server);
        out.push(&m.tool);
        out.extend(m.args.iter().map(String::as_str));
        out.extend(m.values.iter().flatten().map(String::as_str));
    }
    out
}

/// `revealsSecret(p)`: whether anything the prompt would show looks like a secret: the
/// command read as a shell command, every other shown text, and (by the text rules alone)
/// the working folder and the paths.
pub fn reveals_secret(p: &PermissionShown) -> bool {
    p.command.as_deref().is_some_and(|c| looks_secret(c, true))
        || shown_texts(p).into_iter().any(|t| looks_secret(t, false))
        || std::iter::once(&p.cwd)
            .chain(p.paths.iter().flatten())
            .any(|t| shaped_secret(&units(t)))
}

/// `permissionShown(input, nonce, expiresAt)`: what a permission prompt shows people, from
/// the hook's input (`{tool_name, tool_input, cwd, mcp_server}`), or `None` when it stays in
/// the terminal: a tool with no view, input of the wrong shape, a shown field past its cap
/// or unsafe, or anything that looks like a secret. `expires_at` is Unix milliseconds.
pub fn permission_shown(input: &Value, nonce: &str, expires_at: i64) -> Option<PermissionShown> {
    let input = record(input)?;
    let tool = input.get("tool_name")?.as_str()?;
    let cwd = input.get("cwd")?.as_str()?;
    let view = view_of(tool, input.get("tool_input"), input.get("mcp_server"))?;
    let shown = PermissionShown {
        tool: tool.to_owned(),
        cwd: cwd.to_owned(),
        nonce: nonce.to_owned(),
        expires_at,
        ..view
    };
    let json = serde_json::to_value(&shown).ok()?;
    (well_formed_permission(&json) && !reveals_secret(&shown)).then_some(shown)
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

#[cfg(test)]
mod shown_tests {
    //! From test/permission.test.ts: "what a permission prompt shows", "what never leaves
    //! the machine", and the review and secret-filter follow-ups (T1454, T1588, T1621, T1923).
    use super::*;
    use serde_json::json;

    const NONCE: &str = "n0nce_Abc-123";
    const CWD: &str = "/Users/ana/code/kiwi";
    const LATER: i64 = 1_900_000_000_000;
    const LETTERS: &str = "QmLaVbTwKcYnRsHfJuEdGgXoNiAqMPzTrBkWyCeUjSl";
    const RANDOM: &str = "Zx8Qm3pLa9VbT2wKcY7nR4sHfJ1uE6dGgXoNiAqM0Pz";
    const SHA40: &str = "9fceb02d0ae598e95dc970b74767f19372d61af8";
    const HEX64: &str = "3f786850e387550fdab836ed7e6dc881de23001b3f786850e387550fdab836ed";

    fn ghp() -> String {
        format!("gh{}_{}", "p", &LETTERS[..36])
    }

    /// The hook input `shown` builds in the TypeScript test; a `null` in `more` removes the
    /// key (an `undefined` there).
    fn hook(tool: Value, input: Value, more: Value) -> Value {
        let mut h = json!({"tool_name": tool, "tool_input": input, "cwd": CWD});
        for (k, v) in more.as_object().unwrap() {
            if v.is_null() {
                h.as_object_mut().unwrap().remove(k);
            } else {
                h[k] = v.clone();
            }
        }
        h
    }

    fn shown_with(tool: &str, input: Value, more: Value) -> Option<Value> {
        permission_shown(&hook(json!(tool), input, more), NONCE, LATER)
            .map(|s| serde_json::to_value(s).unwrap())
    }

    fn shown(tool: &str, input: Value) -> Option<Value> {
        shown_with(tool, input, json!({}))
    }

    /// `toMatchObject`
    fn matches(got: &Option<Value>, want: Value) {
        let got = got.as_ref().expect("shown");
        for (k, v) in want.as_object().unwrap() {
            assert_eq!(&got[k], v, "{k} in {got}");
        }
    }

    fn base(over: Value) -> Value {
        let mut v = json!({"cwd": CWD, "nonce": NONCE, "expiresAt": LATER});
        for (k, x) in over.as_object().unwrap() {
            v[k] = x.clone();
        }
        v
    }

    #[test]
    fn bash_the_command_and_its_description() {
        assert_eq!(
            shown(
                "Bash",
                json!({"command": "bun test test/permission.test.ts", "description": "Run the permission tests", "timeout": 60_000})
            ),
            Some(base(
                json!({"tool": "Bash", "command": "bun test test/permission.test.ts", "description": "Run the permission tests", "canAllow": true})
            ))
        );
        assert_eq!(
            shown("Bash", json!({"command": "ls"})),
            Some(base(
                json!({"tool": "Bash", "command": "ls", "canAllow": true})
            ))
        );
        // The key order is the TypeScript object's.
        let s = permission_shown(
            &hook(json!("Bash"), json!({"command": "ls"}), json!({})),
            NONCE,
            LATER,
        )
        .unwrap();
        assert_eq!(
            serde_json::to_string(&s).unwrap(),
            format!(
                r#"{{"tool":"Bash","command":"ls","canAllow":true,"cwd":"{CWD}","nonce":"{NONCE}","expiresAt":{LATER}}}"#
            )
        );
    }

    #[test]
    fn bash_outside_the_sandbox_can_only_be_denied() {
        matches(
            &shown(
                "Bash",
                json!({"command": "bun run build", "dangerouslyDisableSandbox": true, "run_in_background": true}),
            ),
            json!({"sandbox": "off", "background": true, "canAllow": false}),
        );
        let sandboxed = shown(
            "Bash",
            json!({"command": "bun run build", "dangerouslyDisableSandbox": false, "run_in_background": false}),
        );
        matches(&sandboxed, json!({"canAllow": true}));
        let s = sandboxed.unwrap();
        assert!(s.get("sandbox").is_none() && s.get("background").is_none());
    }

    #[test]
    fn edits_the_paths_what_is_written_and_what_it_replaces() {
        assert_eq!(
            shown(
                "Edit",
                json!({"file_path": "/Users/ana/code/kiwi/src/a.ts", "old_string": "const a = 1;", "new_string": "const a = 2;"})
            ),
            Some(base(
                json!({"tool": "Edit", "paths": ["/Users/ana/code/kiwi/src/a.ts"], "content": "const a = 2;", "replaced": "const a = 1;", "canAllow": true})
            ))
        );
        matches(
            &shown(
                "Write",
                json!({"file_path": "/x/b.ts", "content": "export {};\n"}),
            ),
            json!({"paths": ["/x/b.ts"], "content": "export {};\n", "canAllow": true}),
        );
        matches(
            &shown(
                "MultiEdit",
                json!({"file_path": "/x/c.ts", "edits": [{"old_string": "a", "new_string": "b"}, {"old_string": "c", "new_string": "d"}]}),
            ),
            json!({"content": "b\n\nd", "replaced": "a\n\nc", "canAllow": true}),
        );
        matches(
            &shown(
                "NotebookEdit",
                json!({"notebook_path": "/x/n.ipynb", "new_source": "print(1)"}),
            ),
            json!({"paths": ["/x/n.ipynb"], "content": "print(1)", "canAllow": true}),
        );
    }

    #[test]
    fn an_edit_that_cant_be_shown_in_full_can_only_be_denied() {
        assert_eq!(
            shown(
                "Write",
                json!({"file_path": "/x/big.ts", "content": "a".repeat(4_001)})
            ),
            Some(base(
                json!({"tool": "Write", "paths": ["/x/big.ts"], "canAllow": false})
            ))
        );
        matches(
            &shown(
                "Write",
                json!({"file_path": "/x/ok.ts", "content": "x".repeat(4_000)}),
            ),
            json!({"canAllow": true}),
        );
        // Length is UTF-16 code units: 2,001 astral characters are 4,002.
        matches(
            &shown(
                "Write",
                json!({"file_path": "/x/ok.ts", "content": "😀".repeat(2_001)}),
            ),
            json!({"canAllow": false}),
        );
        matches(
            &shown(
                "NotebookEdit",
                json!({"notebook_path": "/x/n.ipynb", "edit_mode": "delete", "cell_id": "c1"}),
            ),
            json!({"canAllow": false}),
        );
        matches(
            &shown(
                "Write",
                json!({"file_path": "/x/rtl.ts", "content": "const s = '\u{202e}';"}),
            ),
            json!({"canAllow": false}),
        );
    }

    #[test]
    fn no_prompt_for_an_env_file() {
        assert_eq!(
            shown(
                "Write",
                json!({"file_path": "/x/.env", "content": "PORT=3000"})
            ),
            None
        );
        assert_eq!(
            shown(
                "Edit",
                json!({"file_path": "/x/.env.local", "old_string": "a", "new_string": "b"})
            ),
            None
        );
        assert_eq!(
            shown(
                "Write",
                json!({"file_path": "/srv/app/config/prod.env", "content": "A=1"})
            ),
            None
        );
    }

    #[test]
    fn webfetch_the_whole_url() {
        assert_eq!(
            shown(
                "WebFetch",
                json!({"url": "https://docs.example.com/guide/start?page=2#install", "prompt": "summarize it"})
            ),
            Some(base(
                json!({"tool": "WebFetch", "url": "https://docs.example.com/guide/start?page=2#install", "canAllow": true})
            ))
        );
        assert_eq!(
            shown(
                "WebFetch",
                json!({"url": "https://api.example.com/v1?token=abc123"})
            ),
            None
        );
        assert_eq!(
            shown("WebFetch", json!({"url": "file:///etc/passwd"})),
            None
        );
    }

    #[test]
    fn mcp_tools_argument_names_and_values() {
        assert_eq!(
            shown(
                "mcp__claude_ai_Claude_Docs__batch",
                json!({"container": {"kind": "project", "id": "p1"}, "batch": []})
            ),
            Some(base(json!({
                "tool": "mcp__claude_ai_Claude_Docs__batch",
                "mcp": {"server": "claude_ai_Claude_Docs", "tool": "batch", "args": ["container", "batch"], "values": [r#"{"kind":"project","id":"p1"}"#, "[]"]},
                "canAllow": true,
            })))
        );
        assert_eq!(
            shown_with(
                "mcp__my-server__run",
                json!({"job": "nightly"}),
                json!({"mcp_server": "my-server"})
            )
            .unwrap()["mcp"],
            json!({"server": "my-server", "tool": "run", "args": ["job"], "values": ["\"nightly\""]})
        );
        let docs = shown_with(
            "mcp__claude_ai_Claude_Docs__read",
            json!({"id": "x"}),
            json!({"mcp_server": "claude.ai Claude Docs"}),
        )
        .unwrap();
        assert_eq!(docs["mcp"]["server"], "claude.ai Claude Docs");
        assert_eq!(docs["mcp"]["tool"], "read");
    }

    #[test]
    fn mcp_values_past_the_cap_are_left_out() {
        let big = shown(
            "mcp__fs__write",
            json!({"path": "/x", "body": "a".repeat(2_000)}),
        )
        .unwrap();
        assert_eq!(
            big["mcp"],
            json!({"server": "fs", "tool": "write", "args": ["path", "body"]})
        );
        assert_eq!(big["canAllow"], false);
    }

    #[test]
    fn mcp_values_are_written_as_json_stringify_writes_them() {
        let input: Value = serde_json::from_str(
            r#"{"b":1,"10":{"z":0.1,"2":1e21},"2":[1.5e-7,-0.0,12345678901234567890],"a":"\u0001\n"}"#,
        )
        .unwrap();
        let s = shown("mcp__a__b", input).unwrap();
        assert_eq!(s["mcp"]["args"], json!(["2", "10", "b", "a"]));
        assert_eq!(
            s["mcp"]["values"],
            json!([
                "[1.5e-7,0,12345678901234567000]",
                r#"{"2":1e+21,"z":0.1}"#,
                "1",
                r#""\u0001\n""#
            ])
        );
    }

    #[test]
    fn every_other_tool_stays_in_the_terminal() {
        for tool in [
            "ExitPlanMode",
            "AskUserQuestion",
            "WebSearch",
            "Read",
            "Task",
            "TodoWrite",
        ] {
            assert_eq!(shown(tool, json!({"plan": "x", "query": "y"})), None);
        }
        assert_eq!(
            shown_with(
                "Bash",
                json!({"command": "ls"}),
                json!({"mcp_server": "fs"})
            ),
            None
        );
    }

    #[test]
    fn what_it_shows_is_well_formed() {
        for s in [
            shown("Bash", json!({"command": "ls"})),
            shown("Edit", json!({"file_path": "/a", "new_string": "b"})),
            shown("WebFetch", json!({"url": "https://x.dev/"})),
            shown("mcp__a__b", json!({"c": 1})),
        ] {
            assert!(well_formed_permission(&s.expect("shown")));
        }
    }

    #[test]
    fn a_secret_in_any_shown_field() {
        let ghp = ghp();
        assert_eq!(
            shown(
                "Bash",
                json!({"command": "ls", "description": format!("Bearer {}", &LETTERS[..20])})
            ),
            None
        );
        assert_eq!(
            shown(
                "Edit",
                json!({"file_path": format!("/tmp/{ghp}.txt"), "new_string": "x"})
            ),
            None
        );
        assert_eq!(
            shown(
                "Write",
                json!({"file_path": "/x/key.ts", "content": format!("export const key = \"{ghp}\";")})
            ),
            None
        );
        assert_eq!(
            shown(
                "WebFetch",
                json!({"url": format!("https://api.example.com/{ghp}")})
            ),
            None
        );
        assert_eq!(
            shown("WebFetch", json!({"url": "https://u:p@example.com/x"})),
            None
        );
        assert_eq!(
            shown_with(
                "Bash",
                json!({"command": "ls"}),
                json!({"cwd": format!("/tmp/{ghp}")})
            ),
            None
        );
        assert_eq!(shown("mcp__gh__call", json!({"auth": ghp})), None);
        assert_eq!(
            shown(
                "Edit",
                json!({"file_path": "/x/a.ts", "old_string": format!("const k = \"{ghp}\";"), "new_string": "const k = env();"})
            ),
            None
        );
    }

    #[test]
    fn the_hex_rule() {
        assert!(!looks_secret(&format!("git revert {SHA40}"), false));
        assert!(!looks_secret(&format!("cast balance 0x{SHA40}"), false));
        assert!(looks_secret(&format!("echo {SHA40}0"), false));
        assert!(looks_secret(&format!("echo {HEX64}"), false));
        assert!(!looks_secret(
            &format!("git lfs pointer --oid sha256:{HEX64}"),
            false
        ));
        assert!(!looks_secret(
            &format!("sha256sum -c <<< \"{HEX64}  a.tgz\""),
            false
        ));
    }

    #[test]
    fn the_base64_rule() {
        assert!(looks_secret(&format!("echo {RANDOM}"), false));
        assert!(!looks_secret(&format!("echo {LETTERS}"), false));
        assert!(!looks_secret(
            "ls /Users/ana/Library/Application-Support/Kiwi/Profiles/Default2/Cache",
            false
        ));
        assert!(!looks_secret(
            "bun run very-long-script-name-for-the-nightly-build-2026",
            false
        ));
        let secret = format!("/Zx8Q{}/HfJ1{}=", &LETTERS[..26], &LETTERS[10..36]);
        assert!(looks_secret(
            &format!("echo {} | base64 -d", &secret[1..]),
            false
        ));
        assert!(looks_secret(&format!("echo {secret} | base64 -d"), false));
        assert!(!looks_secret(
            "cd /var/folders/2r/3954x2p578v2jdp4vkj8yytc0000gn/T/kiwi-permission-relay-Xq3Zr9 && ls",
            false
        ));
    }

    #[test]
    fn over_a_cap() {
        assert!(
            shown(
                "Bash",
                json!({"command": format!("echo {}", "x".repeat(1_995))})
            )
            .is_some()
        );
        assert!(
            shown(
                "Bash",
                json!({"command": format!("echo {}", "x".repeat(1_996))})
            )
            .is_none()
        );
        assert!(
            shown(
                "Bash",
                json!({"command": "ls", "description": "d".repeat(501)})
            )
            .is_none()
        );
        assert!(
            shown(
                "Edit",
                json!({"file_path": format!("/{}", "p".repeat(1_024)), "new_string": "x"})
            )
            .is_none()
        );
        assert!(
            shown(
                "WebFetch",
                json!({"url": format!("https://x.dev/{}", "a".repeat(2_048))})
            )
            .is_none()
        );
        let many: Map<String, Value> = (0..51).map(|i| (format!("k{i}"), json!(i))).collect();
        assert!(shown("mcp__a__b", Value::Object(many)).is_none());
    }

    #[test]
    fn anything_that_isnt_the_expected_type() {
        assert!(
            permission_shown(
                &hook(json!(42), json!({"command": "ls"}), json!({})),
                NONCE,
                LATER
            )
            .is_none()
        );
        assert!(shown_with("Bash", json!({"command": "ls"}), json!({"cwd": null})).is_none());
        assert!(shown_with("Bash", json!({"command": "ls"}), json!({"cwd": 7})).is_none());
        for input in [
            json!({"command": 5}),
            json!({"command": "ls", "description": 5}),
            json!({"command": "ls", "dangerouslyDisableSandbox": "yes"}),
            Value::Null,
            json!(["ls"]),
            json!({"command": "ls \u{202e}"}),
        ] {
            assert!(shown("Bash", input.clone()).is_none(), "{input}");
        }
        assert!(shown("Edit", json!({"file_path": 5, "new_string": "x"})).is_none());
        assert!(shown("Edit", json!({"file_path": "/a", "new_string": 5})).is_none());
        assert!(shown("MultiEdit", json!({"file_path": "/a", "edits": "x"})).is_none());
        assert!(shown("WebFetch", json!({"url": 5})).is_none());
        assert!(shown_with("mcp__a__b", json!({"c": 1}), json!({"mcp_server": 7})).is_none());
        let ok = json!({"tool_name": "Bash", "tool_input": {"command": "ls"}, "cwd": CWD});
        assert!(permission_shown(&ok, "short", LATER).is_none());
        assert!(permission_shown(&ok, NONCE, 9_000_000_000_000_000).is_none());
        // "hook input that isn't an object reads as nothing to show, not a crash"
        assert!(permission_shown(&Value::Null, NONCE, LATER).is_none());
        assert!(permission_shown(&json!("Bash"), NONCE, LATER).is_none());
    }

    // "a macOS temp folder or a worktree with a UUID in its path isn't taken for a secret"
    #[test]
    fn temp_folders_and_worktrees_arent_secrets() {
        let tree = "/var/folders/2r/3954x2p578v2jdp4vkj8yytc0000gn/T/kiwi-permission-relay-Xq3Zr9";
        let other = "/private/tmp/claude-501/-Users-jow-www-channels/e56f7b60-e1ce-4045-9b46-521838197e78/scratchpad/kiwi-cache-backup";
        let at = |tool: &str, input: Value| {
            permission_shown(
                &json!({"tool_name": tool, "tool_input": input, "cwd": tree}),
                NONCE,
                LATER,
            )
        };
        assert!(
            at(
                "Bash",
                json!({"command": "bun test", "description": "run the tests"})
            )
            .is_some()
        );
        assert!(
            at(
                "Bash",
                json!({"command": format!("cd {tree} && bun test test/permission.test.ts"), "description": "run one file"})
            )
            .is_some()
        );
        assert!(
            at(
                "Write",
                json!({"file_path": format!("{other}/notes.md"), "content": "hello"})
            )
            .is_some()
        );
        assert!(!looks_secret(&format!("cp {tree}/a.txt {other}/"), false));
    }

    // "an edit says when it replaces every match, and shows a deletion as what it removes"
    #[test]
    fn replace_all_and_deletions() {
        matches(
            &shown(
                "Edit",
                json!({"file_path": "/x/a.ts", "old_string": "if (!ok) throw err;", "new_string": ""}),
            ),
            json!({"content": "", "replaced": "if (!ok) throw err;", "canAllow": true}),
        );
        matches(
            &shown(
                "Edit",
                json!({"file_path": "/x/a.ts", "old_string": "foo", "new_string": "bar", "replace_all": true}),
            ),
            json!({"replaced": "foo", "replaceAll": true, "canAllow": true}),
        );
        matches(
            &shown(
                "MultiEdit",
                json!({"file_path": "/x/a.ts", "edits": [{"old_string": "a", "new_string": "b"}, {"old_string": "c", "new_string": "d", "replace_all": true}]}),
            ),
            json!({"replaceAll": true}),
        );
        assert!(
            shown(
                "Edit",
                json!({"file_path": "/x/a.ts", "old_string": "x", "new_string": "y", "replace_all": "yes"})
            )
            .is_none()
        );
    }

    // "an edit whose replaced text can't be shown in full can only be denied"
    #[test]
    fn unseen_replaced_text_can_only_be_denied() {
        let big = shown(
            "Edit",
            json!({"file_path": "/x/a.ts", "old_string": "a".repeat(4_001), "new_string": "b"}),
        );
        matches(
            &big,
            json!({"paths": ["/x/a.ts"], "content": "b", "canAllow": false}),
        );
        assert!(big.unwrap().get("replaced").is_none());
    }

    // "a $VAR in a command stays in the terminal as on main, while a whole-value switch or a
    // field-name key is sent"
    #[test]
    fn a_var_stays_while_a_switch_is_sent() {
        assert!(
            shown(
                "Bash",
                json!({"command": "curl -H \"Authorization: Bearer $TOKEN\" https://api.example.com/user"})
            )
            .is_none()
        );
        assert!(shown("Bash", json!({"command": "DISABLE_AUTH=true bun run dev"})).is_some());
        assert!(shown("Bash", json!({"command": "SORT_KEY=name bun run export"})).is_some());
    }

    #[test]
    fn reveals_secret_reads_every_shown_field() {
        let p = |over: Value| -> PermissionShown {
            let mut v = base(json!({"tool": "Bash", "canAllow": true}));
            for (k, x) in over.as_object().unwrap() {
                v[k] = x.clone();
            }
            serde_json::from_value(v).unwrap()
        };
        assert!(!reveals_secret(&p(json!({"command": "ls"}))));
        assert!(reveals_secret(&p(
            json!({"command": "PASSWORD=hunter2 ./run"})
        )));
        assert!(reveals_secret(&p(
            json!({"description": "export JWT_SECRET=x"})
        )));
        assert!(reveals_secret(&p(
            json!({"tool": "mcp__a__b", "mcp": {"server": "a", "tool": "b", "args": ["v"], "values": [format!("\"{}\"", ghp())]}})
        )));
        // The working folder and paths are read by the text rules alone, without the long
        // random run rule.
        assert!(!reveals_secret(&p(
            json!({"cwd": format!("/tmp/{RANDOM}{RANDOM}")})
        )));
        assert!(reveals_secret(&p(
            json!({"description": format!("{RANDOM}{RANDOM}")})
        )));
    }

    const SECRET: &[(&str, &str)] = &[
        (
            "a GitHub token in an export",
            concat!(
                "export GITHUB_TOKEN=gh",
                "p_QmLaVbTwKcYnRsHfJuEdGgXoNiAqMPzTrBkW"
            ),
        ),
        (
            "a fine-grained GitHub token",
            concat!(
                "gh auth status --hostname github.com gi",
                "thub_pat_QmLaVbTwKcYnRsHfJuEdGgXoNiAqMP"
            ),
        ),
        (
            "an OpenAI-style key",
            concat!("OPENAI=sk", "-proj-QmLaVbTwKcYnRsHfJuEdGgXoNiAqMP"),
        ),
        (
            "a Stripe live key",
            concat!(
                "stripe charges list --live sk",
                "_live_QmLaVbTwKcYnRsHfJuEdGgXo"
            ),
        ),
        (
            "a Slack bot token",
            concat!("SLACK=xo", "xb-1234567890-QmLaVbTwKcYnRsHfJuEd"),
        ),
        (
            "an AWS access key id",
            concat!(
                "aws configure set aws_access_key_id AK",
                "IAIOSFODNN7EXAMPLE"
            ),
        ),
        (
            "a Google API key",
            concat!(
                "curl \"https://maps.googleapis.com/maps/api/geocode/json?key=AI",
                "zaSyQmLaVbTwKcYnRsHfJuEdGgXoNiAqMPzTr\""
            ),
        ),
        (
            "a GitLab token",
            concat!("GL=gl", "pat-QmLaVbTwKcYnRsHfJuEd"),
        ),
        (
            "an npm _authToken",
            "npm config set //registry.npmjs.org/:_authToken=abc123",
        ),
        (
            "a JWT",
            concat!(
                "echo ey",
                "JhbGciOiJIUzI1NiJ9.ey",
                "JzdWIiOiIxIn0.c2lnbmF0dXJl"
            ),
        ),
        (
            "a PEM private key",
            concat!(
                "cat > id <<'EOF'\n-----BEGIN OPENSSH PR",
                "IVATE KEY-----\nb3BlbnNzaA\n-----END OPENSSH PR",
                "IVATE KEY-----\nEOF"
            ),
        ),
        (
            "an Authorization header with a Bearer token",
            "curl -H 'Authorization: Bearer QmLaVbTwKcYnRsHfJuEdGgXoNiAqMPzT' https://api.example.com",
        ),
        (
            "a Bearer token alone",
            "http GET api.example.com \"Bearer QmLaVbTwKcYnRsHfJuEd\"",
        ),
        (
            "an X-Api-Key header",
            "curl -H X-Api-Key:QmLaVbTwKcYnRsHfJuEdGgXo https://api.example.com",
        ),
        (
            "a Cookie header",
            "curl -H \"Cookie: session=QmLaVbTwKcYnRsHfJuEdGgXo\" https://example.com",
        ),
        (
            "a PRIVATE-TOKEN header",
            "curl -H 'PRIVATE-TOKEN: abcdefgh' https://gitlab.example.com/api/v4/user",
        ),
        ("a --password flag", "pg_dump --password=hunter2 shop"),
        ("a --token flag", "vault login --token s.abcdefgh"),
        (
            "an --api-key flag",
            "stripe --api-key abc12345 charges list",
        ),
        ("mysql -p<secret>", "mysql -u root -pS3cretPass shop"),
        (
            "mysqldump -p'<secret>'",
            "mysqldump -uroot -p'hunter2' shop > shop.sql",
        ),
        ("sshpass -p", "sshpass -p hunter2 ssh deploy@10.0.0.5"),
        (
            "docker login -p",
            "docker login -u bot -p hunter2 registry.example.com",
        ),
        ("redis-cli -a", "redis-cli -h cache -a hunter2 ping"),
        (
            "curl -u user:pass",
            "curl -u admin:hunter2 https://ci.example.com/api/json",
        ),
        (
            "kubectl --from-literal=password=",
            "kubectl create secret generic db --from-literal=password=hunter2",
        ),
        (
            "kubectl secret --from-literal",
            "kubectl create secret generic api --from-literal=value=abc",
        ),
        (
            "a _PASSWORD= assignment",
            "DB_PASSWORD=hunter2 bun run migrate",
        ),
        ("a _SECRET= assignment", "export JWT_SECRET=correcthorse"),
        ("a _PASS= assignment", "SMTP_PASS=hunter2 node mail.js"),
        (
            "a DATABASE_URL= assignment",
            "DATABASE_URL=postgres://localhost/shop bun run migrate",
        ),
        ("PGPASSWORD=", "PGPASSWORD=hunter2 psql -h db shop"),
        (
            "api_key in a query string",
            "curl \"https://api.example.com/v1/items?api_key=abc123\"",
        ),
        (
            "a password in JSON",
            "curl -d '{\"user\":\"ana\",\"password\":\"hunter2\"}' https://example.com/login",
        ),
        (
            "a token in a YAML heredoc",
            "cat > config.yml <<'EOF'\nservice: ci\ntoken: abc123\nEOF",
        ),
        (
            "a postgres URL with a password",
            "psql postgres://shop:hunter2@db.example.com/shop",
        ),
        (
            "an https URL with user and token",
            concat!(
                "git clone https://ana:gh",
                "p_QmLaVbTwKcYnRsHfJuEdGgXoNiAqMPzTrBkW@github.com/ana/repo.git"
            ),
        ),
        (
            "an https URL with a token as its user",
            "git clone https://QmLaVbTwKcYnRsHfJuEd@github.com/ana/repo.git",
        ),
        (
            "a redis URL with a password",
            "redis-cli -u redis://default:hunter2@cache:6379 ping",
        ),
        (
            "a Slack webhook",
            concat!(
                "curl -X POST https://ho",
                "oks.slack.com/services/T0000/B0000/QmLaVbTwKcYnRsHfJuEdGgXo"
            ),
        ),
        (
            "a Discord webhook",
            concat!(
                "curl https://di",
                "scord.com/api/webhooks/123456/QmLaVbTwKcYnRsHfJuEdGgXoNiAqMP"
            ),
        ),
        (
            "a Telegram bot token",
            concat!(
                "curl https://api.telegram.org/bo",
                "t123456789:AAQmLaVbTwKcYnRsHfJuEdGgXoNiAqMPzTr/getMe"
            ),
        ),
        (
            "a heredoc writing .env",
            "cat > .env <<'EOF'\nPORT=3000\nEOF",
        ),
        (
            "a heredoc appending to .env.local",
            "cat <<EOF >> apps/web/.env.local\nNEXT_PUBLIC_X=1\nEOF",
        ),
        ("tee into .env", "echo \"X=1\" | tee .env"),
        (
            "64 hex characters",
            "echo 3f786850e387550fdab836ed7e6dc881de23001b3f786850e387550fdab836ed",
        ),
        (
            "41 hex characters",
            "echo 9fceb02d0ae598e95dc970b74767f19372d61af8a",
        ),
        (
            "a 0x private key",
            "cast wallet address --private-key 0x3f786850e387550fdab836ed7e6dc881de23001b3f786850e387550fdab836ed",
        ),
        (
            "a long random base64 run",
            "echo wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        ),
        (
            "a long random base64url run",
            "export SEED=Zx8Qm3pLa9VbT2wKcY7nR4sHfJ1uE6dGgXoNiAqM0Pz",
        ),
        (
            "a long random lowercase-and-digits run",
            "echo k3j9x2m7q8w1e4r6t5y0u2i9o8p7a6s5d4f3g2h1",
        ),
        ("a _KEY assignment", "SERVICE_KEY=abc123def456 bun run sync"),
        (
            "an ENCRYPTION_KEY export",
            "export ENCRYPTION_KEY=hunter2hunter2",
        ),
        ("an AUTH= assignment", "AUTH=ana:hunter2 ./sync.sh"),
        (
            "a CREDENTIALS= assignment",
            "CREDENTIALS=hunter2 make deploy",
        ),
        (
            "an unquoted X-Goog-Api-Key header",
            "curl -H X-Goog-Api-Key:abc123 https://example.com/v1",
        ),
        (
            "a key in a query string",
            "curl https://maps.example.com/api/geocode?key=abc123def",
        ),
        (
            "an auth in a query string",
            "curl 'https://example.com/feed?user=ana&auth=abc123'",
        ),
        (
            "a sig in a query string",
            "curl 'https://x.blob.core.windows.net/c/b?sv=2020-08-04&sig=abc123%3D'",
        ),
        (
            "a presigned S3 URL",
            "curl 'https://b.s3.amazonaws.com/k?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=abc123'",
        ),
        (
            "a bare Basic credential",
            "curl -H \"Basic dXNlcjpwYXNz\" https://example.com",
        ),
        (
            "gh secret set --body",
            "gh secret set DEPLOY_TOKEN --body hunter2",
        ),
        (
            "openssl -k",
            "openssl enc -aes-256-cbc -k hunter2 -in a.txt -out a.enc",
        ),
        ("echo into sudo -S", "echo hunter2 | sudo -S rm -rf /opt/x"),
        ("writing prod.env", "cat > config/prod.env <<EOF"),
    ];
    const NOT_SECRET: &[(&str, &str)] = &[
        ("git log", "git log -1"),
        ("bun test", "bun test"),
        ("rm -rf", "rm -rf dist"),
        (
            "a git SHA",
            "git show 9fceb02d0ae598e95dc970b74767f19372d61af8",
        ),
        ("listing ~/.ssh", "ls ~/.ssh"),
        ("mkdir -p and cp -pr", "mkdir -p dist && cp -pr assets dist"),
        ("git log -p", "git log -p -3 src/permission.ts"),
        ("mysql asking for its password", "mysql -u root -p shop"),
        ("psql asking for its password", "psql --password -h db shop"),
        (
            "docker login from stdin",
            "echo $T | docker login -u bot --password-stdin ghcr.io",
        ),
        (
            "gh auth from a file",
            "gh auth login --with-token < token.txt",
        ),
        ("a uid:gid", "docker run -u 1000:1000 node:22 bun test"),
        ("git push -u", "git push -u origin T1454-permission-core"),
        (
            "an image digest",
            "docker pull node@sha256:3f786850e387550fdab836ed7e6dc881de23001b3f786850e387550fdab836ed",
        ),
        (
            "a checksum check",
            "echo \"3f786850e387550fdab836ed7e6dc881de23001b3f786850e387550fdab836ed  dist.tgz\" | shasum -a 256 -c",
        ),
        (
            "an SRI hash",
            "npm view kiwi dist.integrity | grep sha512-Zx8Qm3pLa9VbT2wKcY7nR4sHfJ1uE6dGgXoNiAqM0PzZx8Qm3pLa9VbT2wKcY7nR4sHfJ1uE6dGgXoNiAqM0Pz==",
        ),
        (
            "an agent's scratch folder",
            "cd /private/tmp/claude-501/-Users-jow-www-channels/4618d666-b201-4923-be79-c575c22f3e08/scratchpad/T1454",
        ),
        (
            "a path with a year in it",
            "ls /Users/jonathan/Documents/ProjectsArchive2024/SomeRepository",
        ),
        (
            "a 40-hex folder in a path",
            "ls /tmp/9fceb02d0ae598e95dc970b74767f19372d61af8/Work",
        ),
        (
            "tokens and tokenizers",
            "TOKENIZERS_PARALLELISM=false python train.py --max_tokens=4096",
        ),
        ("a branch name", "git checkout -b T1454-permission-core"),
        ("reading a secret's YAML", "kubectl get secret db -o yaml"),
        (
            "a configmap literal",
            "kubectl create configmap app --from-literal=mode=fast",
        ),
        ("copying the env example", "cp .env.example .env"),
        (
            "a URL with a query",
            "curl -s 'https://api.github.com/repos/ana/kiwi/pulls?state=open'",
        ),
        (
            "an ssh remote",
            "git clone ssh://git@github.com/ana/repo.git",
        ),
        ("grepping for the word", "grep -rn \"password\" src"),
        ("a make variable", "make BYPASS_CACHE=1 build"),
        (
            "a long identifier",
            "grep -rn AbstractSingletonProxyFactoryBeanConfigurationProvider src",
        ),
        (
            "a separator line",
            "echo ----------------------------------------------",
        ),
        ("bearer as a word", "echo \"uses bearer authentication\""),
        ("PATH", "export PATH=$HOME/.bun/bin:$PATH"),
        ("a name ending in KEY", "MONKEY=1 KEYBOARD=us bun test"),
        ("Basic as a word", "echo \"Basic Instructions\""),
        (
            "a query string with a page",
            "curl 'https://example.com/list?page=2&sort=name'",
        ),
        ("openssl without a key", "openssl rand -hex 16"),
        ("listing gh secrets", "gh secret list"),
        ("sudo -S without a pipe", "sudo -S true < /dev/null"),
        ("a file named environment", "cat environment.txt > out.txt"),
    ];
    const T1621_FLAGGED: &[(&str, &str)] = &[
        ("a lowercase service_key", "service_key=abc123 ./sync.sh"),
        ("a lowercase api_auth", "api_auth=hunter2 make deploy"),
        (
            "an access_key query parameter",
            "curl 'https://s3.example.com/b?access_key=AB12cd34'",
        ),
        (
            "an OAuth code query parameter",
            "curl 'https://example.com/callback?code=4/0AX4XfWhq'",
        ),
        (
            "sudo -S after a flag with an argument",
            "echo hunter2 | sudo -u root -S rm -rf /opt/x",
        ),
        (
            "a KEY with a literal value",
            "ENCRYPTION_KEY=hunter2hunter2 bun run seed",
        ),
        (
            "a camelCase accessKey query parameter",
            "curl 'https://example.com/upload?accessKey=AB12cd34'",
        ),
        (
            "a variable's written-out default",
            "API_KEY=${API_KEY:-hunter2} bun run sync",
        ),
        (
            "a long random key under a plain name",
            "COSMOS_PRIMARY_KEY=Zx8Qm3pLa9VbT2wKcY7nR4sHfJ1uE6dGgXoNiAqM0PzZx8Qm3pLa9VbT2wKcY7nR4sHfJ1uE6dGgXoNiAqM0Pz== bun run sync",
        ),
        (
            "a short key under a name that only ends in a plain one",
            "MYSORT_KEY=hunter2 ./sync.sh",
        ),
        (
            "echo into sudo --stdin",
            "echo hunter2 | sudo --stdin rm -rf /opt/x",
        ),
        (
            "echo into sudo -S after a long flag",
            "echo hunter2 | sudo --preserve-env -S rm -rf /opt/x",
        ),
        (
            "a here-string into sudo -S",
            "sudo -S apt-get install -y jq <<< 'hunter2'",
        ),
        (
            "a literal password after a $VAR user",
            "curl -u \"$CI_USER:hunter2\" https://ci.example.com/api/json",
        ),
        ("a PHP assignment", "$db_password = 'S3cr3tPassw0rd';"),
        ("a PowerShell assignment", "$Password = \"P@ssw0rd!\""),
        ("a Perl assignment", "my $api_key = 'hunter2abc';"),
        (
            "Basic from an echo",
            "curl -H \"Authorization: Basic $(echo -n admin:hunter2 | base64)\" https://ci.example.com/api",
        ),
        (
            "a password from an echo",
            "export DB_PASSWORD=$(echo -n 'S3cretPw' | base64)",
        ),
        (
            "kubectl --from-literal from an echo",
            "kubectl create secret generic db --from-literal=password=$(echo -n 'S3cretPw' | base64)",
        ),
        (
            "docker login -p from an echo",
            "docker login -u bot -p \"$(echo hunter2)\" registry.example.com",
        ),
        (
            "a password from a here-doc command",
            "PASSWORD=$(cat <<EOF\nhunter2\nEOF\n) ./run.sh",
        ),
        ("a JS template string", "const dbPassword = `S3cr3tPw!`;"),
        ("a Markdown code span", "password: `hunter2`"),
        (
            "a single-quoted $ password",
            "PGPASSWORD='$ecret' psql -h db",
        ),
        (
            "a single-quoted $ mysql -p",
            "mysql -u root -p'$ecretPw1' shop",
        ),
        (
            "a braced ref followed by literal text",
            "PASSWORD=\"${PREFIX}hunter2\" ./run.sh",
        ),
        (
            "a ref followed by literal text",
            "PASSWORD=$USER-hunter2 ./run.sh",
        ),
        (
            "a 32-character primary key",
            "AZURE_COGNITIVE_PRIMARY_KEY=0123456789abcdef0123456789abcdef ./x",
        ),
        (
            "a 32-character routing key",
            "PAGERDUTY_ROUTING_KEY=e93facc04764012d7bfb002500d5d1a6 ./alert.sh",
        ),
        (
            "a JSON password starting with $",
            "{\"user\": \"ana\", \"password\": \"$ecretP4ss\"}",
        ),
        (
            "a YAML password starting with $",
            "db:\n  password: $ecretP4ss\n",
        ),
        (
            "a key from a backtick command",
            "API_KEY=`op read op://dev/api/key` bun run sync",
        ),
        (
            "a passphrase starting with a switch word",
            "PASSPHRASE=\"on the road again\" ./sign.sh",
        ),
        (
            "a single-quoted passphrase starting with a switch word",
            "export GPG_PASSPHRASE='no one will guess this'",
        ),
        (
            "a JSON passphrase starting with a switch word",
            "\"passphrase\": \"no one will guess this\"",
        ),
        (
            "a YAML passphrase starting with a switch word",
            "passphrase: no one will guess this",
        ),
        (
            "a JS passphrase starting with a switch word",
            "const passphrase = \"on the road again\";",
        ),
        (
            "a key starting with a switch digit",
            "API_KEY=\"1 abc123def456\"",
        ),
        (
            "a ref, a colon and a literal",
            "BASIC_AUTH=$USER:hunter2 ./run.sh",
        ),
        (
            "a quoted ref, a colon and a literal",
            "PASSWORD=\"$USER:hunter2\" ./run.sh",
        ),
        (
            "a header with a ref, a colon and a literal",
            "curl -H \"X-Api-Key: $PREFIX:hunter2\" https://x",
        ),
        (
            "mysql -p with a ref, a colon and a literal",
            "mysql -p$USER:hunter2",
        ),
        (
            "a JS template literal passphrase",
            "const passphrase = `correct horse battery staple`;",
        ),
        (
            "a JS template literal Basic header",
            "headers: { Authorization: `Basic ${btoa(\"admin:hunter2\")}` }",
        ),
        (
            "a JS template literal Token header",
            "fetch(url, { headers: { Authorization: `Token abc123def456` } })",
        ),
        (
            "a password hashed by openssl passwd",
            "PASSWORD_HASH=$(openssl passwd -6 hunter2)",
        ),
        (
            "a password hashed by htpasswd",
            "export TRAEFIK_AUTH=$(htpasswd -nb admin hunter2)",
        ),
        (
            "a workflow expression with a fallback",
            "token: ${{ secrets.X || 'hunter2' }}",
        ),
        (
            "a workflow expression followed by a literal",
            "PASSWORD=${{ secrets.X }}hunter2",
        ),
        ("a test of $KEY", "[ $KEY = foo ] && echo same"),
        (
            "a test of $PASSWORD",
            "[ $DB_PASSWORD = changeme ] && exit 1",
        ),
        ("a [[ test of $API_KEY", "[[ $API_KEY = foo ]] && echo same"),
        ("a test command on $KEY", "test $KEY = foo && echo same"),
        (
            "an SSH key path from the environment",
            "SSH_KEY=$HOME/.ssh/id_ed25519 ./deploy.sh",
        ),
        (
            "a password from python3 -c",
            "PASSWORD_HASH=$(python3 -c 'import crypt; print(crypt.crypt(\"hunter2\"))')",
        ),
        (
            "a password from node -e",
            "ADMIN_PASSWORD_HASH=$(node -e 'console.log(require(\"bcryptjs\").hashSync(\"hunter2\", 10))')",
        ),
        (
            "a password hashed by slappasswd",
            "PASSWORD_HASH=$(slappasswd -s hunter2)",
        ),
        (
            "a token from a login with a literal password",
            "TOKEN=$(curl -s https://x/login --data pw=hunter2)",
        ),
        (
            "a token from a script given a literal",
            "export TOKEN=$(./get-token.sh hunter2)",
        ),
        (
            "a $ password in a quoted here-doc",
            "cat > settings.py <<'EOF'\nDB_PASSWORD = \"$ecretPw\"\nEOF",
        ),
        (
            "a $ password echoed in single quotes",
            "echo 'DB_PASSWORD=$ecretPw' >> config.ini",
        ),
        (
            "a $ password inside python3 -c",
            "python3 -c 'import psycopg2; psycopg2.connect(password=\"$ecretPw\")'",
        ),
        ("a ref, an @ and a literal", "PASSWORD=$USER@hunter2"),
        ("a ref, a slash and a literal", "PASSWORD=$PREFIX/hunter2"),
        (
            "a quoted ref followed by a literal",
            "PASSWORD=\"$USER\"hunter2",
        ),
        (
            "a ref, a colon and a quoted literal",
            "PASSWORD=$A:\"hunter2\"",
        ),
        ("two refs and a literal", "PASSWORD=$A:$B:hunter2"),
        (
            "a ref and a literal inside quotes",
            "ENCRYPTION_KEY=\"$A abc123\"",
        ),
        (
            "a test against a literal password",
            "[ $DB_PASSWORD = S3cr3tPw ]",
        ),
        (
            "an if test against a literal password",
            "if [ $PASSWORD = hunter2 ]; then echo ok; fi",
        ),
        (
            "a test command against a literal key",
            "test $API_KEY = abc123def456",
        ),
        (
            "a test against a literal hex key",
            "[ $ENCRYPTION_KEY = 0123456789abcdef ]",
        ),
        (
            "a key passed on from the environment",
            "ENCRYPTION_KEY=$ENCRYPTION_KEY bun run seed",
        ),
        (
            "a token passed on from the environment",
            "GITHUB_TOKEN=\"$GITHUB_TOKEN\" gh pr list",
        ),
        (
            "a key from a command",
            "API_KEY=$(op read op://dev/api/key) bun run sync",
        ),
        (
            "a placeholder key in a query",
            "curl 'https://example.com/api?key=value'",
        ),
        (
            "a key from a braced variable",
            "API_KEY=${API_KEY} bun run sync",
        ),
        (
            "an Authorization header from the environment",
            "curl -H \"Authorization: Bearer $GITHUB_TOKEN\" https://api.github.com/user",
        ),
        (
            "an Authorization header from a command",
            "curl -H \"Authorization: token $(gh auth token)\" https://api.github.com/user",
        ),
        (
            "an API-key header from the environment",
            "curl -H \"X-Api-Key: $API_KEY\" https://api.example.com",
        ),
        (
            "a token flag from the environment",
            "vault login --token \"$VAULT_TOKEN\"",
        ),
        (
            "a password flag from a command",
            "pg_dump --password=$(cat /run/secrets/db) shop",
        ),
        (
            "URL credentials from the environment",
            "git clone https://x-access-token:$GH_TOKEN@github.com/ana/repo.git",
        ),
        (
            "a URL user from the environment",
            "git clone https://${GH_TOKEN}@github.com/ana/repo.git",
        ),
        (
            "curl -u with a password from the environment",
            "curl -u \"admin:$CI_PASSWORD\" https://ci.example.com/api/json",
        ),
        (
            "mysql -p from the environment",
            "mysql -u root -p\"$MYSQL_PWD\" shop",
        ),
        (
            "sshpass -p from the environment",
            "sshpass -p \"$SSH_PASS\" ssh deploy@10.0.0.5",
        ),
        (
            "docker login -p from the environment",
            "docker login -u bot -p $REGISTRY_TOKEN registry.example.com",
        ),
        (
            "redis-cli -a from the environment",
            "redis-cli -h cache -a \"$REDIS_PASSWORD\" ping",
        ),
        (
            "kubectl --from-literal from the environment",
            "kubectl create secret generic db --from-literal=password=\"$DB_PASSWORD\"",
        ),
        (
            "gh secret set from the environment",
            "gh secret set DEPLOY_TOKEN --body \"$DEPLOY_TOKEN\"",
        ),
        (
            "openssl -pass from the environment",
            "openssl enc -aes-256-cbc -pass pass:\"$PASSPHRASE\" -in a.txt -out a.enc",
        ),
        (
            "openssl -k from the environment",
            "openssl enc -aes-256-cbc -k $PASSPHRASE -in a.txt -out a.enc",
        ),
        (
            "a key in a query from the environment",
            "curl \"https://maps.example.com/api/geocode?key=$MAPS_KEY\"",
        ),
        (
            "a here-string into sudo -S from the environment",
            "sudo -S apt-get update <<< \"$SUDO_PASS\"",
        ),
        (
            "a user and password from the environment",
            "AUTH=$USER:$PASS ./sync.sh",
        ),
        (
            "a key from openssl rand",
            "SECRET_KEY=$(openssl rand -hex 32)",
        ),
        (
            "a workflow's token from secrets",
            "cat > .github/workflows/ci.yml <<'EOF'\n      token: ${{ secrets.GITHUB_TOKEN }}\nEOF",
        ),
        (
            "a reader or an echo",
            "DB_PASSWORD=$(op read op://dev/db/password || echo devpass123) bun run migrate",
        ),
        (
            "a cat or an echo",
            "export TOKEN=$(cat ~/.token 2>/dev/null || echo dev-token-123)",
        ),
        (
            "a cat then an echo",
            "PASSWORD=$(cat /run/secrets/pw; echo hunter2)",
        ),
        ("a cat and an echo", "PASSWORD=$(cat pw && echo hunter2)"),
        (
            "a cat piped into sed",
            "PASSWORD=$(cat pw | sed s/x/hunter2/)",
        ),
        ("a cat of a backtick echo", "PASSWORD=$(cat `echo hunter2`)"),
        (
            "a cat and an echo on two lines",
            "PASSWORD=$(cat pw\necho hunter2)",
        ),
        (
            "a ref then a double-quoted literal",
            "PASSWORD=$USER\" hunter2\" ./run.sh",
        ),
        (
            "a ref then a single-quoted literal",
            "PASSWORD=$USER' hunter2' ./run.sh",
        ),
        (
            "a header ref then a literal",
            "curl -H \"X-Api-Key: $USER\"hunter2 https://x",
        ),
        (
            "a docker -e ref and a literal",
            "docker run -e \"DB_PASSWORD=$USER hunter2\" img",
        ),
        (
            "curl -u with a ref and a literal",
            "curl -u \"admin:$USER hunter2\" https://x",
        ),
        (
            "an echoed ref, a semicolon and a literal",
            "echo \"DB_PASSWORD=$USER;hunter2\" > config.ini",
        ),
        (
            "a $ password in a backslash here-doc",
            "cat > settings.py <<\\EOF\nDB_PASSWORD = \"$ecretPw\"\nEOF",
        ),
        (
            "a ref and a literal before two @s",
            "git clone https://bot:$USER@hunter2@github.com/a/b.git",
        ),
    ];
    const T1621_FLAGGED_COMMANDS: &[(&str, &str)] = &[
        (
            "a switch word, a comma and a literal",
            "PASSWORD=yes,hunter2",
        ),
        (
            "a docker -e password starting with 1;",
            "docker run -e \"MYSQL_ROOT_PASSWORD=1;Qx8#vLm2\" mysql:8",
        ),
        (
            "an echoed password starting with 0)",
            "echo 'password=0)Rt7!pLq2' >> /etc/app.conf",
        ),
        (
            "a here-doc password starting with 1#",
            "cat > app.yml <<EOF\ndb:\n  password: 1#kX9vQ2mZ\nEOF",
        ),
        (
            "an ssh password starting with 1)",
            "ssh prod \"DB_PASSWORD=1)Rt7pLq2 ./migrate\"",
        ),
        (
            "an sh -c token starting with 1;",
            "sh -c 'API_TOKEN=1;Zx8vQ2mLp4 ./sync'",
        ),
    ];
    const T1621_FLAGGED_TEXT: &[(&str, &str)] = &[
        ("a Python or TOML $ password", "password = \"$Summer2024\""),
        (
            "a Python call with a $ password",
            "conn = psycopg2.connect(host=\"db\", password=\"$ecretPw\")",
        ),
        (
            "a connection string with a $ password",
            "Server=db;User Id=sa;Password=$ecretPw;",
        ),
        (
            "a JS URL with a $ password",
            "const url = \"postgres://app:$ecretPw@db/app\";",
        ),
        (
            "a properties $ password",
            "spring.datasource.password=$ecretP4ss",
        ),
        (
            "a YAML braced ref, an @ and a literal",
            "password: ${A}@hunter2",
        ),
        (
            "a JSON braced ref, a slash and a literal",
            "\"password\": \"${A}/hunter2\"",
        ),
        (
            "an INI passphrase starting with a switch word",
            "passphrase = no one will guess this",
        ),
        (
            "an INI password starting with a switch word",
            "[client]\npassword=on the road again",
        ),
        (
            "a Python password after a None switch",
            "password = None if DEBUG else \"S3cr3tPw\"",
        ),
        (
            "a JSON token from a template",
            "{\"token\": \"${API_TOKEN}\"}",
        ),
        (
            "a YAML ref, a comma and a literal",
            "password: ${A},hunter2",
        ),
        ("a ref, a brace and a literal", "PASSWORD=${A}}hunter2"),
        (
            "a JSON ref, a bracket and a literal",
            "{\"password\": \"${A}]hunter2\"}",
        ),
        ("a YAML ref, a hash and a literal", "password: ${A}#hunter2"),
        (
            "a YAML ref, a semicolon and a literal",
            "password: ${A};hunter2",
        ),
        (
            "a YAML ref, a comma, a space and a literal",
            "password: ${A}, hunter2",
        ),
        (
            "a ref, a parenthesis and a literal",
            "DB_PASSWORD=${PREFIX})hunter2",
        ),
        (
            "a URL ref and a literal before two @s",
            "url = \"postgres://app:${A}@hunter2@db/app\"",
        ),
        (
            "a properties password starting with 1#",
            "spring.datasource.password=1#kX9vQ2mZ",
        ),
        (
            "a YAML password starting with 0)",
            "production:\n  password: 0)Rt7!pLq2",
        ),
        (
            "an INI password starting with 1;",
            "[client]\npassword=1;Hx72kq!",
        ),
        (
            "a YAML password starting with 1]",
            "db:\n  password: 1]vN4@xQ8",
        ),
        (
            "an INI password starting with 1,",
            "[db]\npassword = 1,Tz9#mQw2",
        ),
        (
            "a compose password starting with 1}",
            "      MYSQL_ROOT_PASSWORD: 1}aP3!zR8",
        ),
        ("a conf key starting with 0;", "api_key=0;f9Kq2Lm7Xa"),
        ("a YAML token starting with 1#", "token: 1#Zx8vQ2mLp4"),
        ("a YAML password starting with no#", "password: no#kX9vQ2"),
    ];
    const T1621_CLEAN: &[(&str, &str)] = &[
        ("a sort key", "SORT_KEY=name bun run export"),
        ("a primary key", "PRIMARY_KEY=id bun run migrate"),
        ("a partition key", "PARTITION_KEY=pk aws dynamodb scan"),
        ("a cache key", "CACHE_KEY=v2 bun run build"),
        ("a lowercase sort_key", "sort_key=name ./export.sh"),
        (
            "a status code in a query",
            "curl 'https://example.com/errors?code=E_BAD'",
        ),
        ("sudo -S with ls -S later", "sudo -u root ls -S /opt"),
        (
            "a dynamo sort key",
            "DYNAMO_SORT_KEY=createdAt bun run export",
        ),
        (
            "a public key",
            "STRIPE_PUBLIC_KEY=pk_test_abc123 bun run dev",
        ),
        ("a routing key", "ROUTING_KEY=logs.info ./consume.sh"),
        (
            "a lowercase idempotency key",
            "idempotency_key=order-42 ./retry.sh",
        ),
        ("an auth switch", "DISABLE_AUTH=true bun run dev"),
        ("a lowercase auth switch", "require_auth=false ./serve.sh"),
        ("a token switch", "SKIP_TOKEN_CHECK=1 bun test"),
        (
            "a long partition key name",
            "PARTITION_KEY=tenant_id_and_created_at bun run migrate",
        ),
        ("a quoted switch", "DISABLE_AUTH=\"true\" bun run dev"),
    ];
    const T1621_CLEAN_TEXT: &[(&str, &str)] = &[
        ("a Python auth switch", "requires_auth = True"),
        (
            "a Python default of None",
            "def lookup(items, group_key=None):",
        ),
        (
            "a keyword switch",
            "client = Client(use_auth=False, retries=3)",
        ),
        ("a YAML switch with a comment", "password: No  # disabled"),
        ("a JSON null", "{\"password\": null, \"user\": \"ana\"}"),
    ];
    const T1923_FLAGGED: &[(&str, &str)] = &[
        ("a YAML list item", "users:\n  - password: hunter2"),
        ("a YAML flow map", "db: {user: ana, password: hunter2}"),
        ("a flow map's first key", "{token: abc123def456}"),
        (
            "a typed field with a default",
            "password: str = \"hunter2\"",
        ),
        ("a short redis key", "REDIS_KEY=hunter2 ./cache.sh"),
        ("a short hash key", "HASH_KEY=mysecret ./sign.sh"),
        (
            "a long random S3 key",
            "S3_KEY=Zx8Qm3pLa9VbT2wKcY7nR4sHfJ1uE6dGgXoNiAqM0Pz ./upload.sh",
        ),
    ];
    const T1923_CLEAN: &[(&str, &str)] = &[
        ("an S3 object path", "s3_key = \"uploads/avatar.png\""),
        (
            "an object key from an f-string",
            "object_key = f\"users/{uid}/avatar.png\"",
        ),
        (
            "a TS type",
            "type Login = { user: string; password: string }",
        ),
        ("a TS interface line", "  password: string;"),
        (
            "a Python signature",
            "def login(user: str, password: str) -> bool:",
        ),
        (
            "a TS arrow signature",
            "const login = (user: string, password: string | null) => user",
        ),
    ];

    #[test]
    fn flagged_secrets_stay_in_the_terminal() {
        for (name, said) in SECRET {
            assert!(looks_secret(said, false), "flagged: {name}");
            assert!(
                shown("Bash", json!({"command": said})).is_none(),
                "flagged: {name}"
            );
        }
    }

    #[test]
    fn what_isnt_a_secret_is_shown() {
        for (name, said) in NOT_SECRET {
            assert!(!looks_secret(said, false), "not flagged: {name}");
            assert!(
                shown("Bash", json!({"command": said})).is_some(),
                "not flagged: {name}"
            );
        }
    }

    // "secret filter tuning (T1621)" and "secret filter follow-ups (T1923)"
    #[test]
    fn secret_filter_tuning() {
        for (name, said) in T1621_FLAGGED.iter().chain(T1923_FLAGGED) {
            assert!(
                looks_secret(said, true) && looks_secret(said, false),
                "flagged: {name}"
            );
        }
        for (name, said) in T1621_FLAGGED_COMMANDS {
            assert!(looks_secret(said, true), "flagged as a command: {name}");
        }
        for (name, said) in T1621_FLAGGED_TEXT {
            assert!(looks_secret(said, false), "flagged as content: {name}");
        }
        for (name, said) in T1621_CLEAN {
            assert!(
                !looks_secret(said, true),
                "not flagged as a command: {name}"
            );
        }
        for (name, said) in T1621_CLEAN_TEXT.iter().chain(T1923_CLEAN) {
            assert!(!looks_secret(said, false), "not flagged as content: {name}");
        }
        // "every input from the reviews stays in the terminal, as a Bash command or as a
        // written file"
        for (_, said) in T1621_FLAGGED.iter().chain(T1621_FLAGGED_COMMANDS) {
            assert!(shown("Bash", json!({"command": said})).is_none(), "{said}");
        }
        for (_, said) in T1621_FLAGGED_TEXT {
            assert!(
                shown(
                    "Write",
                    json!({"file_path": "/x/settings.txt", "content": said})
                )
                .is_none(),
                "{said}"
            );
        }
    }
}
