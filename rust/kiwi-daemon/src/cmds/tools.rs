//! The `tools` group of commands: see the table in `cmds/mod.rs`. Owned by the tools porting thread.
//!
//! Ported so far: `hooks` (bare status), `hooks install`, `hooks uninstall`, for Claude Code only
//! (src/cli/commands/hooks.ts over src/hooks/install/claude.ts). The settings rules are in
//! `kiwi_core::claude_hooks`; this file reads and writes the file and config.json.
//! Also: cursor, grok, kimi, zcode, agy and mimo (src/hooks/install/{agy,zcode,kimi-toml,mimo}.ts,
//! claude-shaped.ts, extra.ts), whose pure rules are in `kiwi_core::extra_hooks`.
//! Also codex, gemini and pi (src/hooks/install/{extra,pi}.ts, claude-shaped.ts), with the Pi
//! extension source in `kiwi_core::extra_hooks::pi_source`.
//! Not yet: `doctor`'s `update`-less checks.

use super::{Out, arg, done, fail, pos};
use crate::hooks::config;
use crate::session::http as kiwi_daemon_http;
use crate::{Failure, Shared};
use kiwi_core::claude_hooks::{self as ch, Settings, State};
use kiwi_core::doctor::{self as dr, Finding, PathBin};
use kiwi_core::extra_hooks as xh;
use kiwi_harness::Quiet;
use kiwi_ipc::CmdParams;
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Answer this group's paths; `None` for any other path.
pub async fn cmd(shared: &Arc<Shared>, c: &CmdParams) -> Option<Out> {
    answer(&shared.home, Some(shared), c).await
}

/// This group's paths in the caller's own process: they only read and write files, so the CLI
/// runs them here when no daemon is up, as the TypeScript CLI did, instead of starting one.
pub fn cmd_alone(home: &Path, c: &CmdParams) -> Option<Out> {
    crate::relay::tls_provider();
    match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt.block_on(answer(home, None, c)),
        Err(e) => Some(Err(fail(e.to_string()))),
    }
}

async fn answer(home: &Path, running: Option<&Arc<Shared>>, c: &CmdParams) -> Option<Out> {
    let path: Vec<&str> = c.path.iter().map(String::as_str).collect();
    match path.as_slice() {
        ["hooks"] | ["hooks", "status"] => Some(status(home, c)),
        ["hooks", "install"] => Some(install(home, c)),
        ["hooks", "uninstall"] => Some(uninstall(home, c)),
        ["doctor"] if c.args.get("oldPrivate").and_then(Value::as_bool) == Some(true) => {
            Some(old_private(home, running, c).await)
        }
        ["doctor"] => Some(doctor(home, c).await),
        ["update"] => Some(update(home, running).await),
        _ => None,
    }
}

fn env_str<'a>(env: &'a Map<String, Value>, k: &str) -> Option<&'a str> {
    env.get(k).and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn user_home(env: &Map<String, Value>) -> Option<PathBuf> {
    #[cfg(windows)]
    let keys = ["USERPROFILE", "HOME"];
    #[cfg(not(windows))]
    let keys = ["HOME", "USERPROFILE"];
    keys.iter().find_map(|k| env_str(env, k)).map(PathBuf::from)
}

pub fn settings_path(env: &Map<String, Value>) -> Result<PathBuf, String> {
    if let Some(dir) = env_str(env, "CLAUDE_CONFIG_DIR") {
        return Ok(PathBuf::from(dir).join("settings.json"));
    }
    let home =
        user_home(env).ok_or("no HOME or CLAUDE_CONFIG_DIR to find Claude Code's settings")?;
    Ok(home.join(".claude").join("settings.json"))
}

/// Claude Code's version as the caller's environment names it, for the listening-hook rules.
pub fn version_of(env: &Map<String, Value>) -> Option<[u64; 3]> {
    ch::claude_version(
        env_str(env, "AI_AGENT"),
        env_str(env, "CLAUDE_CODE_EXECPATH"),
    )
}

/// The command that starts this kiwi again. A versioned install (`…/versions/<v>/<name>`) is
/// reached through its link in `…/bin/`, which moves to each new version, so hooks written now
/// keep working after an update. Otherwise the binary itself.
pub fn stable_bin(exe: &Path) -> PathBuf {
    let linked = (|| {
        let name = exe.file_name()?;
        let versions = exe.parent()?.parent()?;
        if versions.file_name()? != "versions" {
            return None;
        }
        let link = versions.parent()?.join("bin").join(name);
        link.exists().then_some(link)
    })();
    linked.unwrap_or_else(|| exe.to_path_buf())
}

/// The settings object at `path`; an absent file is an empty object, a file that isn't one is an error.
pub fn read_settings(path: &Path) -> Result<Settings, String> {
    match std::fs::read_to_string(path) {
        Ok(text) => match serde_json::from_str::<Value>(&text) {
            Ok(Value::Object(m)) => Ok(m),
            Ok(_) => Err(format!("{} is not a JSON object", path.display())),
            Err(e) => Err(format!("{} is not valid JSON: {e}", path.display())),
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Map::new()),
        Err(e) => Err(format!("{}: {e}", path.display())),
    }
}

/// Write the settings whole, 2-space JSON with a final newline, through a temp file renamed over
/// the target (following a symlink to its real file, keeping its mode), as TS writeJson does.
pub fn write_settings(path: &Path, s: &Settings) -> Result<(), String> {
    let mut text = serde_json::to_string_pretty(s).map_err(|e| e.to_string())?;
    text.push('\n');
    write_text(path, &text)
}

/// Install this binary's hooks into the settings at `path` (TS installHooks).
pub fn install_settings(
    path: &Path,
    bin: &str,
    keep_listen: bool,
    version: Option<[u64; 3]>,
) -> Result<(), String> {
    let mut s = read_settings(path)?;
    ch::install(&mut s, bin, keep_listen, true, version);
    write_settings(path, &s)
}

/// Remove every hook of Kiwi's from the settings at `path` (TS uninstallHooks). Like TS, the file
/// is written even when there was nothing to remove.
pub fn uninstall_settings(path: &Path) -> Result<(), String> {
    let mut s = read_settings(path)?;
    ch::strip_ours(&mut s);
    write_settings(path, &s)
}

/// The Claude state at `path` (TS claudeHooksState), read from the settings.
pub fn state_at(path: &Path, version: Option<[u64; 3]>) -> Result<State, String> {
    Ok(ch::state(&read_settings(path)?, version))
}

const HOOKS_USAGE: &str = "usage: kiwi hooks install|uninstall|status [claude|codex|gemini|cursor|grok|kimi|pi|mimo|zcode|agy] [--listen] [--json]";

const EXTRA_HARNESSES: [&str; 9] = [
    "codex", "gemini", "cursor", "grok", "kimi", "pi", "mimo", "zcode", "agy",
];

fn harness_env_key(h: &str) -> &'static str {
    match h {
        "codex" => "KIWI_CODEX_DIR",
        "gemini" => "KIWI_GEMINI_DIR",
        "cursor" => "KIWI_CURSOR_DIR",
        "grok" => "KIWI_GROK_DIR",
        "kimi" => "KIWI_KIMI_DIR",
        "pi" => "KIWI_PI_DIR",
        "mimo" => "KIWI_MIMO_DIR",
        "zcode" => "KIWI_ZCODE_DIR",
        "agy" => "KIWI_AGY_DIR",
        _ => "",
    }
}

fn harness_root(h: &str, env: &Map<String, Value>) -> Option<PathBuf> {
    let key = harness_env_key(h);
    if !key.is_empty() {
        if let Some(over) = env_str(env, key) {
            return Some(PathBuf::from(over));
        }
    }
    match h {
        "codex" => env_str(env, "CODEX_HOME")
            .map(PathBuf::from)
            .or_else(|| user_home(env).map(|d| d.join(".codex"))),
        "gemini" => user_home(env).map(|d| d.join(".gemini")),
        "cursor" => user_home(env).map(|d| d.join(".cursor")),
        "kimi" => env_str(env, "KIMI_CODE_HOME")
            .map(PathBuf::from)
            .or_else(|| user_home(env).map(|d| d.join(".kimi-code"))),
        "pi" => env_str(env, "PI_CODING_AGENT_DIR")
            .map(PathBuf::from)
            .or_else(|| user_home(env).map(|d| d.join(".pi").join("agent"))),
        "mimo" => {
            if let Some(mh) = env_str(env, "MIMOCODE_HOME") {
                let p = Path::new(mh);
                if p.is_absolute() {
                    return Some(p.join("config"));
                }
            }
            let base = env_str(env, "XDG_CONFIG_HOME")
                .map(PathBuf::from)
                .or_else(|| user_home(env).map(|d| d.join(".config")))?;
            Some(base.join("mimocode"))
        }
        "zcode" => user_home(env).map(|d| d.join(".zcode").join("cli")),
        "agy" => user_home(env).map(|d| d.join(".gemini").join("config")),
        "grok" => user_home(env).map(|d| d.join(".grok")),
        _ => None,
    }
}

fn harness_path(h: &str, env: &Map<String, Value>) -> Option<PathBuf> {
    let root = harness_root(h, env)?;
    Some(match h {
        "codex" | "cursor" | "agy" => root.join("hooks.json"),
        "gemini" => root.join("settings.json"),
        "kimi" => root.join("config.toml"),
        "pi" => root.join("extensions").join("kiwi.ts"),
        "mimo" => root.join("plugin").join("kiwi.ts"),
        "zcode" => root.join("config.json"),
        "grok" => root.join("hooks").join("kiwi.json"),
        _ => return None,
    })
}

fn which_in_env(bin: &str, env: &Map<String, Value>) -> bool {
    let Some(path) = env_str(env, "PATH") else {
        return false;
    };
    let exts: Vec<String> = if cfg!(windows) {
        let pe = env_str(env, "PATHEXT").unwrap_or(".COM;.EXE;.BAT;.CMD");
        std::iter::once(String::new())
            .chain(
                pe.split(';')
                    .filter(|e| !e.is_empty())
                    .map(str::to_lowercase),
            )
            .collect()
    } else {
        vec![String::new()]
    };
    for dir in std::env::split_paths(path) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        for ext in &exts {
            if runnable(&dir.join(format!("{bin}{ext}"))) {
                return true;
            }
        }
    }
    false
}

fn harness_present(h: &str, env: &Map<String, Value>) -> bool {
    let key = harness_env_key(h);
    if !key.is_empty() && env.contains_key(key) {
        return harness_root(h, env).is_some_and(|p| p.exists());
    }
    if h == "agy" {
        let cli_dir = user_home(env).map(|d| d.join(".gemini").join("antigravity-cli"));
        return cli_dir.is_some_and(|p| p.exists()) || which_in_env("agy", env);
    }
    if harness_root(h, env).is_some_and(|p| p.exists()) {
        return true;
    }
    which_in_env(if h == "zcode" { "zcode-cli" } else { h }, env)
}

fn is_our_hook(cmd: &str, event_arg: &str, harness: Option<&str>) -> bool {
    let tail = match harness {
        Some(h) => format!(" --harness {h} hook {event_arg} # kiwi"),
        None => format!(" hook {event_arg} # kiwi"),
    };
    cmd.ends_with(&tail) && cmd.len() > tail.len()
}

fn claude_shaped_installed(path: &Path, harness: &str, events: &[(&str, &str)]) -> bool {
    if !path.exists() {
        return false;
    }
    let Ok(s) = read_settings(path) else {
        return false;
    };
    let Some(hooks) = s.get("hooks").and_then(Value::as_object) else {
        return false;
    };
    events.iter().all(|(event, event_arg)| {
        hooks
            .get(*event)
            .and_then(Value::as_array)
            .is_some_and(|groups| {
                groups.iter().any(|g| {
                    g.get("hooks")
                        .and_then(Value::as_array)
                        .is_some_and(|items| {
                            items.iter().any(|item| {
                                item.get("command")
                                    .and_then(Value::as_str)
                                    .is_some_and(|c| is_our_hook(c, event_arg, Some(harness)))
                            })
                        })
                })
            })
    })
}

fn cursor_installed(path: &Path) -> bool {
    if !path.exists() {
        return false;
    }
    let Ok(s) = read_settings(path) else {
        return false;
    };
    let Some(hooks) = s.get("hooks").and_then(Value::as_object) else {
        return false;
    };
    let has = |event: &str, event_arg: &str| {
        hooks
            .get(event)
            .and_then(Value::as_array)
            .is_some_and(|items| {
                items.iter().any(|item| {
                    item.get("command")
                        .and_then(Value::as_str)
                        .is_some_and(|c| is_our_hook(c, event_arg, None))
                })
            })
    };
    has("sessionStart", "session-start") && has("stop", "stop")
}

fn agy_handlers<'a>(list: Option<&'a Value>, out: &mut Vec<&'a Map<String, Value>>) {
    let Some(items) = list.and_then(Value::as_array) else {
        return;
    };
    for x in items {
        let Some(obj) = x.as_object() else {
            continue;
        };
        if let Some(nested) = obj.get("hooks").filter(|v| v.is_array()) {
            agy_handlers(Some(nested), out);
        } else {
            out.push(obj);
        }
    }
}

fn agy_installed(path: &Path) -> bool {
    if !path.exists() {
        return false;
    }
    let Ok(s) = read_settings(path) else {
        return false;
    };
    let Some(entry) = s.get("kiwi").and_then(Value::as_object) else {
        return false;
    };
    if entry.get("enabled") == Some(&Value::Bool(false)) {
        return false;
    }
    [
        ("SessionStart", "session-start"),
        ("PreInvocation", "prompt"),
        ("Stop", "stop"),
    ]
    .iter()
    .all(|(event, event_arg)| {
        let mut flat = Vec::new();
        agy_handlers(entry.get(*event), &mut flat);
        flat.iter().any(|h| {
            h.get("command")
                .and_then(Value::as_str)
                .is_some_and(|c| is_our_hook(c, event_arg, Some("agy")))
        })
    })
}

fn zcode_installed(path: &Path) -> bool {
    if !path.exists() {
        return false;
    }
    let Ok(s) = read_settings(path) else {
        return false;
    };
    let Some(hooks) = s.get("hooks").and_then(Value::as_object) else {
        return false;
    };
    if hooks.get("enabled") == Some(&Value::Bool(false)) {
        return false;
    }
    hooks
        .get("events")
        .and_then(Value::as_object)
        .and_then(|e| e.get("Stop"))
        .and_then(Value::as_array)
        .is_some_and(|groups| {
            groups.iter().any(|g| {
                g.get("hooks")
                    .and_then(Value::as_array)
                    .is_some_and(|items| {
                        items.iter().any(|item| {
                            item.get("command")
                                .and_then(Value::as_str)
                                .is_some_and(|c| is_our_hook(c, "stop", None))
                        })
                    })
            })
        })
}

fn parse_toml_string(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.starts_with('"') {
        let mut escaped = false;
        for (i, ch) in s.char_indices().skip(1) {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                return serde_json::from_str::<String>(&s[..=i]).ok();
            }
        }
        None
    } else if let Some(rest) = s.strip_prefix('\'') {
        let end = rest.find('\'')?;
        Some(rest[..end].to_string())
    } else {
        None
    }
}

fn kimi_installed(path: &Path) -> bool {
    let Ok(text) = std::fs::read_to_string(path) else {
        return false;
    };
    let mut in_hooks = false;
    let mut event: Option<String> = None;
    let mut command: Option<String> = None;
    let matches_entry = |ev: &Option<String>, cmd: &Option<String>| {
        ev.as_deref() == Some("Stop")
            && cmd
                .as_deref()
                .is_some_and(|c| is_our_hook(c, "kimi-stop", None))
    };
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if trimmed.starts_with('[') {
            if in_hooks && matches_entry(&event, &command) {
                return true;
            }
            event = None;
            command = None;
            let header = trimmed.split_once('#').map_or(trimmed, |(h, _)| h).trim();
            in_hooks = header
                .strip_prefix("[[")
                .and_then(|s| s.strip_suffix("]]"))
                .is_some_and(|inner| inner.trim() == "hooks");
            continue;
        }
        if in_hooks {
            if let Some((k, v)) = trimmed.split_once('=') {
                match k.trim() {
                    "event" => event = parse_toml_string(v),
                    "command" => command = parse_toml_string(v),
                    _ => {}
                }
            }
        }
    }
    in_hooks && matches_entry(&event, &command)
}

fn pi_installed(path: &Path) -> bool {
    let Ok(text) = std::fs::read_to_string(path) else {
        return false;
    };
    if !text.contains("customType: \"kiwi\"") {
        return false;
    }
    let marker = "const HOOKS: Record<Hook, string> = ";
    let Some(start) = text.find(marker) else {
        return false;
    };
    let after = &text[start + marker.len()..];
    let Some(end) = after.find("};") else {
        return false;
    };
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&after[..=end]) else {
        return false;
    };
    ["session-start", "prompt", "stop", "listen"]
        .iter()
        .all(|hook| {
            map.get(*hook)
                .and_then(Value::as_str)
                .is_some_and(|c| is_our_hook(c, hook, None))
        })
}

fn mimo_installed(path: &Path) -> bool {
    let Ok(text) = std::fs::read_to_string(path) else {
        return false;
    };
    if !text.contains("const MARK = \"kiwi-mimo-plugin\";") {
        return false;
    }
    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed
            .strip_prefix("const LISTEN = ")
            .and_then(|s| s.strip_suffix(';'))
        {
            if let Ok(listen) = serde_json::from_str::<String>(rest) {
                return is_our_hook(&listen, "listen", None);
            }
        }
    }
    false
}

pub(crate) fn extra_installed(h: &str, env: &Map<String, Value>) -> bool {
    let Some(path) = harness_path(h, env) else {
        return false;
    };
    match h {
        "codex" => claude_shaped_installed(&path, "codex", &ch::EVENTS),
        "gemini" => claude_shaped_installed(
            &path,
            "gemini",
            &[
                ("SessionStart", "session-start"),
                ("BeforeAgent", "prompt"),
                ("AfterAgent", "stop"),
            ],
        ),
        "grok" => claude_shaped_installed(&path, "grok", &[("Stop", "stop")]),
        "cursor" => cursor_installed(&path),
        "kimi" => kimi_installed(&path),
        "pi" => pi_installed(&path),
        "mimo" => mimo_installed(&path),
        "zcode" => zcode_installed(&path),
        "agy" => agy_installed(&path),
        _ => false,
    }
}

fn unflagged(h: &str, env: &Map<String, Value>) -> bool {
    let Some(path) = harness_path(h, env) else {
        return false;
    };
    let Ok(s) = read_settings(&path) else {
        return false;
    };
    let Some(hooks) = s.get("hooks").and_then(Value::as_object) else {
        return false;
    };
    let want = format!(" --harness {h} hook ");
    hooks.values().any(|list| {
        list.as_array().is_some_and(|groups| {
            groups.iter().any(|g| {
                g.get("hooks")
                    .and_then(Value::as_array)
                    .is_some_and(|items| {
                        items.iter().any(|item| {
                            item.get("command")
                                .and_then(Value::as_str)
                                .is_some_and(|cmd| ch::is_our_command(cmd) && !cmd.contains(&want))
                        })
                    })
            })
        })
    })
}

fn extra_hooks_status(h: &str, env: &Map<String, Value>) -> &'static str {
    if extra_installed(h, env) {
        return "installed";
    }
    if matches!(h, "codex" | "gemini" | "grok") && unflagged(h, env) {
        return "not installed (its hooks are from an older kiwi: kiwi hooks install)";
    }
    "not installed"
}

pub fn status(home: &Path, c: &CmdParams) -> Out {
    let name = pos(c, 0).or_else(|| arg(c, "harness"));
    if let Some(raw) = name {
        if raw != "claude" && !EXTRA_HARNESSES.contains(&raw) {
            return Err(fail(HOOKS_USAGE));
        }
    }
    let cfg = config::load(home).unwrap_or_default();
    let claude_off = cfg.get("claudeHooks").and_then(Value::as_str) == Some("off");
    let choice = cfg.get("harnessHooks").and_then(Value::as_object);

    let mut rows: Vec<(&'static str, &'static str, &'static str)> = Vec::new();
    let mut claude_raw_text: Option<&'static str> = None;

    if name.is_none() || name == Some("claude") {
        let path = settings_path(&c.env).map_err(fail)?;
        let st = state_at(&path, version_of(&c.env)).map_err(fail)?;
        let raw_text = ch::status_text(st);
        claude_raw_text = Some(raw_text);
        let (state, text) = if claude_off && !ch::installed(st) {
            ("off", "off")
        } else {
            (ch::row_state(st), raw_text)
        };
        rows.push(("claude", state, text));
    }

    for h in EXTRA_HARNESSES {
        if name.is_some() && name != Some(h) {
            continue;
        }
        let raw_text = extra_hooks_status(h, &c.env);
        let (state, text) = if raw_text == "installed" {
            ("installed", raw_text)
        } else if raw_text != "not installed" {
            ("outdated", raw_text)
        } else if choice.and_then(|m| m.get(h)).and_then(Value::as_str) == Some("off") {
            ("off", "off")
        } else if !harness_present(h, &c.env) {
            ("absent", "not detected")
        } else {
            ("missing", raw_text)
        };
        rows.push((h, state, text));
    }

    let text = match name {
        None => rows
            .iter()
            .map(|(h, _, t)| format!("{h}: {t}"))
            .collect::<Vec<_>>()
            .join("\n"),
        Some("claude") => format!("claude: {}", claude_raw_text.unwrap_or("not installed")),
        Some(h) => format!("{h}: {}", extra_hooks_status(h, &c.env)),
    };
    let json_rows: Vec<Value> = rows
        .iter()
        .map(|(h, s, t)| json!({ "harness": h, "state": s, "text": t }))
        .collect();
    done(text, json!({ "hooks": json_rows }))
}

/// The harnesses whose hook files this daemon writes (TS installExtra).
const PORTED_EXTRA: [&str; 9] = [
    "codex", "gemini", "cursor", "grok", "kimi", "pi", "zcode", "agy", "mimo",
];

fn ensure_ported(h: &str) -> Result<(), Failure> {
    if PORTED_EXTRA.contains(&h) {
        Ok(())
    } else {
        Err(fail(format!("hooks for {h} aren't in the Rust daemon yet")))
    }
}

/// self.ts sourceHooksRefused for the Rust binary: a build in a cargo target folder (its
/// `release` or `debug` folder sits in one holding cargo's CACHEDIR.TAG) runs this checkout,
/// so hooks naming it break once the checkout moves or rebuilds. KIWI_SOURCE_HOOKS=1 writes
/// them anyway.
pub(crate) fn source_hooks_refused(env: &Map<String, Value>) -> Option<String> {
    if env.get("KIWI_SOURCE_HOOKS").and_then(Value::as_str) == Some("1") {
        return None;
    }
    let exe = crate::paths::own_exe().ok()?;
    let dir = exe.parent()?;
    let built = matches!(
        dir.file_name().and_then(|n| n.to_str()),
        Some("release" | "debug")
    ) && dir
        .parent()
        .is_some_and(|t| t.join("CACHEDIR.TAG").exists());
    built.then(|| {
        format!(
            "wrote no hooks: this kiwi runs from source ({}), so its hooks would run this checkout and break once it moves. Install them with the installed kiwi (`kiwi hooks install`), or set KIWI_SOURCE_HOOKS=1 to write them from here",
            exe.display()
        )
    })
}

pub(crate) fn self_bin() -> Result<String, Failure> {
    let exe = crate::paths::own_exe().map_err(|e| fail(e.to_string()))?;
    Ok(stable_bin(&exe).to_string_lossy().into_owned())
}

fn set_harness_choice(home: &Path, choices: &[(&str, &str)]) -> Result<(), String> {
    config::update(home, |cfg| {
        let map = cfg.entry("harnessHooks").or_insert_with(|| json!({}));
        if let Some(map) = map.as_object_mut() {
            for (h, v) in choices {
                map.insert((*h).into(), json!(*v));
            }
        }
    })
}

fn write_text(path: &Path, text: &str) -> Result<(), String> {
    crate::paths::write_keeping_rights(path, text.as_bytes())
        .map_err(|e| format!("{}: {e}", path.display()))
}

fn remove_if_exists(path: &Path) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("{}: {e}", path.display())),
    }
}

fn clear(path: &Path, empty: &str) -> Result<(), String> {
    if path.is_symlink() {
        write_text(path, empty)
    } else {
        remove_if_exists(path)
    }
}

fn read_text_or_empty(path: &Path) -> Result<String, String> {
    match std::fs::read_to_string(path) {
        Ok(t) => Ok(t),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(format!("{}: {e}", path.display())),
    }
}

fn turned_on(home: &Path, path: &Path) -> bool {
    let key = path.display().to_string();
    config::load(home)
        .unwrap_or_default()
        .get("zcodeHooksTurnedOn")
        .and_then(Value::as_array)
        .is_some_and(|list| list.iter().any(|p| p.as_str() == Some(key.as_str())))
}

fn note_turned_on(home: &Path, path: &Path, on: bool) -> Result<(), String> {
    if turned_on(home, path) == on {
        return Ok(());
    }
    let key = path.display().to_string();
    config::update(home, |cfg| {
        let mut rest: Vec<Value> = cfg
            .get("zcodeHooksTurnedOn")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|p| p.as_str() != Some(key.as_str()))
            .collect();
        if on {
            rest.push(json!(key));
            cfg.insert("zcodeHooksTurnedOn".into(), Value::Array(rest));
        } else if !rest.is_empty() {
            cfg.insert("zcodeHooksTurnedOn".into(), Value::Array(rest));
        } else {
            cfg.remove("zcodeHooksTurnedOn");
        }
    })
}

fn edit_kimi(path: &Path, bin: &str, add: bool) -> Result<(), String> {
    let before = read_text_or_empty(path)?;
    let after = xh::kimi_after(&before, bin, add);
    if after == before {
        return Ok(());
    }
    if after.is_empty() {
        return clear(path, "");
    }
    write_text(path, &after)
}

fn install_zcode(home: &Path, path: &Path, bin: &str) -> Result<(), String> {
    let config = read_settings(path)?;
    let hooks = config.get("hooks").and_then(Value::as_object);
    if hooks.and_then(|h| h.get("enabled")) == Some(&Value::Bool(false)) {
        return Err(format!(
            "ZCode's hooks are off in {} (hooks.enabled is false): turn them on, then run kiwi hooks install zcode",
            path.display()
        ));
    }
    let fresh = hooks.is_none_or(|h| !h.contains_key("enabled"));
    let had_ours = xh::zcode_has_ours(&config);
    write_settings(path, &xh::zcode_install(&config, bin))?;
    if !had_ours {
        note_turned_on(home, path, fresh)?;
    }
    Ok(())
}

fn uninstall_zcode(home: &Path, path: &Path) -> Result<(), String> {
    if !path.exists() {
        return note_turned_on(home, path, false);
    }
    let config = read_settings(path)?;
    if xh::zcode_has_ours(&config) {
        let rest = xh::zcode_strip(&config, turned_on(home, path));
        if rest.is_empty() {
            clear(path, "{}\n")?;
        } else {
            write_settings(path, &rest)?;
        }
    }
    note_turned_on(home, path, false)
}

fn install_agy(path: &Path, bin: &str) -> Result<(), String> {
    let mut s = read_settings(path)?;
    if xh::agy_taken(&s) {
        return Err(format!(
            "{} already has a hook named \"kiwi\" that isn't Kiwi's; rename it and install again",
            path.display()
        ));
    }
    xh::agy_install(&mut s, bin);
    write_settings(path, &s)
}

fn uninstall_agy(path: &Path) -> Result<(), String> {
    if !path.exists() {
        return Ok(());
    }
    let mut s = read_settings(path)?;
    if !xh::agy_strip(&mut s) {
        return Ok(());
    }
    if s.is_empty() {
        clear(path, "{}\n")
    } else {
        write_settings(path, &s)
    }
}

/// Write one ported harness's hooks and return the file written (TS installExtra).
pub(crate) fn install_extra_at(
    home: &Path,
    h: &str,
    env: &Map<String, Value>,
    bin: &str,
) -> Result<PathBuf, String> {
    let path = harness_path(h, env).ok_or_else(|| format!("no home to find {h}'s hooks in"))?;
    match h {
        "cursor" => {
            let mut s = read_settings(&path)?;
            xh::install_cursor(&mut s, bin);
            write_settings(&path, &s)?;
        }
        "codex" => {
            let mut s = read_settings(&path)?;
            xh::install_claude_shaped(&mut s, bin, "codex", &xh::CODEX_EVENTS);
            write_settings(&path, &s)?;
        }
        "gemini" => {
            let mut s = read_settings(&path)?;
            xh::install_claude_shaped_matched(
                &mut s,
                bin,
                "gemini",
                &xh::GEMINI_EVENTS,
                Some(xh::GEMINI_MATCHER),
            );
            write_settings(&path, &s)?;
        }
        "grok" => {
            let mut s = read_settings(&path)?;
            xh::install_claude_shaped(&mut s, bin, "grok", &xh::GROK_EVENTS);
            write_settings(&path, &s)?;
        }
        "pi" => write_text(&path, &pi_text(bin))?,
        "kimi" => edit_kimi(&path, bin, true)?,
        "zcode" => install_zcode(home, &path, bin)?,
        "agy" => install_agy(&path, bin)?,
        "mimo" => write_text(&path, &mimo_text(bin))?,
        _ => return Err(format!("hooks for {h} aren't in the Rust daemon yet")),
    }
    Ok(path)
}

type Extension = (fn(&str) -> bool, fn(&str) -> String);

fn pi_text(bin: &str) -> String {
    let commands = ["session-start", "prompt", "stop", "listen"];
    let commands = commands.map(|hook| xh::hook_command(bin, None, hook));
    xh::pi_source(commands.each_ref().map(String::as_str))
}

fn mimo_text(bin: &str) -> String {
    xh::mimo_source(&xh::hook_command(bin, None, "listen"))
}

/// TS migrateMimo: the MiMoCode plugin or Pi extension of an older kiwi is rewritten to this kiwi's
/// text before that program's listen hook runs, unless hooks are off for it (src/hooks/run.ts) or
/// this kiwi runs from source (self.ts writeHooks).
pub(crate) fn migrate_extension(h: &str, home: &Path, env: &Map<String, Value>) {
    let (outdated, text_now): Extension = match h {
        "mimo" => (xh::mimo_outdated, mimo_text),
        "pi" => (xh::pi_outdated, pi_text),
        _ => return,
    };
    if env_str(env, "KIWI_NO_HOOKS").is_some() || source_hooks_refused(env).is_some() {
        return;
    }
    let off = crate::hooks::config::load(home).ok().and_then(|cfg| {
        cfg.get("harnessHooks")
            .and_then(Value::as_object)
            .and_then(|c| c.get(h))
            .and_then(Value::as_str)
            .map(str::to_owned)
    }) == Some("off".into());
    if off {
        return;
    }
    let Some(path) = harness_path(h, env) else {
        return;
    };
    let Ok(text) = std::fs::read_to_string(&path) else {
        return;
    };
    if !outdated(&text) {
        return;
    }
    if let Ok(bin) = self_bin() {
        // The rewrite is best effort, as TS's migrated(): a failure is not the hook's to report.
        let now = text_now(&bin);
        let _ = crate::paths::replace_unchanged(&path, text.as_bytes(), now.as_bytes());
    }
}

/// Remove one ported harness's hooks and return the file it was removed from (TS uninstallExtra).
fn uninstall_extra_at(home: &Path, h: &str, env: &Map<String, Value>) -> Result<PathBuf, String> {
    let path = harness_path(h, env).ok_or_else(|| format!("no home to find {h}'s hooks in"))?;
    match h {
        "cursor" if path.exists() => {
            let mut s = read_settings(&path)?;
            xh::strip_cursor(&mut s);
            write_settings(&path, &s)?;
        }
        "codex" | "gemini" | "grok" if path.exists() => {
            let mut s = read_settings(&path)?;
            xh::strip_claude_shaped(&mut s);
            if s.is_empty() {
                clear(&path, "{}\n")?;
            } else {
                write_settings(&path, &s)?;
            }
        }
        "pi" => {
            if xh::pi_ours(&read_text_or_empty(&path)?) {
                remove_if_exists(&path)?;
            }
        }
        "kimi" if path.exists() => edit_kimi(&path, "", false)?,
        "zcode" => uninstall_zcode(home, &path)?,
        "agy" => uninstall_agy(&path)?,
        "mimo" if read_text_or_empty(&path)?.contains(xh::MIMO_MARK_LINE) => {
            remove_if_exists(&path)?;
        }
        _ => {}
    }
    Ok(path)
}

fn install(home: &Path, c: &CmdParams) -> Out {
    let harness = arg(c, "harness");
    if let Some(why) = source_hooks_refused(&c.env) {
        return Err(fail(why));
    }
    if let Some(h) = harness.filter(|h| *h != "claude") {
        ensure_ported(h)?;
        set_harness_choice(home, &[(h, "on")]).map_err(fail)?;
        let bin = self_bin()?;
        let path = install_extra_at(home, h, &c.env, &bin).map_err(fail)?;
        return done(
            format!("installed hooks in {}", path.display()),
            json!({ "path": path.display().to_string() }),
        );
    }
    let listen = c
        .args
        .get("listen")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let path = settings_path(&c.env).map_err(fail)?;
    let bin = self_bin()?;
    config::update(home, |cfg| {
        cfg.insert("claudeHooks".into(), json!("on"));
    })
    .map_err(fail)?;
    if harness.is_none() {
        set_harness_choice(home, &EXTRA_HARNESSES.map(|h| (h, "on"))).map_err(fail)?;
    }
    install_settings(&path, &bin, listen, version_of(&c.env)).map_err(fail)?;
    let mut paths = vec![path.display().to_string()];
    if harness.is_none() {
        for h in PORTED_EXTRA {
            if harness_present(h, &c.env) {
                let written = install_extra_at(home, h, &c.env, &bin).map_err(fail)?;
                paths.push(written.display().to_string());
            }
        }
        return done(
            format!("installed hooks in {}", paths.join(", ")),
            json!({ "path": paths[0] }),
        );
    }
    done(
        format!("installed hooks in {}", path.display()),
        json!({ "path": path.display().to_string() }),
    )
}

fn uninstall(home: &Path, c: &CmdParams) -> Out {
    let harness = arg(c, "harness");
    if let Some(h) = harness.filter(|h| *h != "claude") {
        ensure_ported(h)?;
        set_harness_choice(home, &[(h, "off")]).map_err(fail)?;
        let path = uninstall_extra_at(home, h, &c.env).map_err(fail)?;
        return done(
            format!("removed hooks from {}", path.display()),
            json!({ "path": path.display().to_string() }),
        );
    }
    let path = settings_path(&c.env).map_err(fail)?;
    config::update(home, |cfg| {
        cfg.insert("claudeHooks".into(), json!("off"));
    })
    .map_err(fail)?;
    if harness.is_none() {
        set_harness_choice(home, &EXTRA_HARNESSES.map(|h| (h, "off"))).map_err(fail)?;
    }
    uninstall_settings(&path).map_err(fail)?;
    let mut paths = vec![path.display().to_string()];
    if harness.is_none() {
        for h in PORTED_EXTRA {
            let removed = uninstall_extra_at(home, h, &c.env).map_err(fail)?;
            paths.push(removed.display().to_string());
        }
        return done(
            format!("removed hooks from {}", paths.join(", ")),
            json!({ "path": paths[0] }),
        );
    }
    done(
        format!("removed hooks from {}", path.display()),
        json!({ "path": path.display().to_string() }),
    )
}

/// The directories on a PATH value that are absolute, in order (TS checks each).
fn path_dirs(path: &str) -> Vec<PathBuf> {
    std::env::split_paths(path)
        .filter(|d| d.is_absolute())
        .collect()
}

/// A file that can be run: a regular file with an execute bit (unix) or present (elsewhere).
fn runnable(p: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(p) else {
        return false;
    };
    meta.is_file() && runnable_mode(&meta)
}

#[cfg(unix)]
fn runnable_mode(meta: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    meta.permissions().mode() & 0o111 != 0
}

#[cfg(not(unix))]
fn runnable_mode(_meta: &std::fs::Metadata) -> bool {
    true
}

/// Every runnable `kiwi` on PATH, first first, each real file once (TS kiwisOnPath).
pub fn kiwis_on_path(path: &str) -> Vec<PathBin> {
    let mut seen = std::collections::BTreeSet::new();
    let mut out = Vec::new();
    for dir in path_dirs(path) {
        let bin = dir.join("kiwi");
        if !runnable(&bin) {
            continue;
        }
        let Ok(real) = std::fs::canonicalize(&bin) else {
            continue;
        };
        let real = real.to_string_lossy().into_owned();
        if seen.insert(real.clone()) {
            out.push(PathBin {
                path: bin.to_string_lossy().into_owned(),
                real,
            });
        }
    }
    out
}

/// What `<bin> version` prints (its first line), or None if it fails or takes over 5 s (TS binVersion).
pub fn version_of_bin(bin: &str) -> Option<String> {
    use std::process::{Command, Stdio};
    let mut child = Command::new(bin)
        .quiet()
        .arg("version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };
    if !status.success() {
        return None;
    }
    let mut out = String::new();
    std::io::Read::read_to_string(&mut child.stdout.take()?, &mut out).ok()?;
    out.trim()
        .lines()
        .next()
        .filter(|l| !l.is_empty())
        .map(str::to_string)
}

/// The last word of a `kiwi version` line: its version.
fn last_word(line: &str) -> &str {
    line.rsplit(' ').next().unwrap_or(line)
}

fn same_file(a: &Path, b: &Path) -> bool {
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

/// The findings the doctor makes here (TS checkInstall, checkShadowed, checkHooks), in TS order.
/// `exe` is the running binary, `home` the kiwi home.
pub fn doctor_findings(
    home: &Path,
    env: &Map<String, Value>,
    exe: &Path,
    relay: &[Finding],
) -> Vec<Finding> {
    let path = env_str(env, "PATH").unwrap_or("");
    let mut found = vec![Finding::ok(format!("version  {}", crate::VERSION))];
    let bins = kiwis_on_path(path);
    match bins.first() {
        None => found.push(Finding::fix(
            "`kiwi` is not on PATH.",
            format!(
                "Add this to your shell profile: export PATH=\"{}:$PATH\"",
                home.join("bin").display()
            ),
        )),
        Some(first) => {
            found.push(Finding::ok(format!("PATH     {}", first.path)));
            if !same_file(Path::new(&first.path), exe) {
                match version_of_bin(&first.path) {
                    None => found.push(Finding::fix(
                        "the kiwi on PATH did not print a version.",
                        "Reinstall kiwi so `kiwi version` works.",
                    )),
                    Some(line) if last_word(&line) != crate::VERSION => found.push(Finding::fix(
                        format!(
                            "the kiwi on PATH is {}; this command is {}.",
                            last_word(&line),
                            crate::VERSION
                        ),
                        "Reinstall so the shell and this checkout are the same version.",
                    )),
                    Some(_) => {}
                }
            }
        }
    }
    if let Some(finding) = shadowed_finding(&bins, env) {
        found.push(finding);
    }
    found.extend(relay.iter().cloned());
    found.push(dr::login(&login_state(home)));
    if crate::pairing::list_split(home) {
        found.push(Finding::ok(format!("devices  {}", dr::LIST_SPLIT)));
    }
    found.push(hooks_finding(env, home));
    found
}

/// TS checkShadowed: versions are asked for only when Homebrew's kiwi is behind another one.
fn shadowed_finding(bins: &[PathBin], env: &Map<String, Value>) -> Option<Finding> {
    let brew_at = bins.iter().position(|b| b.real.contains("/Cellar/kiwi/"))?;
    if brew_at == 0 {
        return None;
    }
    let old = version_of_bin(&bins[0].path);
    let brew = version_of_bin(&bins[brew_at].path);
    let home_str = home_dir(env)?.to_string_lossy().into_owned();
    let profiles = marked_profiles(env);
    dr::shadowed(bins, &home_str, old.as_deref(), brew.as_deref(), &profiles)
}

const PATH_MARKS: [&str; 2] = [
    "# Added by the Channels app",
    "# Added by the kiwi installer",
];

/// The shell profiles that carry a PATH line Kiwi's installers added (TS markedProfiles).
fn marked_profiles(env: &Map<String, Value>) -> Vec<String> {
    let Some(home) = home_dir(env) else {
        return Vec::new();
    };
    let zsh = env_str(env, "ZDOTDIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.clone());
    let files = [
        zsh.join(".zshrc"),
        zsh.join(".zprofile"),
        home.join(".bash_profile"),
        home.join(".bashrc"),
        home.join(".profile"),
        home.join(".config").join("fish").join("config.fish"),
    ];
    files
        .iter()
        .filter(|f| {
            std::fs::read_to_string(f)
                .map(|t| PATH_MARKS.iter().any(|m| t.contains(m)))
                .unwrap_or(false)
        })
        .map(|f| f.to_string_lossy().into_owned())
        .collect()
}

fn home_dir(env: &Map<String, Value>) -> Option<PathBuf> {
    user_home(env)
}

/// TS checkHooks: Claude Code's hooks, unless there is no Claude Code here.
fn hooks_finding(env: &Map<String, Value>, home: &Path) -> Finding {
    let dir = env_str(env, "CLAUDE_CONFIG_DIR")
        .map(PathBuf::from)
        .or_else(|| home_dir(env).map(|h| h.join(".claude")));
    let claude_dir_exists = dir.as_ref().is_some_and(|d| d.exists());
    let (unreadable, installed) =
        match settings_path(env).and_then(|p| state_at(&p, version_of(env))) {
            Ok(st) => (false, ch::installed(st)),
            Err(_) => (true, false),
        };
    let config_off = config::load(home)
        .map(|cfg| cfg.get("claudeHooks").and_then(Value::as_str) == Some("off"))
        .unwrap_or(false);
    dr::hooks(claude_dir_exists, unreadable, installed, config_off)
}

pub(super) async fn old_private(home: &Path, running: Option<&Arc<Shared>>, c: &CmdParams) -> Out {
    let store = running.map(|shared| shared.store.clone());
    let (home, c) = (home.to_path_buf(), c.clone());
    tokio::task::spawn_blocking(move || {
        let path = crate::paths::store_path(&home);
        let by_agent = super::join::by_agent(&c);
        let deletes = !by_agent && super::old_private::confirmed(&c);
        let runs = match store {
            Some(_) => super::old_private::Runs::InTheDaemon,
            None => super::old_private::Runs::Alone,
        };
        let store = match store {
            Some(store) => store,
            None if path.exists() || deletes => crate::store::Store::open(&path)
                .map_err(|e| fail(format!("can't open {}: {e}", path.display())))?,
            None => crate::store::Store::memory().map_err(|e| fail(e.to_string()))?,
        };
        super::old_private::answer(&home, &store, &c, by_agent, runs)
    })
    .await
    .map_err(|e| fail(format!("doctor --old-private: {e}")))?
}

async fn doctor(home: &Path, c: &CmdParams) -> Out {
    if c.args.get("fix").and_then(Value::as_bool).unwrap_or(false) {
        let (home, c) = (home.to_path_buf(), c.clone());
        return tokio::task::spawn_blocking(move || cleanup_reply(&home, &c))
            .await
            .map_err(|e| fail(format!("doctor --fix: {e}")));
    }
    let exe = crate::paths::own_exe().map_err(|e| fail(e.to_string()))?;
    let relay = relay_findings(home, &c.env).await;
    let findings = doctor_findings(home, &c.env, &exe, &relay);
    // TS exits 1 when a finding needs fixing; the CLI takes the exit code from `exit`.
    let exit = dr::exit_code(&findings);
    Ok(json!({
        "text": dr::render(&findings),
        "data": dr::to_json(&findings),
        "exit": exit,
    }))
}

/// This computer's key file (TS loadMachine, read only): machine.json, else its backup. A file
/// that is there but unreadable, with no good backup, is the fix (TS throws there).
fn login_state(home: &Path) -> dr::Login {
    let machine = match crate::pairing::read_only(home) {
        Ok(Some(m)) => m,
        Ok(None) => return dr::Login::NotPaired,
        Err(e) => return dr::Login::Unreadable(e),
    };
    let cert = machine.get("cert");
    let device = machine.get("device");
    if cert.is_none() && device.is_none() {
        return dr::Login::NotPaired;
    }
    let name = cert
        .and_then(|c| c.get("name"))
        .or_else(|| {
            device
                .and_then(|d| d.get("person"))
                .and_then(|p| p.get("name"))
        })
        .and_then(Value::as_str)
        .map(str::to_string);
    let label = machine
        .get("label")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    dr::Login::Device { name, label }
}

/// What `cleanup` took away and what it only warns about (TS Cleaned).
#[derive(Default, Debug)]
pub struct Cleaned {
    pub removed: Vec<String>,
    pub warnings: Vec<String>,
}

/// Where cleanup looks, as the caller's environment names them.
pub struct Places {
    pub home: PathBuf,
    pub bin: PathBuf,
    pub apps: PathBuf,
    pub tmp: PathBuf,
    pub bun: PathBuf,
    pub path: String,
    pub now_ms: i64,
}

impl Places {
    pub fn from_env(home: &Path, env: &Map<String, Value>) -> Places {
        let home_dir = home_dir(env).unwrap_or_else(|| PathBuf::from("/"));
        let apps = if cfg!(target_os = "macos") {
            home_dir.join("Library").join("Application Support")
        } else if cfg!(windows) {
            env_str(env, "LOCALAPPDATA")
                .map(PathBuf::from)
                .unwrap_or_else(|| home_dir.join("AppData").join("Local"))
        } else {
            env_str(env, "XDG_DATA_HOME")
                .filter(|p| Path::new(p).is_absolute())
                .map(PathBuf::from)
                .unwrap_or_else(|| home_dir.join(".local").join("share"))
        };
        Places {
            home: home.to_path_buf(),
            bin: home.join("bin"),
            apps,
            tmp: env_str(env, "TMPDIR")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("/tmp")),
            bun: env_str(env, "BUN_INSTALL")
                .map(PathBuf::from)
                .unwrap_or_else(|| home_dir.join(".bun")),
            path: env_str(env, "PATH").unwrap_or("").to_string(),
            now_ms: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0),
        }
    }
}

const OLD_PACKAGES: [&str; 3] = ["kiwi", "channel-one", "modelchannel"];
const OLD_COMMANDS: [&str; 4] = ["mc", "kiwi", "mc.exe", "kiwi.exe"];
const DAY_MS: i64 = 86_400_000;

fn entries(dir: &Path) -> Vec<String> {
    std::fs::read_dir(dir)
        .map(|rd| {
            rd.filter_map(|e| e.ok())
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default()
}

fn alive(pid: u32) -> bool {
    crate::lock::running(pid)
}

fn remove(path: &Path, out: &mut Cleaned) {
    let res = match std::fs::symlink_metadata(path) {
        Ok(m) if m.is_dir() => std::fs::remove_dir_all(path),
        Ok(_) => std::fs::remove_file(path),
        Err(e) => Err(e),
    };
    match res {
        Ok(()) => out.removed.push(path.display().to_string()),
        Err(e) => out
            .warnings
            .push(format!("couldn't remove {}: {e}", path.display())),
    }
}

fn half_made(dir: &Path, app_copy: bool, out: &mut Cleaned) {
    for f in entries(dir) {
        if let Some(pid) = kiwi_core::cleanup::half_made_pid(&f, app_copy) {
            if !alive(pid) {
                remove(&dir.join(&f), out);
            }
        }
    }
}

fn update_debris(bin: &Path, out: &mut Cleaned) {
    for f in entries(bin) {
        let stale_upgrade =
            kiwi_core::cleanup::upgrade_stage_pid(&f).is_some_and(|pid| !alive(pid));
        if kiwi_core::cleanup::plain_new_name(&f) || stale_upgrade {
            remove(&bin.join(&f), out);
        }
    }
    half_made(bin, false, out);
}

fn app_debris(apps: &Path, out: &mut Cleaned) {
    for id in entries(apps) {
        if !kiwi_core::cleanup::app_id(&id) {
            continue;
        }
        for channel in entries(&apps.join(&id)) {
            half_made(&apps.join(&id).join(&channel).join("bin"), true, out);
        }
    }
}

/// The pid a listener or hook file names, read the way TS does: a number, or 0 (dead) when none.
fn pid_in(text: &str) -> u32 {
    text.trim().parse().unwrap_or(0)
}

fn dead_listener_files(home: &Path, out: &mut Cleaned) {
    let listeners = home.join("listeners");
    for f in entries(&listeners) {
        // TS takes the text after the last dot; a name with no dot names no pid.
        let pid = f
            .rsplit('.')
            .next()
            .and_then(|t| t.parse().ok())
            .filter(|_| f.contains('.'))
            .unwrap_or(0u32);
        if !alive(pid) {
            remove(&listeners.join(&f), out);
        }
    }
    let hooks = home.join("listen-hooks");
    for f in entries(&hooks) {
        if f.ends_with(".delivered") {
            continue;
        }
        let pid = std::fs::read_to_string(hooks.join(&f))
            .map(|t| pid_in(&t))
            .unwrap_or(0);
        if !alive(pid) {
            remove(&hooks.join(&f), out);
        }
    }
    for dir in [&listeners, &hooks] {
        if dir.exists() && entries(dir).is_empty() {
            remove(dir, out);
        }
    }
}

fn old_updates(tmp: &Path, now_ms: i64, out: &mut Cleaned) {
    for f in entries(tmp) {
        if !f.starts_with("kiwi-update-") {
            continue;
        }
        let p = tmp.join(&f);
        let Ok(modified) = std::fs::metadata(&p).and_then(|m| m.modified()) else {
            continue;
        };
        let age = std::time::SystemTime::now()
            .duration_since(modified)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        if age > DAY_MS && now_ms > 0 {
            remove(&p, out);
        }
    }
}

fn package_name(dir: &Path) -> Option<String> {
    let text = std::fs::read_to_string(dir.join("package.json")).ok()?;
    let v: Value = serde_json::from_str(&text).ok()?;
    v.get("name").and_then(Value::as_str).map(str::to_string)
}

/// Shims of an old Bun install of kiwi: removed, with a note on the package left behind.
fn bun_shims(bun: &Path, out: &mut Cleaned) {
    let globals = bun.join("install").join("global").join("node_modules");
    let Ok(real_globals) = std::fs::canonicalize(&globals) else {
        return;
    };
    for name in OLD_COMMANDS {
        let shim = bun.join("bin").join(name);
        let Ok(meta) = std::fs::symlink_metadata(&shim) else {
            continue;
        };
        if !meta.file_type().is_symlink() {
            continue;
        }
        let Ok(target) = std::fs::canonicalize(&shim) else {
            continue;
        };
        let Ok(rel) = target.strip_prefix(&real_globals) else {
            continue;
        };
        let Some(first) = rel.components().next() else {
            continue;
        };
        let pkg = globals.join(first.as_os_str());
        if let Some(named) = package_name(&pkg) {
            if OLD_PACKAGES.contains(&named.as_str()) {
                remove(&shim, out);
                out.warnings.push(format!(
                    "an old Bun install of kiwi stays in {}: `bun remove -g {named}` removes it",
                    pkg.display()
                ));
            }
        }
    }
}

/// A `kiwi` earlier on PATH than this one's bin folder runs instead of it: warned about.
fn shadowing(bin: &Path, path: &str, out: &mut Cleaned) {
    let names: &[&str] = if cfg!(windows) {
        &["kiwi.exe", "kiwi.cmd"]
    } else {
        &["kiwi"]
    };
    for dir in std::env::split_paths(path) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        if dir == bin {
            return;
        }
        for name in names {
            let p = dir.join(name);
            let ours = bin.join(name);
            if p.exists() && !same_file(&p, &ours) {
                out.warnings.push(format!(
                    "{} comes before {} on your PATH, so plain `kiwi` runs that one: remove it",
                    p.display(),
                    ours.display()
                ));
            }
        }
    }
}

/// Remove what is safe to remove and warn about the rest (TS cleanup).
pub fn cleanup_at(places: &Places) -> Cleaned {
    let mut out = Cleaned::default();
    update_debris(&places.bin, &mut out);
    app_debris(&places.apps, &mut out);
    dead_listener_files(&places.home, &mut out);
    old_updates(&places.tmp, places.now_ms, &mut out);
    bun_shims(&places.bun, &mut out);
    shadowing(&places.bin, &places.path, &mut out);
    out
}

/// `doctor --fix`: the cleanup, reported line by line as TS cleanup does. `quiet` drops the
/// "nothing to clean up" line.
fn cleanup_reply(home: &Path, c: &CmdParams) -> Value {
    let places = Places::from_env(home, &c.env);
    let mut done = cleanup_at(&places);
    let exe = crate::paths::own_exe().and_then(std::fs::canonicalize);
    let named = exe.ok().and_then(|exe| take_names(home, &exe));
    match &named {
        Some(Err(why)) => done
            .warnings
            .push(format!("couldn't add the names channels and chn: {why}")),
        Some(Ok(left)) => done.warnings.extend(
            left.iter()
                .map(|name| format!("{} isn't Kiwi's, so it stays as it is", name.display())),
        ),
        None => {}
    }
    let quiet = c
        .args
        .get("quiet")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut lines: Vec<String> = done
        .removed
        .iter()
        .map(|r| format!("removed {r}"))
        .collect();
    lines.extend(done.warnings.iter().map(|w| format!("note: {w}")));
    if lines.is_empty() && !quiet {
        lines.push("nothing to clean up".to_string());
    }
    if let Some(Ok(left)) = named
        && left.is_empty()
    {
        let bin = places.bin.display();
        lines.push(format!(
            "`kiwi` is now `channels` (or `chn`): all three names are in {bin}"
        ));
    }
    json!({
        "text": lines.join("\n"),
        "data": { "removed": done.removed, "warnings": done.warnings },
        "exit": 0,
    })
}

/// The relay this computer asks: KIWI_RELAY, else the machine's own, else the default (TS doctor checks).
fn relay_address(home: &Path, env: &Map<String, Value>) -> String {
    let machine_relay = ["machine.json", "machine.json.bak"].iter().find_map(|f| {
        let v: Value = serde_json::from_str(&std::fs::read_to_string(home.join(f)).ok()?).ok()?;
        v.get("relay").and_then(Value::as_str).map(str::to_string)
    });
    env_str(env, "KIWI_RELAY")
        .map(str::to_string)
        .or(machine_relay)
        .unwrap_or_else(|| "https://channels.kiwiinit.com".to_string())
        .trim_end_matches('/')
        .to_string()
}

/// TS checkRelay and clockAgainst: the relay resolves, answers /v1/config as a Kiwi relay, and
/// its clock is close to this one's.
async fn relay_findings(home: &Path, env: &Map<String, Value>) -> Vec<Finding> {
    use kiwi_daemon_http as http;
    let relay = relay_address(home, env);
    let Some(url) = http::Url::parse(&relay) else {
        return vec![Finding::fix(
            format!("{relay} is not a URL."),
            "Set KIWI_RELAY to the relay's https address.",
        )];
    };
    let resolved = tokio::net::lookup_host((url.host.as_str(), url.port)).await;
    if resolved.map(|mut it| it.next().is_none()).unwrap_or(true) {
        return vec![Finding::fix(
            format!("DNS for {} did not resolve.", url.host),
            "Check the name, or the network, then run kiwi doctor again.",
        )];
    }
    let sent = now_ms_f64();
    let answer = http::request(
        &format!("{relay}/v1/config"),
        "GET",
        &[("user-agent", "channels")],
        None,
        std::time::Duration::from_secs(8),
    )
    .await;
    let back = now_ms_f64();
    let res = match answer {
        Ok(r) => r,
        Err(e) => {
            return vec![Finding::fix(
                format!("could not reach {relay} ({}).", e.why),
                "Start the relay, or fix KIWI_RELAY, then run kiwi doctor again.",
            )];
        }
    };
    if !(200..300).contains(&res.status) {
        return vec![Finding::fix(
            format!("{relay}/v1/config returned {}.", res.status),
            "The relay is up but not answering. Check that Kiwi is the thing listening there.",
        )];
    }
    let body: Option<Value> = serde_json::from_slice(&res.body).ok();
    let Some(body) = body.as_ref().and_then(Value::as_object) else {
        return vec![Finding::fix(
            format!("{relay}/v1/config answered, but not as a Kiwi relay."),
            "Point KIWI_RELAY at your Kiwi relay.",
        )];
    };
    let sign_in = body.get("githubSignIn").and_then(Value::as_bool);
    if sign_in.is_none() && body.get("workosClientId").and_then(Value::as_str).is_some() {
        return vec![Finding::fix(
            format!("{relay} is an older Kiwi relay without GitHub sign-in."),
            "Update the relay and give it your GitHub App's client id and secret.",
        )];
    }
    if sign_in.is_none() {
        return vec![Finding::fix(
            format!("{relay}/v1/config answered, but not as a Kiwi relay."),
            "Point KIWI_RELAY at your Kiwi relay.",
        )];
    }
    let relay_now = body.get("now").and_then(Value::as_f64);
    vec![
        Finding::ok(format!("relay    {relay}  /v1/config answered")),
        dr::clock(relay_now, (sent + back) / 2.0),
    ]
}

fn now_ms_f64() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}

/// The release's minisign public key (src/cli/release-key.ts).
const RELEASE_KEY: &str = "RWT9dHgjaqvLBIY4G1i7/a8YdkXuiKOLfV/f+hr6I3ZpeYsVBVI3hw++";
const HEADERS: [(&str, &str); 1] = [("user-agent", "channels")];

fn platform_arch() -> Option<(&'static str, &'static str)> {
    let os = match std::env::consts::OS {
        "linux" => "linux",
        "macos" => "darwin",
        "windows" => "windows",
        _ => return None,
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        _ => return None,
    };
    Some((os, arch))
}

/// Run `<bin> --version` and return its stdout, if it exits 0 within `limit`. Err(true) means it
/// was too slow; Err(false) that it failed.
fn run_version(bin: &Path, limit: std::time::Duration) -> Result<String, bool> {
    use std::process::{Command, Stdio};
    let mut child = Command::new(bin)
        .quiet()
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| false)?;
    let deadline = std::time::Instant::now() + limit;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(true);
            }
            Err(_) => return Err(false),
        }
    };
    if !status.success() {
        return Err(false);
    }
    let mut out = String::new();
    child
        .stdout
        .take()
        .and_then(|mut s| std::io::Read::read_to_string(&mut s, &mut out).ok())
        .ok_or(false)?;
    Ok(out)
}

/// The version check: 5 s, retried once at 30 s when the first run is only slow.
fn check_version(bin: &Path, version: &str) -> bool {
    let answer = match run_version(bin, std::time::Duration::from_secs(5)) {
        Err(true) => run_version(bin, std::time::Duration::from_secs(30)),
        other => other,
    };
    answer.is_ok_and(|out| kiwi_core::update::reports_version(&out, version))
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// The version folder a link points into (`…/versions/<v>/channels`), if it does.
#[cfg(unix)]
fn version_of_link(link: &Path, versions: &Path) -> Option<String> {
    let target = std::fs::read_link(link).ok()?;
    let target = if target.is_absolute() {
        target
    } else {
        link.parent()?.join(target)
    };
    let rest = target.strip_prefix(versions).ok()?;
    rest.components()
        .next()
        .and_then(|c| c.as_os_str().to_str())
        .map(str::to_string)
}

/// `update`: fetch the latest stable release, check it, and link it in, keeping the one before
/// (the versioned layout of the release plan). Never downgrades; Homebrew and the desktop app
/// keep their own updates.
async fn update(home: &Path, running: Option<&Arc<Shared>>) -> Out {
    let root = home.to_path_buf();
    let exe = crate::paths::own_exe()
        .and_then(std::fs::canonicalize)
        .map_err(|e| fail(e.to_string()))?;
    let shown = exe.to_string_lossy().into_owned();
    if shown.contains("/Cellar/kiwi/") {
        return Err(fail(
            "this Kiwi is managed by Homebrew; run brew upgrade kiwi",
        ));
    }
    if shown.contains(".app/Contents/") {
        return Err(fail(
            "this Kiwi belongs to the desktop app; update Channels instead",
        ));
    }
    let versions = root.join("versions");
    // An update by the TypeScript command that stopped before its clean-up is finished here.
    let finished = match take_names(&root, &exe) {
        Some(taken) => taken.map(|_| true).map_err(fail)?,
        None => false,
    };
    if !finished && !exe.starts_with(&versions) {
        return Err(fail(format!(
            "this channels isn't in {}, so update can't replace it; reinstall with the installer",
            versions.display()
        )));
    }
    let (platform, arch) = platform_arch().ok_or_else(|| {
        fail(format!(
            "no channels upgrade for {}-{}",
            std::env::consts::OS,
            std::env::consts::ARCH
        ))
    })?;
    let stable = |e: String| fail(e);

    // A standalone install (a plain file where a link belongs) that is newer than this one is
    // folded into versions/ and linked, so it is never lost; an older one is left alone.
    let folded = fold_standalone(&root, &versions).await?;
    let installed = folded.as_deref().unwrap_or(crate::VERSION);
    let latest_res =
        kiwi_daemon_http_request(&format!("{}/latest", kiwi_core::update::RELEASES), 30)
            .await
            .map_err(|_| {
                stable("GitHub did not return a stable Kiwi release; try again later".into())
            })?;
    let version = latest_res
        .header("location")
        .and_then(kiwi_core::update::version_from_location)
        .filter(|_| (300..400).contains(&latest_res.status))
        .ok_or_else(|| {
            stable("GitHub did not return a stable Kiwi release; try again later".into())
        })?;
    if !kiwi_core::update::update_due(installed, &version) {
        return done(
            format!("channels {installed} is already up to date (latest stable: {version})."),
            json!({ "from": installed, "to": version, "updated": false }),
        );
    }

    let base = format!("{}/download/v{version}", kiwi_core::update::RELEASES);
    let sums = kiwi_daemon_http_request(&format!("{base}/SHA256SUMS"), 120)
        .await
        .map_err(|e| fail(format!("could not download SHA256SUMS ({})", e.why)))?;
    if !(200..300).contains(&sums.status) {
        return Err(fail(format!(
            "could not download SHA256SUMS (HTTP {})",
            sums.status
        )));
    }
    let sig = kiwi_daemon_http_request(&format!("{base}/SHA256SUMS.minisig"), 120)
        .await
        .map_err(|_| {
            fail("the release carries no SHA256SUMS.minisig; your installed channels was kept")
        })?;
    if !(200..300).contains(&sig.status) {
        return Err(fail(format!(
            "the release carries no SHA256SUMS.minisig (HTTP {}); your installed channels was kept",
            sig.status
        )));
    }
    let sig_text = String::from_utf8_lossy(&sig.body).into_owned();
    if !crate::minisign::minisign_verifies(&sums.body, &sig_text, RELEASE_KEY) {
        return Err(fail(
            "the release's signature doesn't match the key this channels pins; your installed channels was kept",
        ));
    }
    let sums_text = String::from_utf8_lossy(&sums.body).into_owned();
    let asset = kiwi_core::update::asset_name(platform, arch).unwrap_or_default();
    let gz_name = format!("{asset}.gz");
    let want = kiwi_core::update::checksum_for(&sums_text, &gz_name).ok_or_else(|| {
        fail(format!(
            "SHA256SUMS does not contain one valid checksum for {gz_name}"
        ))
    })?;
    let packed = kiwi_daemon_http_request(&format!("{base}/{gz_name}"), 120)
        .await
        .map_err(|e| fail(format!("could not download {gz_name} ({})", e.why)))?;
    if !(200..300).contains(&packed.status) {
        return Err(fail(format!(
            "could not download {gz_name} (HTTP {})",
            packed.status
        )));
    }
    if sha256_hex(&packed.body) != want {
        return Err(fail(
            "download checksum does not match; your installed channels was kept",
        ));
    }
    let binary = kiwi_core::update::gunzip(&packed.body, 256 * 1024 * 1024).map_err(fail)?;

    let stage_dir = versions.join(&version);
    let staged = stage_dir.join(bin_file("channels"));
    crate::paths::write_program(&staged, &binary).map_err(|e| fail(e.to_string()))?;
    if !check_version(&staged, &version) {
        let _ = std::fs::remove_dir_all(&stage_dir);
        return Err(fail(
            "downloaded channels did not report the expected version; your installed channels was kept",
        ));
    }

    // Move the links only now that the new version checks out. The one they pointed at stays.
    let bin = root.join("bin");
    std::fs::create_dir_all(&bin).map_err(|e| fail(e.to_string()))?;
    clear_old_links(&bin);
    let previous = linked_version(&bin, &versions);
    point_links(&staged, &bin, &NAMES).map_err(fail)?;
    let _ = crate::paths::write_private(&bin.join(".current"), version.as_bytes());

    // Prune: only the new folder and the one the links pointed at before remain.
    let mut pruned = Vec::new();
    for entry in entries(&versions) {
        let keep = entry == version || previous.as_deref() == Some(entry.as_str());
        if !keep && std::fs::remove_dir_all(versions.join(&entry)).is_ok() {
            pruned.push(entry);
        }
    }
    // The daemon was started from the old version. Stop it after this reply goes out; the next
    // `channels` command starts the new one (TS cleanup does the same).
    if let Some(stopper) = running.cloned() {
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            stopper.stop();
        });
    }
    done(
        format!(
            "upgraded channels {installed} → {version} at {}. The daemon restarts on the next channels command.",
            link_path(&bin).display()
        ),
        json!({ "from": installed, "to": version, "updated": true, "pruned": pruned, "restart": true }),
    )
}

const NAMES: [&str; 3] = ["channels", "chn", "kiwi"];

/// Who holds one of our names in `bin`.
#[cfg(unix)]
enum Holder {
    Nobody,
    /// This binary, or a version no newer than it.
    Older,
    Newer,
    SomebodyElse,
}

#[cfg(unix)]
fn holder(name: &Path, versions: &Path, exe: &Path) -> Holder {
    if std::fs::symlink_metadata(name).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) {
        return Holder::Nobody;
    }
    let Ok(leads_to) = std::fs::canonicalize(name) else {
        return Holder::SomebodyElse;
    };
    let folder = leads_to
        .strip_prefix(versions)
        .ok()
        .and_then(|rest| rest.components().next()?.as_os_str().to_str());
    match folder {
        _ if leads_to == exe => Holder::Older,
        Some(v) if kiwi_core::versions::compare_versions(v, crate::VERSION).is_gt() => {
            Holder::Newer
        }
        Some(_) => Holder::Older,
        None => Holder::SomebodyElse,
    }
}

/// The TypeScript command's own `upgrade` puts this binary where that one was: `bin/kiwi`, or the
/// `versions/<the old one>/kiwi` it links to. Every line this command prints says `channels`, so
/// it takes its own folder in `versions` and the three names, except one that somebody else or a
/// newer version holds: those come back as left alone. `None`: not installed that way.
#[cfg(unix)]
fn take_names(home: &Path, exe: &Path) -> Option<Result<Vec<PathBuf>, String>> {
    let root = std::fs::canonicalize(home).ok()?;
    let (bin, versions) = (home.join("bin"), root.join("versions"));
    let in_a_version = exe.parent().and_then(Path::parent) == Some(&versions);
    let in_bin = exe.parent() == Some(&root.join("bin"));
    if exe.file_name()? != "kiwi" || !(in_a_version || in_bin) {
        return None;
    }
    let held: Vec<(&str, Holder)> = NAMES
        .iter()
        .map(|name| (*name, holder(&bin.join(name), &versions, exe)))
        .collect();
    if held.iter().any(|(_, by)| matches!(by, Holder::Newer)) {
        return None;
    }
    let (free, left): (Vec<_>, Vec<_>) = held
        .into_iter()
        .partition(|(_, by)| !matches!(by, Holder::SomebodyElse));
    let free: Vec<&str> = free.into_iter().map(|(name, _)| name).collect();
    let staged = home.join("versions").join(crate::VERSION).join("channels");
    let placed = match check_version(&staged, crate::VERSION) {
        true => Ok(()),
        false => std::fs::read(exe)
            .and_then(|program| crate::paths::write_program(&staged, &program))
            .map_err(|e| e.to_string()),
    };
    let taken = placed.and_then(|()| match check_version(&staged, crate::VERSION) {
        true => point_links(&staged, &bin, &free),
        false => Err(format!("{} doesn't start", staged.display())),
    });
    Some(taken.map(|()| {
        let _ = crate::paths::write_private(&bin.join(".current"), crate::VERSION.as_bytes());
        left.into_iter().map(|(name, _)| bin.join(name)).collect()
    }))
}

/// The TypeScript command has no `upgrade` on Windows, so nothing is installed that way there.
#[cfg(not(unix))]
fn take_names(_home: &Path, _exe: &Path) -> Option<Result<Vec<PathBuf>, String>> {
    None
}

fn link_path(bin: &Path) -> PathBuf {
    bin.join(bin_file("channels"))
}

#[cfg(unix)]
fn now_nanos() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

/// One GET with the update's headers and a timeout; redirects are not followed.
async fn kiwi_daemon_http_request(
    url: &str,
    secs: u64,
) -> Result<crate::session::http::Response, crate::session::http::Unreachable> {
    crate::session::http::request(
        url,
        "GET",
        &HEADERS,
        None,
        std::time::Duration::from_secs(secs),
    )
    .await
}

/// Point channels, chn and kiwi in `bin` at the staged binary: a symlink made beside each link,
/// then renamed over it, so a link is never missing.
/// The file a channels name is linked as: `channels` on unix, `channels.exe` on Windows.
fn bin_file(name: &str) -> String {
    if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_string()
    }
}

/// Point channels, chn and kiwi in `bin` at the staged binary. On unix each is a symlink made
/// beside the link and renamed over it, so a link is never missing. On Windows a running .exe
/// can't be overwritten, so the old link is renamed aside first and the new hard link (or a copy)
/// renamed in; `.old-<pid>` files go on the next update.
#[cfg(unix)]
fn point_links(staged: &Path, bin: &Path, names: &[&str]) -> Result<(), String> {
    for name in names {
        let link = bin.join(name);
        let tmp = bin.join(format!(
            "{name}.link-{}-{}",
            std::process::id(),
            now_nanos()
        ));
        std::os::unix::fs::symlink(staged, &tmp).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &link).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            e.to_string()
        })?;
    }
    Ok(())
}

#[cfg(not(unix))]
fn point_links(staged: &Path, bin: &Path, names: &[&str]) -> Result<(), String> {
    let pid = std::process::id();
    for name in names {
        let link = bin.join(bin_file(name));
        let tmp = bin.join(format!("{}.new-{pid}.exe", name));
        if std::fs::hard_link(staged, &tmp).is_err() {
            std::fs::copy(staged, &tmp).map_err(|e| e.to_string())?;
        }
        let aside = bin.join(format!("{}.old-{pid}.exe", name));
        let had = link.exists();
        if had {
            std::fs::rename(&link, &aside).map_err(|e| {
                let _ = std::fs::remove_file(&tmp);
                e.to_string()
            })?;
        }
        if let Err(e) = std::fs::rename(&tmp, &link) {
            if had {
                let _ = std::fs::rename(&aside, &link);
            }
            let _ = std::fs::remove_file(&tmp);
            return Err(e.to_string());
        }
    }
    Ok(())
}

/// The `.old-*` files a previous update left behind a running .exe. Removed when they can be.
#[cfg(not(unix))]
fn clear_old_links(bin: &Path) {
    for f in entries(bin) {
        if f.contains(".old-") && f.ends_with(".exe") {
            let _ = std::fs::remove_file(bin.join(&f));
        }
    }
}

#[cfg(unix)]
fn clear_old_links(_bin: &Path) {}

/// The version the links point at now: from the link on unix, from `.current` on Windows (a hard
/// link carries no record of which version it came from).
fn linked_version(bin: &Path, versions: &Path) -> Option<String> {
    #[cfg(unix)]
    {
        version_of_link(&bin.join("channels"), versions)
    }
    #[cfg(not(unix))]
    {
        let _ = versions;
        std::fs::read_to_string(bin.join(".current"))
            .ok()
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
    }
}

/// Whether `bin/channels` is a standalone install: a plain file, not a link we made.
fn standalone_at(bin: &Path) -> Option<PathBuf> {
    let file = bin.join(bin_file("channels"));
    let meta = std::fs::symlink_metadata(&file).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() > 1 {
            return None;
        }
    }
    #[cfg(not(unix))]
    {
        if bin.join(".current").exists() {
            return None;
        }
    }
    Some(file)
}

/// Fold a newer standalone install into versions/ (copy, verify, then link). Returns the version
/// it now is, or None when there is nothing newer to fold.
async fn fold_standalone(root: &Path, versions: &Path) -> Result<Option<String>, Failure> {
    let bin = root.join("bin");
    let Some(file) = standalone_at(&bin) else {
        return Ok(None);
    };
    let out = match run_version(&file, std::time::Duration::from_secs(5)) {
        Ok(out) => out,
        Err(_) => return Ok(None),
    };
    let Some(v) = out.split_whitespace().last().map(str::to_string) else {
        return Ok(None);
    };
    if !kiwi_core::update::is_release_version(&v)
        || kiwi_core::versions::compare_versions(&v, crate::VERSION) != std::cmp::Ordering::Greater
    {
        return Ok(None);
    }
    let dir = versions.join(&v);
    let staged = dir.join(bin_file("channels"));
    std::fs::read(&file)
        .and_then(|program| crate::paths::write_program(&staged, &program))
        .map_err(|e| fail(e.to_string()))?;
    if !check_version(&staged, &v) {
        let _ = std::fs::remove_dir_all(&dir);
        return Ok(None);
    }
    clear_old_links(&bin);
    point_links(&staged, &bin, &NAMES).map_err(fail)?;
    let _ = crate::paths::write_private(&bin.join(".current"), v.as_bytes());
    Ok(Some(v))
}

#[cfg(test)]
mod hooks_status_tests {
    use super::*;
    use crate::{Daemon, Plugins};

    fn params(path: &[&str], args: Value, env: Value, json_flag: bool) -> CmdParams {
        CmdParams {
            path: path.iter().map(|s| (*s).to_string()).collect(),
            args: args.as_object().cloned().unwrap_or_default(),
            cwd: PathBuf::from("."),
            env: env.as_object().cloned().unwrap_or_default(),
            json: json_flag,
            stream: false,
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn hooks_status_reports_all_ten_harnesses_and_states() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let claude = tmp.path().join("claude");
        let codex = tmp.path().join("codex");
        let cursor = tmp.path().join("cursor");
        let kimi = tmp.path().join("kimi");
        let pi = tmp.path().join("pi");
        let mimo = tmp.path().join("mimo");
        let zcode = tmp.path().join("zcode");
        let agy = tmp.path().join("agy");
        let absent = tmp.path().join("absent");
        for dir in [
            &home, &claude, &codex, &cursor, &kimi, &pi, &mimo, &zcode, &agy,
        ] {
            std::fs::create_dir_all(dir).unwrap();
        }
        std::fs::write(
            home.join("config.json"),
            json!({ "channels": {}, "harnessHooks": { "cursor": "off" } }).to_string(),
        )
        .unwrap();
        std::fs::write(
            codex.join("hooks.json"),
            json!({
                "hooks": {
                    "SessionStart": [{ "hooks": [{ "type": "command", "command": "'/old/kiwi' hook session-start # kiwi" }] }],
                    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "'/old/kiwi' hook prompt # kiwi" }] }],
                    "Stop": [{ "hooks": [{ "type": "command", "command": "'/old/kiwi' hook stop # kiwi" }] }]
                }
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(
            kimi.join("config.toml"),
            "[[hooks]]\nevent = \"Stop\"\ncommand = \"'/bin/kiwi' hook kimi-stop # kiwi\"\ntimeout = 30\n",
        )
        .unwrap();
        std::fs::create_dir_all(pi.join("extensions")).unwrap();
        std::fs::write(
            pi.join("extensions").join("kiwi.ts"),
            "const HOOKS: Record<Hook, string> = {\n  \"session-start\": \"'/bin/kiwi' hook session-start # kiwi\",\n  \"prompt\": \"'/bin/kiwi' hook prompt # kiwi\",\n  \"stop\": \"'/bin/kiwi' hook stop # kiwi\",\n  \"listen\": \"'/bin/kiwi' hook listen # kiwi\"\n};\nconst x = { customType: \"kiwi\" };\n",
        )
        .unwrap();
        std::fs::create_dir_all(mimo.join("plugin")).unwrap();
        std::fs::write(
            mimo.join("plugin").join("kiwi.ts"),
            "const MARK = \"kiwi-mimo-plugin\";\nconst LISTEN = \"'/bin/kiwi' hook listen # kiwi\";\n",
        )
        .unwrap();
        std::fs::write(
            zcode.join("config.json"),
            json!({
                "hooks": {
                    "enabled": true,
                    "events": {
                        "Stop": [{ "hooks": [{ "type": "command", "command": "'/bin/kiwi' hook stop # kiwi" }] }]
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(
            agy.join("hooks.json"),
            json!({
                "kiwi": {
                    "SessionStart": [{ "type": "command", "command": "'/bin/kiwi' --harness agy hook session-start # kiwi" }],
                    "PreInvocation": [{ "type": "command", "command": "'/bin/kiwi' --harness agy hook prompt # kiwi" }],
                    "Stop": [{ "type": "command", "command": "'/bin/kiwi' --harness agy hook stop # kiwi" }]
                }
            })
            .to_string(),
        )
        .unwrap();

        let env = json!({
            "HOME": tmp.path(),
            "CLAUDE_CONFIG_DIR": claude,
            "KIWI_CODEX_DIR": codex,
            "KIWI_GEMINI_DIR": absent,
            "KIWI_CURSOR_DIR": cursor,
            "KIWI_GROK_DIR": absent,
            "KIWI_KIMI_DIR": kimi,
            "KIWI_PI_DIR": pi,
            "KIWI_MIMO_DIR": mimo,
            "KIWI_ZCODE_DIR": zcode,
            "KIWI_AGY_DIR": agy,
        });
        let d = Daemon::start(&home, Plugins::default()).await.unwrap();
        let out = status(
            &home,
            &params(&["hooks", "status"], json!({}), env.clone(), false),
        )
        .unwrap();
        let rows = out["data"]["hooks"].as_array().unwrap();
        assert_eq!(rows.len(), 10);
        let state_of = |h: &str| {
            rows.iter().find(|r| r["harness"] == h).unwrap()["state"]
                .as_str()
                .unwrap()
                .to_string()
        };
        assert_eq!(state_of("claude"), "missing");
        assert_eq!(state_of("codex"), "outdated");
        assert_eq!(state_of("gemini"), "absent");
        assert_eq!(state_of("cursor"), "off");
        assert_eq!(state_of("grok"), "absent");
        assert_eq!(state_of("kimi"), "installed");
        assert_eq!(state_of("pi"), "installed");
        assert_eq!(state_of("mimo"), "installed");
        assert_eq!(state_of("zcode"), "installed");
        assert_eq!(state_of("agy"), "installed");

        let plain = out["text"].as_str().unwrap();
        assert!(plain.contains("claude: not installed\n"));
        assert!(plain.contains(
            "codex: not installed (its hooks are from an older kiwi: kiwi hooks install)\n"
        ));
        assert!(plain.contains("gemini: not detected\n"));
        assert!(plain.contains("cursor: off\n"));
        assert!(plain.contains("agy: installed"));

        let one = status(
            &home,
            &params(
                &["hooks", "status"],
                json!({ "_": ["cursor"] }),
                env.clone(),
                false,
            ),
        )
        .unwrap();
        assert_eq!(one["text"], "cursor: not installed");
        assert_eq!(
            one["data"],
            json!({ "hooks": [{ "harness": "cursor", "state": "off", "text": "off" }] })
        );

        let bad = status(
            &home,
            &params(&["hooks", "status"], json!({ "_": ["bogus"] }), env, false),
        )
        .unwrap_err();
        assert_eq!(bad.error, HOOKS_USAGE);

        d.shared.stop();
        d.wait().await;
    }
}

#[cfg(test)]
mod whole_file_tests {
    use super::*;

    fn kimi_in(home: &Path) -> (Map<String, Value>, PathBuf) {
        settings_in(home, "kimi")
    }

    fn settings_in(home: &Path, harness: &str) -> (Map<String, Value>, PathBuf) {
        let env = json!({ "HOME": home, "USERPROFILE": home });
        let env = env.as_object().unwrap().clone();
        let path = harness_path(harness, &env).unwrap();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        (env, path)
    }

    fn names_in(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn a_persons_kimi_settings_are_replaced_whole_while_kimi_reads_them() {
        use std::io::Read;
        let home = tempfile::tempdir().unwrap();
        let (env, path) = kimi_in(home.path());
        std::fs::write(&path, "theme = \"dark\"\n").unwrap();
        let mut kimi = std::fs::File::open(&path).unwrap();
        install_extra_at(home.path(), "kimi", &env, "/opt/kiwi").unwrap();
        let mut read = String::new();
        kimi.read_to_string(&mut read).unwrap();
        assert_eq!(read, "theme = \"dark\"\n");
        let now = std::fs::read_to_string(&path).unwrap();
        assert!(now.contains("theme = \"dark\"") && now.contains("/opt/kiwi"));
        assert_eq!(names_in(path.parent().unwrap()), ["config.toml"]);
    }

    #[cfg(unix)]
    #[test]
    fn a_linked_kimi_config_keeps_its_link_and_its_rights() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let home = tempfile::tempdir().unwrap();
        let (env, path) = kimi_in(home.path());
        let dotfiles = home.path().join("dotfiles");
        std::fs::create_dir(&dotfiles).unwrap();
        let target = dotfiles.join("kimi.toml");
        std::fs::write(&target, "theme = \"dark\"\n").unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o640)).unwrap();
        symlink("kimi.toml", dotfiles.join("current")).unwrap();
        symlink(dotfiles.join("current"), &path).unwrap();
        install_extra_at(home.path(), "kimi", &env, "/opt/kiwi").unwrap();
        assert_eq!(std::fs::read_link(&path).unwrap(), dotfiles.join("current"));
        assert!(
            std::fs::read_to_string(&target)
                .unwrap()
                .contains("/opt/kiwi")
        );
        let mode = std::fs::metadata(&target).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o640);
        assert_eq!(names_in(&dotfiles), ["current", "kimi.toml"]);
    }

    #[cfg(unix)]
    #[test]
    fn a_link_to_a_file_that_is_not_there_yet_gets_its_file() {
        let home = tempfile::tempdir().unwrap();
        let (env, path) = kimi_in(home.path());
        let target = home.path().join("later.toml");
        std::os::unix::fs::symlink(&target, &path).unwrap();
        install_extra_at(home.path(), "kimi", &env, "/opt/kiwi").unwrap();
        assert_eq!(std::fs::read_link(&path).unwrap(), target);
        assert!(target.is_file());
    }

    #[cfg(unix)]
    #[test]
    fn uninstall_empties_a_linked_file_and_keeps_its_link() {
        for (harness, empty) in [
            ("kimi", ""),
            ("codex", "{}\n"),
            ("zcode", "{}\n"),
            ("agy", "{}\n"),
        ] {
            let home = tempfile::tempdir().unwrap();
            let (env, path) = settings_in(home.path(), harness);
            let target = home.path().join("dotfile");
            std::os::unix::fs::symlink(&target, &path).unwrap();
            install_extra_at(home.path(), harness, &env, "/opt/kiwi").unwrap();
            assert!(
                std::fs::read_to_string(&target)
                    .unwrap()
                    .contains("/opt/kiwi"),
                "{harness}"
            );
            uninstall_extra_at(home.path(), harness, &env).unwrap();
            assert_eq!(std::fs::read_link(&path).unwrap(), target, "{harness}");
            assert_eq!(
                std::fs::read_to_string(&target).unwrap(),
                empty,
                "{harness}"
            );
            install_extra_at(home.path(), harness, &env, "/opt/kiwi").unwrap();
            assert!(
                std::fs::read_to_string(&target)
                    .unwrap()
                    .contains("/opt/kiwi"),
                "{harness}"
            );
        }
    }

    #[test]
    fn uninstall_removes_a_file_that_held_only_our_hooks() {
        for harness in ["kimi", "codex", "zcode", "agy"] {
            let home = tempfile::tempdir().unwrap();
            let (env, path) = settings_in(home.path(), harness);
            install_extra_at(home.path(), harness, &env, "/opt/kiwi").unwrap();
            assert!(path.is_file(), "{harness}");
            uninstall_extra_at(home.path(), harness, &env).unwrap();
            assert!(!path.exists(), "{harness}");
        }
    }

    #[test]
    fn a_write_that_fails_leaves_the_file_and_nothing_beside_it() {
        let dir = tempfile::tempdir().unwrap();
        let taken = dir.path().join("config.toml");
        std::fs::create_dir(&taken).unwrap();
        std::fs::write(taken.join("mine"), "kept").unwrap();
        assert!(write_text(&taken, "new").is_err());
        assert_eq!(names_in(dir.path()), ["config.toml"]);
        assert_eq!(std::fs::read(taken.join("mine")).unwrap(), b"kept");
    }
}
