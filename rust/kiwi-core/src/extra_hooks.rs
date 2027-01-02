//! The other harnesses' hook files: the pure half of src/hooks/install/{agy,zcode,kimi-toml,mimo}.ts,
//! claude-shaped.ts (for grok) and the cursor file of extra.ts. Nothing here touches the disk. The
//! daemon's tools group reads each file, hands the parsed object or text to these functions and
//! writes back what comes out.
//!
//! Divergences from TS, all on the disk side or in parsing:
//! - Kimi's config.toml is edited as text. TS also parses the result to prove the edit changed
//!   only Kiwi's `[[hooks]]` entry; there is no TOML parser in the workspace, so that check is
//!   not made here.
//! - Kiwi's own hooks are recognised by their command's tail (`… hook <arg> # kiwi`), as in
//!   `claude_hooks`. TS also checks that the named binary runs and is this kiwi.

use crate::claude_hooks as ch;
use serde_json::{Map, Value, json};

/// A settings-shaped JSON object.
pub type Settings = Map<String, Value>;

const MARK: &str = "# kiwi";
/// The MiMoCode plugin, with `__LISTEN_JSON__` standing for the JSON string of its listen command.
/// Generated from `mimoPluginSource` in src/hooks/install/mimo.ts, so the bytes match TS.
const MIMO_TEMPLATE: &str = include_str!("templates/mimo-plugin.ts.in");
/// What released kiwis before this template wrote as the MiMoCode plugin (v0.20.3 and v0.20.5), as
/// `PI_EARLIER` is for Pi.
const MIMO_EARLIER: [&str; 2] = [
    include_str!("templates/mimo-plugin-1.ts.in"),
    include_str!("templates/mimo-plugin-2.ts.in"),
];
/// The Pi extension, with `__HOOKS_JSON__` standing for its hook commands object. Generated from
/// `piExtensionSource` in src/hooks/install/pi.ts.
const PI_TEMPLATE: &str = include_str!("templates/pi-extension.ts.in");
/// What earlier kiwis wrote as the Pi extension. Changing the template adds the one before here,
/// so an installed one is brought up to date; a file that matches none of them is a person's.
const PI_EARLIER: [&str; 1] = [include_str!("templates/pi-extension-1.ts.in")];
/// The marker a MiMoCode plugin file carries when Kiwi wrote it.
pub const MIMO_MARK_LINE: &str = "const MARK = \"kiwi-mimo-plugin\";";
const KIMI_TIMEOUT: u64 = 30;
const ZCODE_STOP_MS: u64 = 30_000;
/// The Antigravity hook entry's name in hooks.json, and its three events: (event, arg, timeout).
pub const AGY_NAME: &str = "kiwi";
pub const AGY_HOOKS: [(&str, &str, u64); 3] = [
    ("SessionStart", "session-start", 20),
    ("PreInvocation", "prompt", 20),
    ("Stop", "stop", 30),
];
/// Grok's one event, in its hooks/kiwi.json (claude-shaped, with the `grok` harness flag).
pub const GROK_EVENTS: [(&str, &str, u64); 1] = [("Stop", "stop", 30)];
/// Cursor's events in hooks.json, with their timeouts (seconds) and the stop loop limit.
pub const CURSOR_SESSION_TIMEOUT: u64 = 20;
pub const CURSOR_STOP_TIMEOUT: u64 = 30;
pub const CURSOR_STOP_LOOP_LIMIT: u64 = 5;

/// The command a harness's hook runs: `<bin> [--harness <h>] hook <arg> # kiwi` (TS hookCommand).
pub fn hook_command(bin: &str, harness: Option<&str>, arg: &str) -> String {
    let flag = harness
        .map(|h| format!(" --harness {h}"))
        .unwrap_or_default();
    format!("{}{flag} hook {arg} {MARK}", ch::shell_quote(bin))
}

/// Whether `command` is this kiwi's hook for `arg` under `harness` (TS isOurHook, without the disk).
pub fn is_ours(command: &str, arg: &str, harness: Option<&str>) -> bool {
    let tail = format!(" hook {arg} {MARK}");
    let Some(head) = command.strip_suffix(&tail) else {
        return false;
    };
    let head = match harness {
        Some(h) => head.strip_suffix(&format!(" --harness {h}")),
        None if head.contains(" --harness ") => None,
        None => Some(head),
    };
    head.is_some_and(|h| !h.is_empty())
}

fn list(v: Option<&Value>) -> Vec<Value> {
    v.and_then(Value::as_array).cloned().unwrap_or_default()
}

fn command_of(v: &Value) -> Option<&str> {
    v.get("command").and_then(Value::as_str)
}

/// A hook object whose command Kiwi wrote, for any event (TS ourHook / isOurHookCommand).
fn ours_hook(v: &Value) -> bool {
    v.is_object() && command_of(v).is_some_and(ch::is_our_command)
}

/// The `hooks` object of a settings object, made when missing (TS `s.hooks ??= {}`).
fn hooks_object(s: &mut Settings) -> &mut Settings {
    if !s.get("hooks").is_some_and(Value::is_object) {
        s.insert("hooks".into(), json!({}));
    }
    s.get_mut("hooks")
        .and_then(Value::as_object_mut)
        .expect("hooks was just made an object")
}

/// Groups with Kiwi's hooks taken out; a group left with no hooks goes (TS withoutOurs).
fn without_ours_groups(groups: Option<&Value>) -> Vec<Value> {
    list(groups)
        .into_iter()
        .filter_map(|mut group| {
            if let Some(items) = group.get_mut("hooks").and_then(Value::as_array_mut) {
                items.retain(|h| !ours_hook(h));
                if items.is_empty() {
                    return None;
                }
            }
            Some(group)
        })
        .collect()
}

/// Groups with Kiwi's hooks taken out, keeping every other hook in them (TS withoutOursKeepingForeign).
fn without_ours_keeping_foreign(groups: Option<&Value>) -> Vec<Value> {
    list(groups)
        .into_iter()
        .flat_map(|group| match group {
            Value::Object(mut obj) => {
                let hooks = list(obj.get("hooks"));
                let kept: Vec<Value> = hooks.iter().filter(|h| !ours_hook(h)).cloned().collect();
                if kept.len() == hooks.len() {
                    vec![Value::Object(obj)]
                } else if kept.is_empty() {
                    vec![]
                } else {
                    obj.insert("hooks".into(), Value::Array(kept));
                    vec![Value::Object(obj)]
                }
            }
            other => vec![other],
        })
        .collect()
}

/// Claude-shaped install: each event's Kiwi groups are replaced by one group that runs `hook <arg>`
/// under `harness` (TS installClaudeShaped without the matcher, which grok does not use).
pub fn install_claude_shaped(
    s: &mut Settings,
    bin: &str,
    harness: &str,
    events: &[(&str, &str, u64)],
) {
    install_claude_shaped_matched(s, bin, harness, events, None);
}

/// As `install_claude_shaped`, with the group's `matcher` when given (TS installClaudeShaped's
/// matcher argument, which gemini sets to "*").
pub fn install_claude_shaped_matched(
    s: &mut Settings,
    bin: &str,
    harness: &str,
    events: &[(&str, &str, u64)],
    matcher: Option<&str>,
) {
    let hooks = hooks_object(s);
    for (event, arg, timeout) in events {
        let mut groups = without_ours_groups(hooks.get(*event));
        let entry = json!({ "hooks": [{
            "type": "command",
            "command": hook_command(bin, Some(harness), arg),
            "timeout": timeout,
        }] });
        groups.push(match matcher {
            Some(m) => {
                let mut g = json!({ "matcher": m });
                g.as_object_mut()
                    .expect("object")
                    .extend(entry.as_object().expect("object").clone());
                g
            }
            None => entry,
        });
        hooks.insert((*event).to_string(), Value::Array(groups));
    }
}

/// Remove every Kiwi hook from a settings object's `hooks` (TS stripOurs / stripClaudeShaped). An
/// emptied `hooks` object goes too.
pub fn strip_claude_shaped(s: &mut Settings) {
    strip_with(s, without_ours_groups);
}

fn strip_with(s: &mut Settings, keep: fn(Option<&Value>) -> Vec<Value>) {
    let Some(hooks) = s.get_mut("hooks").and_then(Value::as_object_mut) else {
        return;
    };
    let events: Vec<String> = hooks.keys().cloned().collect();
    for event in events {
        let kept = keep(hooks.get(&event));
        if kept.is_empty() {
            hooks.remove(&event);
        } else {
            hooks.insert(event, Value::Array(kept));
        }
    }
    if hooks.is_empty() {
        s.remove("hooks");
    }
}

/// Cursor's hooks.json: version 1, and one entry in `sessionStart` and one in `stop` (TS installCursorFile).
pub fn install_cursor(s: &mut Settings, bin: &str) {
    if s.get("version").is_none_or(Value::is_null) {
        s.insert("version".into(), json!(1));
    }
    let hooks = hooks_object(s);
    let mut session = cursor_kept(hooks.get("sessionStart"));
    session.push(json!({ "command": hook_command(bin, None, "session-start"), "timeout": CURSOR_SESSION_TIMEOUT }));
    let mut stop = cursor_kept(hooks.get("stop"));
    stop.push(json!({
        "command": hook_command(bin, None, "stop"),
        "timeout": CURSOR_STOP_TIMEOUT,
        "loop_limit": CURSOR_STOP_LOOP_LIMIT,
    }));
    hooks.insert("sessionStart".into(), Value::Array(session));
    hooks.insert("stop".into(), Value::Array(stop));
}

/// Cursor entries that are not Kiwi's (a non-object entry is kept; TS cursorHooks).
fn cursor_kept(list_value: Option<&Value>) -> Vec<Value> {
    list(list_value)
        .into_iter()
        .filter(|h| !ours_hook(h))
        .collect()
}

/// Remove Kiwi's cursor entries; the file is written even when nothing is left (TS stripCursorFile).
pub fn strip_cursor(s: &mut Settings) {
    strip_with(s, cursor_kept);
}

/// Whether a cursor hooks.json has Kiwi's sessionStart and stop entries (TS cursorFileInstalled).
pub fn cursor_installed(s: &Settings) -> bool {
    let has = |event: &str, arg: &str| {
        list(s.get("hooks").and_then(|h| h.get(event)))
            .iter()
            .any(|h| command_of(h).is_some_and(|c| is_ours(c, arg, None)))
    };
    has("sessionStart", "session-start") && has("stop", "stop")
}

/// A TOML table header on this line: (is an array-of-tables header, its name).
fn toml_header(line: &str) -> Option<(bool, &str)> {
    let t = line.trim_start();
    if !t.starts_with('[') {
        return None;
    }
    let array = t.starts_with("[[");
    let rest = &t[if array { 2 } else { 1 }..];
    let close = rest.find(']')?;
    let name = rest[..close].trim();
    if name.is_empty() || name.contains('[') {
        return None;
    }
    let after = &rest[close + 1..];
    let after = if array {
        after.strip_prefix(']')?
    } else {
        after
    };
    let after = after.trim();
    (after.is_empty() || after.starts_with('#')).then_some((array, name))
}

fn blank_or_comment(line: &str) -> bool {
    let t = line.trim();
    t.is_empty() || t.starts_with('#')
}

/// The value of a `command = "…"` line in a TOML block, when it is a basic string.
fn toml_command(block: &[&str]) -> Option<String> {
    block.iter().find_map(|line| {
        let rest = line.trim_start().strip_prefix("command")?.trim_start();
        let value = rest.strip_prefix('=')?.trim_start();
        let body = value.strip_prefix('"')?;
        let mut escaped = false;
        let end = body.char_indices().find_map(|(i, c)| {
            if escaped {
                escaped = false;
                None
            } else if c == '\\' {
                escaped = true;
                None
            } else {
                (c == '"').then_some(i)
            }
        })?;
        serde_json::from_str::<String>(&format!("\"{}\"", &body[..end])).ok()
    })
}

/// The config.toml text with Kiwi's `[[hooks]]` tables taken out (TS withoutKimiHooks).
pub fn without_kimi_hooks(text: &str) -> String {
    let lines: Vec<&str> = text.split('\n').collect();
    let starts: Vec<usize> = (0..lines.len())
        .filter(|&i| toml_header(lines[i]).is_some())
        .collect();
    let mut drop = vec![false; lines.len()];
    for (k, &start) in starts.iter().enumerate() {
        let Some((true, "hooks")) = toml_header(lines[start]) else {
            continue;
        };
        let mut end = starts.get(k + 1).copied().unwrap_or(lines.len());
        while end > start + 1 && blank_or_comment(lines[end - 1]) {
            end -= 1;
        }
        if toml_command(&lines[start..end]).is_some_and(|c| is_ours(&c, "kimi-stop", None)) {
            drop[start..end].iter_mut().for_each(|d| *d = true);
        }
    }
    lines
        .iter()
        .enumerate()
        .filter(|(i, _)| !drop[*i])
        .map(|(_, l)| *l)
        .collect::<Vec<_>>()
        .join("\n")
}

/// The `[[hooks]]` table for Kiwi's Kimi Stop hook, running `command`.
fn kimi_block(command: &str) -> String {
    let command = serde_json::to_string(command).expect("a string serialises");
    format!("[[hooks]]\nevent = \"Stop\"\ncommand = {command}\ntimeout = {KIMI_TIMEOUT}")
}

/// The config.toml text after Kiwi's Kimi hook is added (`add`) or removed (TS editKimiConfig's `after`).
pub fn kimi_after(before: &str, bin: &str, add: bool) -> String {
    if add {
        let kept = without_kimi_hooks(before);
        let kept = kept.trim_end();
        let block = kimi_block(&hook_command(bin, None, "kimi-stop"));
        return if kept.is_empty() {
            format!("{block}\n")
        } else {
            format!("{kept}\n\n{block}\n")
        };
    }
    let stripped = without_kimi_hooks(before);
    if stripped == before {
        before.to_string()
    } else if stripped.trim().is_empty() {
        String::new()
    } else {
        format!("{}\n", stripped.trim_end())
    }
}

/// Antigravity: whether the `kiwi` entry in hooks.json belongs to someone else (TS someoneElses).
pub fn agy_taken(s: &Settings) -> bool {
    someone_else(s.get(AGY_NAME))
}

fn someone_else(entry: Option<&Value>) -> bool {
    let Some(entry) = entry else {
        return false;
    };
    let Some(obj) = entry.as_object() else {
        return true;
    };
    obj.values()
        .flat_map(|v| agy_handlers(Some(v)))
        .filter_map(|h| command_of(&h).map(str::to_string))
        .any(|c| !ch::is_our_command(&c))
}

/// Handler objects, with nested `hooks` lists flattened (TS handlers).
fn agy_handlers(list_value: Option<&Value>) -> Vec<Value> {
    list(list_value)
        .into_iter()
        .flat_map(|x| {
            if !x.is_object() {
                vec![]
            } else if let Some(nested) = x.get("hooks").filter(|n| n.is_array()) {
                agy_handlers(Some(nested))
            } else {
                vec![x]
            }
        })
        .collect()
}

/// Write Kiwi's `kiwi` entry into hooks.json (TS installAgy; check `agy_taken` first).
pub fn agy_install(s: &mut Settings, bin: &str) {
    let mut entry = Map::new();
    for (event, arg, timeout) in AGY_HOOKS {
        entry.insert(
            event.to_string(),
            json!([{ "type": "command", "command": hook_command(bin, Some("agy"), arg), "timeout": timeout }]),
        );
    }
    s.insert(AGY_NAME.into(), Value::Object(entry));
}

/// Remove Kiwi's `kiwi` entry; false when there was none of Kiwi's to remove (TS uninstallAgy).
pub fn agy_strip(s: &mut Settings) -> bool {
    if s.get(AGY_NAME).is_none() || someone_else(s.get(AGY_NAME)) {
        return false;
    }
    s.remove(AGY_NAME);
    true
}

/// Whether a ZCode config.json has one of Kiwi's Stop hooks in it (TS hasOurs).
pub fn zcode_has_ours(config: &Settings) -> bool {
    let Some(hooks) = config.get("hooks").and_then(Value::as_object) else {
        return false;
    };
    let Some(events) = hooks.get("events").and_then(Value::as_object) else {
        return false;
    };
    list(events.get("Stop"))
        .iter()
        .any(|group| group.is_object() && list(group.get("hooks")).iter().any(ours_hook))
}

/// The ZCode config with Kiwi's Stop hook in it, hooks switched on (TS installZcode). The caller
/// has already refused a config whose `hooks.enabled` is false.
pub fn zcode_install(config: &Settings, bin: &str) -> Settings {
    let mut hooks = config
        .get("hooks")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut events = hooks
        .get("events")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut stop = without_ours_keeping_foreign(events.get("Stop"));
    stop.push(json!({ "hooks": [{
        "type": "command",
        "command": hook_command(bin, None, "stop"),
        "timeoutMs": ZCODE_STOP_MS,
    }] }));
    events.insert("Stop".into(), Value::Array(stop));
    hooks.insert("enabled".into(), json!(true));
    hooks.insert("events".into(), Value::Object(events));
    let mut out = config.clone();
    out.insert("hooks".into(), Value::Object(hooks));
    out
}

/// The ZCode config without Kiwi's Stop hook (TS uninstallZcode). `was_turned_on` is whether Kiwi
/// switched `hooks.enabled` on, which then goes too. An empty result means the file goes.
pub fn zcode_strip(config: &Settings, was_turned_on: bool) -> Settings {
    let hooks = config
        .get("hooks")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let events = hooks
        .get("events")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let stop = without_ours_keeping_foreign(events.get("Stop"));
    let mut events = events;
    if stop.is_empty() {
        events.remove("Stop");
    } else {
        events.insert("Stop".into(), Value::Array(stop));
    }
    let mut hooks = hooks;
    if events.is_empty() {
        hooks.remove("events");
    } else {
        hooks.insert("events".into(), Value::Object(events));
    }
    if was_turned_on {
        hooks.remove("enabled");
    }
    let mut rest = config.clone();
    if hooks.is_empty() {
        rest.remove("hooks");
    } else {
        rest.insert("hooks".into(), Value::Object(hooks));
    }
    rest
}

/// Codex's events, in TS EVENTS order, with their timeouts in seconds (installClaudeShaped).
pub const CODEX_EVENTS: [(&str, &str, u64); 3] = [
    ("SessionStart", "session-start", 30),
    ("UserPromptSubmit", "prompt", 20),
    ("Stop", "stop", 30),
];
/// Gemini's events with their timeouts in milliseconds, and the matcher "*" (TS GEMINI_EVENTS).
pub const GEMINI_EVENTS: [(&str, &str, u64); 3] = [
    ("SessionStart", "session-start", 30_000),
    ("BeforeAgent", "prompt", 20_000),
    ("AfterAgent", "stop", 30_000),
];
pub const GEMINI_MATCHER: &str = "*";

/// The Pi extension's source, with the four hook commands in TS order (session-start, prompt, stop,
/// listen) as JSON.stringify(commands, null, 2) writes them (TS piExtensionSource).
pub fn pi_source(commands: [&str; 4]) -> String {
    pi_filled(PI_TEMPLATE, commands)
}

fn pi_filled(template: &str, commands: [&str; 4]) -> String {
    let [start, prompt, stop, listen] =
        commands.map(|c| serde_json::to_string(c).expect("a string serialises"));
    let block = format!(
        "{{\n  \"session-start\": {start},\n  \"prompt\": {prompt},\n  \"stop\": {stop},\n  \"listen\": {listen}\n}}"
    );
    // A Windows checkout can give the template CRLF line ends; the file Kiwi writes has LF.
    template
        .replace("\r\n", "\n")
        .replace("__HOOKS_JSON__", &block)
}

/// The program in a listen command that is, to the letter, one Kiwi writes.
fn listening_program(command: &str) -> Option<String> {
    let program = command.strip_suffix(&format!(" hook listen {MARK}"))?;
    let bare = program.strip_prefix('\'')?.strip_suffix('\'')?;
    let bin = bare.replace("'\\''", "'");
    (hook_command(&bin, None, "listen") == command).then_some(bin)
}

fn pi_written_from(text: &str, templates: &[&str]) -> bool {
    let commands = || {
        let (_, rest) = text.split_once("const HOOKS: Record<Hook, string> = ")?;
        let (block, _) = rest.split_once(";\n")?;
        let all: Map<String, Value> = serde_json::from_str(block).ok()?;
        let bin = listening_program(all.get("listen")?.as_str()?)?;
        Some(
            ["session-start", "prompt", "stop", "listen"]
                .map(|hook| hook_command(&bin, None, hook)),
        )
    };
    commands().is_some_and(|c| {
        let c = c.each_ref().map(String::as_str);
        templates.iter().any(|t| pi_filled(t, c) == text)
    })
}

/// Whether a Pi extension file is, to the letter, what an earlier kiwi wrote.
pub fn pi_outdated(text: &str) -> bool {
    pi_written_from(text, &PI_EARLIER)
}

/// Whether a Pi extension file is, to the letter, what this kiwi or an earlier one wrote.
pub fn pi_unchanged(text: &str) -> bool {
    pi_written_from(text, &[PI_TEMPLATE]) || pi_outdated(text)
}

fn mimo_written_from(text: &str, templates: &[&str]) -> bool {
    let listen = text
        .lines()
        .find_map(|l| l.strip_prefix("const LISTEN = ")?.strip_suffix(';'))
        .and_then(|j| serde_json::from_str::<String>(j).ok());
    listen.is_some_and(|listen| {
        listening_program(&listen).is_some()
            && templates.iter().any(|t| mimo_filled(t, &listen) == text)
    })
}

/// Whether a MiMoCode plugin file is, to the letter, what an earlier kiwi wrote.
pub fn mimo_outdated(text: &str) -> bool {
    mimo_written_from(text, &MIMO_EARLIER)
}

/// Whether a MiMoCode plugin file is, to the letter, what this kiwi or an earlier one wrote.
pub fn mimo_unchanged(text: &str) -> bool {
    mimo_written_from(text, &[MIMO_TEMPLATE]) || mimo_outdated(text)
}

/// Whether a Pi extension file is one Kiwi wrote (TS piExtensionOurs).
pub fn pi_ours(text: &str) -> bool {
    text.contains("customType: \"kiwi\"")
}

/// The MiMoCode plugin source that runs `listen_command` (TS mimoPluginSource).
pub fn mimo_source(listen_command: &str) -> String {
    mimo_filled(MIMO_TEMPLATE, listen_command)
}

fn mimo_filled(template: &str, listen_command: &str) -> String {
    let listen = serde_json::to_string(listen_command).expect("a string serialises");
    template
        .replace("\r\n", "\n")
        .replace("__LISTEN_JSON__", &listen)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn obj(v: Value) -> Settings {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn hook_command_has_harness_flag_only_when_given() {
        assert_eq!(
            hook_command("/x/kiwi", None, "stop"),
            "'/x/kiwi' hook stop # kiwi"
        );
        assert_eq!(
            hook_command("/x/kiwi", Some("grok"), "stop"),
            "'/x/kiwi' --harness grok hook stop # kiwi"
        );
    }

    #[test]
    fn is_ours_matches_the_harness_flag() {
        let grok = hook_command("/x/kiwi", Some("grok"), "stop");
        assert!(is_ours(&grok, "stop", Some("grok")));
        assert!(!is_ours(&grok, "stop", None));
        assert!(!is_ours(&grok, "stop", Some("cursor")));
        assert!(is_ours("'/x/kiwi' hook stop # kiwi", "stop", None));
        assert!(!is_ours("# kiwi", "stop", None));
    }

    #[test]
    fn grok_install_replaces_only_kiwis_groups() {
        let mut s = obj(json!({"hooks": {"Stop": [
            {"hooks": [{"type": "command", "command": "echo mine"}]},
            {"hooks": [{"type": "command", "command": "'/old' hook stop # kiwi"}]},
        ]}}));
        install_claude_shaped(&mut s, "/new", "grok", &GROK_EVENTS);
        let stop = s["hooks"]["Stop"].as_array().unwrap();
        assert_eq!(stop.len(), 2);
        assert_eq!(stop[0]["hooks"][0]["command"], "echo mine");
        assert_eq!(
            stop[1]["hooks"][0]["command"],
            "'/new' --harness grok hook stop # kiwi"
        );
        assert_eq!(stop[1]["hooks"][0]["timeout"], 30);
        strip_claude_shaped(&mut s);
        assert_eq!(s["hooks"]["Stop"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn cursor_install_then_strip_keeps_foreign_entries() {
        let mut s = obj(json!({"hooks": {"stop": [{"command": "echo mine"}]}}));
        install_cursor(&mut s, "/x/kiwi");
        assert_eq!(s["version"], 1);
        assert!(cursor_installed(&s));
        assert_eq!(s["hooks"]["stop"][1]["loop_limit"], 5);
        strip_cursor(&mut s);
        assert!(!cursor_installed(&s));
        assert_eq!(s["hooks"]["stop"].as_array().unwrap().len(), 1);
        assert!(s["hooks"].get("sessionStart").is_none());
    }

    #[test]
    fn kimi_add_and_remove_round_trip() {
        let before = "default_model = \"k3\"\n\n[[hooks]]\nevent = \"Notification\"\ncommand = \"notify-send kimi\"\n";
        let added = kimi_after(before, "/x/kiwi", true);
        assert!(added.starts_with(before.trim_end()));
        assert!(added.contains("command = \"'/x/kiwi' hook kimi-stop # kiwi\""));
        assert_eq!(
            kimi_after(&added, "/x/kiwi", false),
            format!("{}\n", before.trim_end())
        );
        assert_eq!(kimi_after(before, "/x/kiwi", false), before);
    }

    #[test]
    fn kimi_only_hook_removes_the_file() {
        let only = kimi_after("", "/x/kiwi", true);
        assert_eq!(kimi_after(&only, "/x/kiwi", false), "");
    }

    #[test]
    fn agy_refuses_someone_elses_entry() {
        let theirs = obj(json!({"kiwi": {"Stop": [{"type": "command", "command": "echo"}]}}));
        assert!(agy_taken(&theirs));
        let mut mine = Settings::new();
        agy_install(&mut mine, "/x/kiwi");
        assert!(!agy_taken(&mine));
        assert_eq!(mine["kiwi"]["Stop"][0]["timeout"], 30);
        assert!(agy_strip(&mut mine));
        assert!(!agy_strip(&mut mine));
    }

    #[test]
    fn zcode_install_switches_hooks_on_and_strip_undoes_it() {
        let config = obj(json!({"model": "glm"}));
        let installed = zcode_install(&config, "/x/kiwi");
        assert!(zcode_has_ours(&installed));
        assert_eq!(installed["hooks"]["enabled"], true);
        let rest = zcode_strip(&installed, true);
        assert_eq!(rest, config);
    }

    #[test]
    fn mimo_source_embeds_the_listen_command_as_json() {
        let src = mimo_source("'/x/kiwi' hook listen # kiwi");
        assert!(src.contains("const LISTEN = \"'/x/kiwi' hook listen # kiwi\";"));
        assert!(src.contains(MIMO_MARK_LINE));
        assert!(!src.contains("__LISTEN_JSON__"));
    }

    #[test]
    fn a_mimo_plugin_is_outdated_only_as_an_earlier_kiwi_wrote_it() {
        let listen = hook_command("/x/kiwi", None, "listen");
        let now = mimo_source(&listen);
        assert!(!mimo_outdated(&now) && mimo_unchanged(&now));
        for earlier in MIMO_EARLIER {
            let was = mimo_filled(earlier, &listen);
            assert!(mimo_outdated(&was) && mimo_unchanged(&was) && was != now);
            let odd = hook_command("/x's/kiwi", None, "listen");
            assert!(mimo_outdated(&mimo_filled(earlier, &odd)));
        }
        for text in MIMO_EARLIER
            .map(|t| mimo_filled(t, &listen))
            .iter()
            .chain([&now])
        {
            for theirs in [
                text.replace("RETRY_MS = 30_000", "RETRY_MS = 5_000"),
                text.replace("'/x/kiwi'", "nice '/x/kiwi'"),
                format!("{text}// mine\n"),
            ] {
                assert!(&theirs != text);
                assert!(!mimo_outdated(&theirs) && !mimo_unchanged(&theirs));
            }
        }
        assert!(!mimo_outdated("export const Mine = async () => ({});\n"));
    }
}

#[cfg(test)]
mod pi_codex_gemini_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn pi_source_writes_the_commands_in_ts_order_as_json_stringify_does() {
        let src = pi_source([
            "'/x/kiwi' hook session-start # kiwi",
            "'/x/kiwi' hook prompt # kiwi",
            "'/x/kiwi' hook stop # kiwi",
            "'/x/kiwi' hook listen # kiwi",
        ]);
        assert!(src.contains(
            "const HOOKS: Record<Hook, string> = {\n  \"session-start\": \"'/x/kiwi' hook session-start # kiwi\",\n  \"prompt\": \"'/x/kiwi' hook prompt # kiwi\",\n  \"stop\": \"'/x/kiwi' hook stop # kiwi\",\n  \"listen\": \"'/x/kiwi' hook listen # kiwi\"\n};\n"
        ));
        assert!(!src.contains("__HOOKS_JSON__"));
        assert!(pi_ours(&src));
        assert!(!pi_ours("export default function other() {}"));
    }

    #[test]
    fn a_pi_extension_is_outdated_only_as_an_earlier_kiwi_wrote_it() {
        let commands = ["session-start", "prompt", "stop", "listen"]
            .map(|hook| hook_command("/x/kiwi", None, hook));
        let commands = commands.each_ref().map(String::as_str);
        let now = pi_source(commands);
        assert!(!pi_outdated(&now) && pi_unchanged(&now));
        assert!(!pi_unchanged(&format!("{now}// mine\n")));
        for earlier in PI_EARLIER {
            let was = pi_filled(earlier, commands);
            assert!(pi_outdated(&was) && was != now);
            assert!(!pi_outdated(
                &was.replace("RETRY_MS = 30_000", "RETRY_MS = 5_000")
            ));
            assert!(!pi_outdated(&format!("{was}// mine\n")));
            assert!(!pi_outdated(&was.replace("hook stop # kiwi", "hook stop")));
            for hook in ["session-start", "prompt", "stop", "listen"] {
                let ours = format!("'/x/kiwi' hook {hook}");
                let theirs = format!("'/y/kiwi' hook {hook}");
                assert!(!pi_outdated(&was.replace(&ours, &theirs)), "{hook}");
            }
            assert!(!pi_outdated(&was.replace("'/x/kiwi'", "nice '/x/kiwi'")));
            let odd = commands.map(|c| c.replace("/x/", "/x's/").replace("x's", "x'\\''s"));
            let odd = odd.each_ref().map(String::as_str);
            assert!(pi_outdated(&pi_filled(earlier, odd)));
        }
        assert!(!pi_outdated("export default function other() {}"));
    }

    #[test]
    fn gemini_install_puts_the_matcher_before_the_hooks() {
        let mut s = Settings::new();
        install_claude_shaped_matched(
            &mut s,
            "/new",
            "gemini",
            &GEMINI_EVENTS,
            Some(GEMINI_MATCHER),
        );
        let before = &s["hooks"]["BeforeAgent"][0];
        assert_eq!(before["matcher"], "*");
        assert_eq!(before["hooks"][0]["timeout"], 20_000);
        assert_eq!(
            before["hooks"][0]["command"],
            "'/new' --harness gemini hook prompt # kiwi"
        );
        let keys: Vec<&str> = before
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(keys, ["matcher", "hooks"]);
        assert_eq!(s["hooks"]["SessionStart"][0]["hooks"][0]["timeout"], 30_000);
        let _ = json!(null);
    }

    #[test]
    fn codex_install_uses_the_ts_timeouts() {
        let mut s = Settings::new();
        install_claude_shaped(&mut s, "/new", "codex", &CODEX_EVENTS);
        assert_eq!(s["hooks"]["UserPromptSubmit"][0]["hooks"][0]["timeout"], 20);
        assert_eq!(s["hooks"]["Stop"][0]["hooks"][0]["timeout"], 30);
        assert!(s["hooks"]["Stop"][0].get("matcher").is_none());
    }
}
