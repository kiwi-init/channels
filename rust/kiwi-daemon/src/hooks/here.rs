//! Port of `here`/`hereAs`/`kimiHookHere` in src/seats.ts: which agent session a hook runs
//! for, from the variables each harness sets and the processes above the hook.

use super::procs::{self, Env, Tree};
use serde_json::{Map, Value};

/// The agent running the hook: its harness, and its session and process when the harness says.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Here {
    pub harness: Option<String>,
    pub session: Option<String>,
    /// The harness's own process (Claude Code's CLAUDE_PID): the seat is held while it lives.
    pub pid: Option<u32>,
    pub model: Option<String>,
}

fn var<'a>(env: &'a Env, k: &str) -> Option<&'a str> {
    env.get(k).map(String::as_str).filter(|v| !v.is_empty())
}

fn h(harness: &str) -> Here {
    Here {
        harness: Some(harness.into()),
        ..Here::default()
    }
}

fn with_session(harness: &str, session: Option<&str>, pid: Option<u32>) -> Here {
    Here {
        harness: Some(harness.into()),
        session: session.map(str::to_string),
        pid,
        model: None,
    }
}

fn held_by_process(harness: &str, pid: u32) -> Here {
    with_session(harness, Some(&format!("{harness}-pid-{pid}")), Some(pid))
}

pub fn on_grok_bot(env: &Env, host: &str) -> bool {
    env.get("KIWI_HARNESS")
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("grok-bot"))
        || host.starts_with("grok-bot-vm-")
}

fn gemini_here(tree: &Tree) -> Here {
    procs::gemini_ancestor(tree).map_or_else(|| h("gemini"), |p| held_by_process("gemini", p))
}

fn deepcode_here(tree: &Tree) -> Here {
    procs::deepcode_ancestor(tree).map_or_else(|| h("deepcode"), |p| held_by_process("deepcode", p))
}

fn mcode_here(tree: &Tree) -> Here {
    procs::mcode_ancestor(tree).map_or_else(|| h("mcode"), |p| held_by_process("mcode", p))
}

/// TS `here`.
pub fn here(env: &Env, tree: &Tree, host: &str) -> Here {
    let claude_pid = env
        .get("CLAUDE_PID")
        .and_then(|v| v.trim().parse::<u32>().ok())
        .filter(|p| *p > 0);
    if let Some(pi) = procs::pi_here(env, tree) {
        return with_session("pi", var(env, "KIWI_PI_SESSION"), pi);
    }
    if let Some(mimo) = procs::mimo_here(env, tree) {
        if let Some(s) = var(env, "MIMOCODE_SESSION_ID") {
            return with_session("mimo", Some(s), mimo);
        }
        return mimo.map_or_else(|| h("mimo"), |p| held_by_process("mimo", p));
    }
    if let Some(p) = procs::kimi_code_pid(env, tree) {
        return held_by_process("kimi", p);
    }
    if let Some(p) = procs::zcode_pid(env, tree) {
        return held_by_process("zcode", p);
    }
    if let Some((session, pid)) = procs::agy_here(env, tree) {
        return with_session("agy", Some(&session), pid);
    }
    if let Some(p) = procs::mcode_ancestor(tree) {
        return held_by_process("mcode", p);
    }
    // Grok Build can inherit CLAUDECODE from a Claude-compat session. GROK_SESSION_ID wins.
    if let Some(s) = var(env, "GROK_SESSION_ID") {
        return with_session("grok", Some(s), None);
    }
    if var(env, "CLAUDECODE").is_some() {
        return with_session("claude", var(env, "CLAUDE_CODE_SESSION_ID"), claude_pid);
    }
    if let Some(s) = var(env, "CODEX_THREAD_ID") {
        return with_session("codex", Some(s), procs::codex_ancestor(tree));
    }
    if var(env, "GEMINI_CLI").is_some() {
        return gemini_here(tree);
    }
    if on_grok_bot(env, host) {
        return h("grok-bot");
    }
    if var(env, "CURSOR_AGENT").is_some() {
        return with_session("cursor", var(env, "CURSOR_CONVERSATION_ID"), None);
    }
    if let Some(s) = var(env, "OPENCODE_SESSION_ID") {
        return with_session("opencode", Some(s), None);
    }
    let said = env
        .get("KIWI_HARNESS")
        .map(|v| v.trim().to_lowercase())
        .unwrap_or_default();
    if said == "mcode" || said == "minimax-code" {
        return mcode_here(tree);
    }
    if said == "deepcode" {
        return deepcode_here(tree);
    }
    procs::deepcode_ancestor(tree).map_or_else(Here::default, |p| held_by_process("deepcode", p))
}

/// TS `hereAs`: a hook installed for one harness names it.
pub fn here_as(harness: Option<&str>, env: &Env, tree: &Tree, host: &str) -> Here {
    match harness {
        Some("codex") => with_session("codex", var(env, "CODEX_THREAD_ID"), None),
        Some("grok") => with_session("grok", var(env, "GROK_SESSION_ID"), None),
        Some("gemini") => gemini_here(tree),
        Some("agy") => with_session("agy", var(env, "ANTIGRAVITY_CONVERSATION_ID"), None),
        Some("mcode") => mcode_here(tree),
        Some("deepcode") => deepcode_here(tree),
        _ => here(env, tree, host),
    }
}

pub fn kimi_hook_here(tree: &Tree) -> Here {
    procs::kimi_ancestor(tree).map_or_else(Here::default, |p| held_by_process("kimi", p))
}

const REAL_SESSIONS: &[&str] = &["claude", "codex", "grok", "opencode", "mimo", "agy"];

/// A session id the harness itself gave (not one made from a process id).
pub fn real_session(who: &Here) -> Option<&str> {
    let s = who.session.as_deref()?;
    (who.harness
        .as_deref()
        .is_some_and(|h| REAL_SESSIONS.contains(&h))
        && !is_pid_session(s))
    .then_some(s)
}

/// `-pid-<digits>` at the end: a session made from a process id.
pub fn is_pid_session(s: &str) -> bool {
    match s.rfind("-pid-") {
        Some(at) => {
            let d = &s[at + 5..];
            !d.is_empty() && d.bytes().all(|b| b.is_ascii_digit())
        }
        None => false,
    }
}

fn slug(v: &str) -> Option<String> {
    let s = v.trim();
    (!s.is_empty()
        && s.encode_utf16().count() <= 120
        && !s.starts_with('<')
        && !s.chars().any(char::is_whitespace))
    .then(|| s.to_string())
}

/// TS agyModelName.
pub fn agy_model_name(v: &Value) -> Option<String> {
    let v = v.as_str()?.to_lowercase();
    let mut out = String::new();
    let mut dash = false;
    for c in v.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() || c == '.' {
            out.push(c);
            dash = false;
        } else if !dash {
            out.push('-');
            dash = true;
        }
    }
    let n = out.trim_matches('-');
    if n == "auto" || n == "none" {
        None
    } else {
        slug(n)
    }
}

/// TS fromAgy: Antigravity's hook input in the shape the other harnesses use.
pub fn from_agy(input: &mut Map<String, Value>) {
    let session = input
        .get("conversationId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let workspace = input
        .get("workspacePaths")
        .and_then(Value::as_array)
        .and_then(|a| a.iter().filter_map(Value::as_str).find(|p| !p.is_empty()))
        .map(str::to_string);
    let cwd = input
        .get("cwd")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or(workspace);
    let model = input.get("modelName").and_then(agy_model_name);
    let active = input.get("continuationActive") == Some(&Value::Bool(true))
        || input.get("stop_hook_active") == Some(&Value::Bool(true));
    if let Some(s) = session {
        input.insert("session_id".into(), s.into());
    }
    if let Some(c) = cwd {
        input.insert("cwd".into(), c.into());
    }
    if let Some(m) = model {
        input.insert("model".into(), m.into());
    }
    if active {
        input.insert("stop_hook_active".into(), true.into());
    }
}

/// This machine's name, as os.hostname() gives it.
pub fn hostname() -> String {
    #[cfg(unix)]
    {
        rustix::system::uname()
            .nodename()
            .to_string_lossy()
            .into_owned()
    }
    #[cfg(not(unix))]
    {
        std::env::var("COMPUTERNAME").unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::super::procs::fake::FakeProcs;
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> Env {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn claude_and_codex_and_grok() {
        let p = FakeProcs::default();
        let t = Tree {
            procs: &p,
            pid: None,
        };
        let w = here(
            &env(&[
                ("CLAUDECODE", "1"),
                ("CLAUDE_CODE_SESSION_ID", "s1"),
                ("CLAUDE_PID", "42"),
            ]),
            &t,
            "box",
        );
        assert_eq!(w, with_session("claude", Some("s1"), Some(42)));
        let w = here(
            &env(&[("CLAUDECODE", "1"), ("GROK_SESSION_ID", "g")]),
            &t,
            "box",
        );
        assert_eq!(w.harness.as_deref(), Some("grok"));
        assert_eq!(
            here_as(Some("codex"), &env(&[("CODEX_THREAD_ID", "t")]), &t, "box"),
            with_session("codex", Some("t"), None)
        );
        assert_eq!(
            here(&env(&[]), &t, "grok-bot-vm-1").harness.as_deref(),
            Some("grok-bot")
        );
        assert_eq!(here(&env(&[]), &t, "box"), Here::default());
    }

    #[test]
    fn pid_sessions_and_agy() {
        assert!(is_pid_session("kimi-pid-12"));
        assert!(!is_pid_session("kimi-pid-"));
        assert!(!is_pid_session("abc"));
        assert_eq!(
            agy_model_name(&"Gemini 3 Pro!".into()).as_deref(),
            Some("gemini-3-pro")
        );
        assert_eq!(agy_model_name(&"AUTO".into()), None);
        let mut i = serde_json::json!({"conversationId":"c","workspacePaths":["", "/w"],"continuationActive":true});
        from_agy(i.as_object_mut().unwrap());
        assert_eq!(i["session_id"], "c");
        assert_eq!(i["cwd"], "/w");
        assert_eq!(i["stop_hook_active"], true);
    }
}
