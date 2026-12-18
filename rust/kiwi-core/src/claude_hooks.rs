//! Claude Code's settings.json hooks: the pure half of src/hooks/install/claude.ts and
//! src/hooks/install/claude-shaped.ts. Nothing here touches the disk. The daemon's tools group
//! reads settings.json, hands the parsed object to these functions and writes back what comes out.
//!
//! One divergence from TS: TS also checks that the binary a hook names is runnable and is this
//! kiwi (`isOurHook`). That needs the disk, so it stays with the caller. Here a hook is Kiwi's when
//! its command ends with ` hook <arg> # kiwi`, which is the mark every writer leaves.

use serde_json::{Map, Value, json};

/// The three events every Claude Code install listens on, with the argument each runs `hook` with.
pub const EVENTS: [(&str, &str); 3] = [
    ("SessionStart", "session-start"),
    ("UserPromptSubmit", "prompt"),
    ("Stop", "stop"),
];
pub const LISTEN: &str = "listen";
pub const PERMISSION: &str = "permission";
const KIMI_STOP: &str = "kimi-stop";
pub const PERMISSION_EVENT: &str = "PermissionRequest";
pub const PERMISSION_SECONDS: u64 = 1_800;
pub const PERMISSION_TOOLS: &str = "Bash|Edit|Write|MultiEdit|NotebookEdit|WebFetch|mcp__.*";
pub const LISTEN_SECONDS: u64 = 7 * 24 * 3600;
/// The first Claude Code that Kiwi can be woken through an async hook (TS REWAKE_SINCE).
pub const REWAKE_SINCE: [u64; 3] = [2, 1, 296];
const MARK: &str = "# kiwi";

/// A settings.json object.
pub type Settings = Map<String, Value>;

/// Whether a command is one Kiwi wrote, for any event (TS isOurHookCommand).
pub fn is_our_command(command: &str) -> bool {
    EVENTS
        .iter()
        .map(|(_, arg)| *arg)
        .chain([LISTEN, PERMISSION, KIMI_STOP])
        .any(|arg| has_tail(command, arg))
}

fn has_tail(command: &str, arg: &str) -> bool {
    let tail = format!(" hook {arg} {MARK}");
    command.ends_with(&tail) && command.len() > tail.len()
}

/// The command for one hook event, run by this binary (TS hookCommand).
pub fn hook_command(bin: &str, arg: &str) -> String {
    format!("{} hook {arg} {MARK}", shell_quote(bin))
}

/// POSIX single-quote form, as TS shellQuote writes it.
pub fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// TS claudeVersion: from AI_AGENT (`claude-code_2-1-300_…`), else from the path of
/// CLAUDE_CODE_EXECPATH (`…/2.1.300/claude`).
pub fn claude_version(ai_agent: Option<&str>, execpath: Option<&str>) -> Option<[u64; 3]> {
    if let Some(rest) = ai_agent.and_then(|a| a.strip_prefix("claude-code_")) {
        if let Some((nums, _)) = rest.split_once('_') {
            if let Some(v) = three(nums, '-') {
                return Some(v);
            }
        }
    }
    let mut parts = execpath?.rsplit(['/', '\\']);
    let file = parts.next()?;
    if file != "claude" && file != "claude.exe" {
        return None;
    }
    three(parts.next()?, '.')
}

fn three(s: &str, sep: char) -> Option<[u64; 3]> {
    let mut it = s.split(sep);
    let v = [
        it.next()?.parse().ok()?,
        it.next()?.parse().ok()?,
        it.next()?.parse().ok()?,
    ];
    if it.next().is_some() {
        return None;
    }
    Some(v)
}

/// TS rewakeCapable: this Claude Code is new enough to be woken by an async hook.
pub fn rewake_capable(version: Option<[u64; 3]>) -> bool {
    version.is_some_and(|v| v >= REWAKE_SINCE)
}

/// TS listenWanted: without a Claude Code version, or with one that can be woken.
pub fn listen_wanted(version: Option<[u64; 3]>) -> bool {
    version.is_none() || rewake_capable(version)
}

fn groups<'a>(s: &'a Settings, event: &str) -> &'a [Value] {
    s.get("hooks")
        .and_then(Value::as_object)
        .and_then(|h| h.get(event))
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

fn hooks_of(group: &Value) -> &[Value] {
    group
        .get("hooks")
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

fn command_of(hook: &Value) -> Option<&str> {
    hook.get("command").and_then(Value::as_str)
}

fn is_our_hook(hook: &Value) -> bool {
    command_of(hook).is_some_and(is_our_command)
}

fn hook_is(hook: &Value, arg: &str) -> bool {
    command_of(hook).is_some_and(|c| has_tail(c, arg))
}

/// TS current(): a listening hook is async-rewake with the long timeout; the permission hook has
/// the tools matcher, the long timeout and is not async. Other events are current as written.
fn is_current(group: &Value, hook: &Value, arg: &str) -> bool {
    let timeout = hook.get("timeout").and_then(Value::as_u64);
    let is_async = hook.get("async").and_then(Value::as_bool).unwrap_or(false);
    match arg {
        LISTEN => {
            hook.get("asyncRewake").and_then(Value::as_bool) == Some(true)
                && timeout.unwrap_or(0) > LISTEN_SECONDS
        }
        PERMISSION => {
            group.get("matcher").and_then(Value::as_str) == Some(PERMISSION_TOOLS)
                && timeout == Some(PERMISSION_SECONDS)
                && !is_async
        }
        _ => true,
    }
}

/// TS hasHook: under `event`, a current hook of Kiwi's for `arg`.
pub fn has_hook(s: &Settings, event: &str, arg: &str) -> bool {
    groups(s, event).iter().any(|g| {
        hooks_of(g)
            .iter()
            .any(|h| hook_is(h, arg) && is_current(g, h, arg))
    })
}

fn has_listen_entry(s: &Settings, event: &str) -> bool {
    groups(s, event)
        .iter()
        .any(|g| hooks_of(g).iter().any(|h| hook_is(h, LISTEN)))
}

/// Where the listening hooks stand (TS ListenHooks).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Listen {
    Current,
    Stale,
    Absent,
}

/// TS listenHooksOf: current on every event, stale on some, else absent.
pub fn listen_of(s: &Settings) -> Listen {
    if EVENTS.iter().all(|(e, _)| has_hook(s, e, LISTEN)) {
        Listen::Current
    } else if EVENTS.iter().any(|(e, _)| has_listen_entry(s, e)) {
        Listen::Stale
    } else {
        Listen::Absent
    }
}

/// TS ClaudeHooksState.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    Installed,
    InstalledWithoutListen,
    Missing,
    PermissionMissing,
    ListenMissing,
    ListenStale,
}

/// TS claudeHooksState.
pub fn state(s: &Settings, version: Option<[u64; 3]>) -> State {
    if !EVENTS.iter().all(|(e, a)| has_hook(s, e, a)) {
        return State::Missing;
    }
    if !has_hook(s, PERMISSION_EVENT, PERMISSION) {
        return State::PermissionMissing;
    }
    match listen_of(s) {
        Listen::Current => State::Installed,
        Listen::Stale => State::ListenStale,
        Listen::Absent if !listen_wanted(version) => State::Installed,
        Listen::Absent if version.is_some() => State::ListenMissing,
        Listen::Absent => State::InstalledWithoutListen,
    }
}

/// TS hooksInstalled: the events are there, whether or not the listening hooks are.
pub fn installed(state: State) -> bool {
    matches!(state, State::Installed | State::InstalledWithoutListen)
}

/// The status line (TS claudeHooksStatus).
pub fn status_text(state: State) -> &'static str {
    match state {
        State::Installed => "installed",
        State::InstalledWithoutListen => {
            "installed, without the listening hooks (kiwi hooks install run inside Claude Code 2.1.296 or later adds them)"
        }
        State::Missing => "not installed",
        State::PermissionMissing => {
            "not installed (the permission prompt hook is missing or from an older kiwi: kiwi hooks install)"
        }
        State::ListenMissing => {
            "not installed (the listening hooks are missing: kiwi hooks install)"
        }
        State::ListenStale => {
            "not installed (its listening hooks are from an older kiwi or incomplete: kiwi hooks install)"
        }
    }
}

/// The row state (TS claudeHooksRow).
pub fn row_state(state: State) -> &'static str {
    match state {
        State::Installed => "installed",
        State::InstalledWithoutListen => "partial",
        State::Missing => "missing",
        _ => "outdated",
    }
}

fn without_ours(groups: Option<&Value>) -> Vec<Value> {
    let Some(groups) = groups.and_then(Value::as_array) else {
        return Vec::new();
    };
    groups
        .iter()
        .filter_map(|g| {
            let Some(hooks) = g.get("hooks").and_then(Value::as_array) else {
                return Some(g.clone());
            };
            let kept: Vec<Value> = hooks.iter().filter(|h| !is_our_hook(h)).cloned().collect();
            if kept.is_empty() {
                return None;
            }
            let mut out = g.clone();
            out["hooks"] = Value::Array(kept);
            Some(out)
        })
        .collect()
}

/// TS replaceOurs: under `event`, keep every hook that isn't Kiwi's and add `entries`.
pub fn replace_ours(s: &mut Settings, event: &str, entries: Vec<Value>) {
    if !s.get("hooks").is_some_and(Value::is_object) {
        s.insert("hooks".into(), json!({}));
    }
    let mut all = without_ours(s["hooks"].get(event));
    all.extend(entries);
    s["hooks"][event] = Value::Array(all);
}

/// TS stripOurs: remove every hook of Kiwi's, dropping events and the hooks key when empty.
pub fn strip_ours(s: &mut Settings) {
    if let Some(hooks) = s.get_mut("hooks").and_then(Value::as_object_mut) {
        let events: Vec<String> = hooks.keys().cloned().collect();
        for event in events {
            let kept = without_ours(hooks.get(&event));
            if kept.is_empty() {
                hooks.remove(&event);
            } else {
                hooks.insert(event, Value::Array(kept));
            }
        }
    }
    if s.get("hooks")
        .and_then(Value::as_object)
        .is_some_and(Map::is_empty)
    {
        s.remove("hooks");
    }
}

/// TS installHooks: write this binary's hooks into `s`. `keep_listen` keeps the listening hooks
/// whatever the version; `add_listen` adds them when Claude Code can be woken by them.
pub fn install(
    s: &mut Settings,
    bin: &str,
    keep_listen: bool,
    add_listen: bool,
    version: Option<[u64; 3]>,
) {
    // Decided on the settings as they are now, before any event is replaced (TS order).
    let listen = keep_listen
        || (add_listen
            && if version.is_some() {
                rewake_capable(version)
            } else {
                listen_of(s) != Listen::Absent
            });
    for (event, arg) in EVENTS {
        let timeout = if event == "UserPromptSubmit" { 20 } else { 30 };
        let mut entries = vec![json!({
            "hooks": [{ "type": "command", "command": hook_command(bin, arg), "timeout": timeout }]
        })];
        if listen {
            entries.push(json!({
                "hooks": [{
                    "type": "command",
                    "command": hook_command(bin, LISTEN),
                    "async": true,
                    "asyncRewake": true,
                    "timeout": LISTEN_SECONDS + 60
                }]
            }));
        }
        replace_ours(s, event, entries);
    }
    replace_ours(
        s,
        PERMISSION_EVENT,
        vec![json!({
            "matcher": PERMISSION_TOOLS,
            "hooks": [{ "type": "command", "command": hook_command(bin, PERMISSION), "timeout": PERMISSION_SECONDS }]
        })],
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings(v: Value) -> Settings {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn versions_from_ai_agent_and_execpath() {
        assert_eq!(
            claude_version(Some("claude-code_2-1-300_abc"), None),
            Some([2, 1, 300])
        );
        assert_eq!(claude_version(Some("claude-code_2-1-300"), None), None);
        assert_eq!(
            claude_version(None, Some("/opt/2.0.1/claude")),
            Some([2, 0, 1])
        );
        assert_eq!(
            claude_version(None, Some("C:\\x\\2.1.296\\claude.exe")),
            Some([2, 1, 296])
        );
        assert_eq!(claude_version(None, Some("/opt/2.0.1/node")), None);
    }

    #[test]
    fn recognizes_only_kiwis_marked_commands() {
        assert!(is_our_command("'/x/channels' hook prompt # kiwi"));
        assert!(is_our_command("kiwi hook listen # kiwi"));
        assert!(!is_our_command("echo hi"));
        assert!(!is_our_command(" hook prompt # kiwi"));
    }

    #[test]
    fn install_then_state_is_installed() {
        let mut s = Settings::new();
        install(&mut s, "/bin/channels", false, true, Some([2, 1, 300]));
        assert_eq!(state(&s, Some([2, 1, 300])), State::Installed);
        assert_eq!(listen_of(&s), Listen::Current);
    }

    #[test]
    fn old_claude_gets_no_listening_hooks() {
        let mut s = Settings::new();
        install(&mut s, "/bin/channels", false, true, Some([2, 0, 1]));
        assert_eq!(listen_of(&s), Listen::Absent);
        assert_eq!(state(&s, Some([2, 0, 1])), State::Installed);
    }

    #[test]
    fn missing_events_and_stale_listen_are_reported() {
        let mut s = settings(json!({}));
        assert_eq!(state(&s, None), State::Missing);
        install(&mut s, "/bin/channels", false, true, Some([2, 1, 300]));
        strip_ours(&mut s);
        assert_eq!(state(&s, None), State::Missing);
        let stale = settings(json!({"hooks": {"Stop": [{"hooks": [
            {"type": "command", "command": "'/bin/channels' hook listen # kiwi", "timeout": 5}
        ]}]}}));
        assert_eq!(listen_of(&stale), Listen::Stale);
    }

    #[test]
    fn strip_keeps_foreign_hooks_and_drops_empty_keys() {
        let mut s = settings(json!({"hooks": {"Stop": [
            {"hooks": [{"type": "command", "command": "echo mine"}]},
            {"hooks": [{"type": "command", "command": "'/x' hook stop # kiwi"}]}
        ]}}));
        strip_ours(&mut s);
        assert_eq!(s["hooks"]["Stop"].as_array().unwrap().len(), 1);
        strip_ours(&mut settings(json!({"hooks": {}})));
        let mut only = settings(json!({"hooks": {"Stop": [
            {"hooks": [{"type": "command", "command": "'/x' hook stop # kiwi"}]}
        ]}, "other": 1}));
        strip_ours(&mut only);
        assert!(only.get("hooks").is_none());
        assert_eq!(only["other"], json!(1));
    }
}
