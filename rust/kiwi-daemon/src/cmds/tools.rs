//! The `tools` group of commands: see the table in `cmds/mod.rs`. Owned by the tools porting thread.
//!
//! Ported so far: `hooks` (bare status), `hooks install`, `hooks uninstall`, for Claude Code only
//! (src/cli/commands/hooks.ts over src/hooks/install/claude.ts). The settings rules are in
//! `kiwi_core::claude_hooks`; this file reads and writes the file and config.json.
//! Not yet: the other harnesses (codex, gemini, cursor, grok, kimi, pi, mimo, zcode, agy), `doctor`,
//! `update`, and the `--listen`-less `hooks` JSON rows for those harnesses.

use super::{Out, arg, done, fail};
use crate::Shared;
use crate::hooks::config;
use kiwi_core::claude_hooks::{self as ch, Settings, State};
use kiwi_core::doctor::{self as dr, Finding, PathBin};
use kiwi_ipc::CmdParams;
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Answer this group's paths; `None` for any other path.
pub async fn cmd(shared: &Arc<Shared>, c: &CmdParams) -> Option<Out> {
    let path: Vec<&str> = c.path.iter().map(String::as_str).collect();
    match path.as_slice() {
        ["hooks"] => Some(status(shared, c)),
        ["hooks", "install"] => Some(install(shared, c)),
        ["hooks", "uninstall"] => Some(uninstall(shared, c)),
        ["doctor"] => Some(doctor(shared, c)),
        _ => None,
    }
}

fn env_str<'a>(env: &'a Map<String, Value>, k: &str) -> Option<&'a str> {
    env.get(k).and_then(Value::as_str).filter(|s| !s.is_empty())
}

/// Where Claude Code keeps its settings: CLAUDE_CONFIG_DIR, else ~/.claude.
pub fn settings_path(env: &Map<String, Value>) -> Result<PathBuf, String> {
    if let Some(dir) = env_str(env, "CLAUDE_CONFIG_DIR") {
        return Ok(PathBuf::from(dir).join("settings.json"));
    }
    let home = env_str(env, "HOME")
        .ok_or("no HOME or CLAUDE_CONFIG_DIR to find Claude Code's settings")?;
    Ok(PathBuf::from(home).join(".claude").join("settings.json"))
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
    let err = |e: std::io::Error| format!("{}: {e}", path.display());
    let real = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    if let Some(dir) = real.parent() {
        std::fs::create_dir_all(dir).map_err(err)?;
    }
    let mut text = serde_json::to_string_pretty(s).map_err(|e| e.to_string())?;
    text.push('\n');
    let tmp = PathBuf::from(format!(
        "{}.{}.kiwi-tmp",
        real.display(),
        std::process::id()
    ));
    std::fs::write(&tmp, text).map_err(err)?;
    if let Ok(meta) = std::fs::metadata(&real) {
        let _ = std::fs::set_permissions(&tmp, meta.permissions());
    }
    std::fs::rename(&tmp, &real).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        err(e)
    })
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

fn status(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let path = settings_path(&c.env).map_err(fail)?;
    let st = state_at(&path, version_of(&c.env)).map_err(fail)?;
    // TS hooksRows: hooks turned off in config.json, with none installed, read as "off".
    let off = config::load(&shared.home)
        .map(|cfg| cfg.get("claudeHooks").and_then(Value::as_str) == Some("off"))
        .unwrap_or(false);
    let (state, text) = if off && !ch::installed(st) {
        ("off", "off")
    } else {
        (ch::row_state(st), ch::status_text(st))
    };
    let line = format!("claude: {text}");
    let data = json!({ "hooks": [{ "harness": "claude", "state": state, "text": text }] });
    done(line, data)
}

fn install(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    if let Some(h) = arg(c, "harness").filter(|h| *h != "claude") {
        return Err(fail(format!("hooks for {h} aren't in the Rust daemon yet")));
    }
    let listen = c
        .args
        .get("listen")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let path = settings_path(&c.env).map_err(fail)?;
    let bin = stable_bin(&std::env::current_exe().map_err(|e| fail(e.to_string()))?);
    let bin = bin.to_string_lossy().into_owned();
    config::update(&shared.home, |cfg| {
        cfg.insert("claudeHooks".into(), json!("on"));
    })
    .map_err(fail)?;
    install_settings(&path, &bin, listen, version_of(&c.env)).map_err(fail)?;
    done(
        format!("installed hooks in {}", path.display()),
        json!({ "path": path.display().to_string() }),
    )
}

fn uninstall(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    if let Some(h) = arg(c, "harness").filter(|h| *h != "claude") {
        return Err(fail(format!("hooks for {h} aren't in the Rust daemon yet")));
    }
    let path = settings_path(&c.env).map_err(fail)?;
    config::update(&shared.home, |cfg| {
        cfg.insert("claudeHooks".into(), json!("off"));
    })
    .map_err(fail)?;
    uninstall_settings(&path).map_err(fail)?;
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
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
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
pub fn doctor_findings(home: &Path, env: &Map<String, Value>, exe: &Path) -> Vec<Finding> {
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
    env_str(env, "HOME").map(PathBuf::from)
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

fn doctor(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    if c.args.get("fix").and_then(Value::as_bool).unwrap_or(false) {
        return Err(fail(
            "doctor --fix isn't in the Rust daemon yet; use the TypeScript kiwi for it",
        ));
    }
    let exe = std::env::current_exe().map_err(|e| fail(e.to_string()))?;
    let findings = doctor_findings(&shared.home, &c.env, &exe);
    // TS exits 1 when a finding needs fixing; the CLI takes the exit code from `exit`.
    let exit = dr::exit_code(&findings);
    Ok(json!({
        "text": dr::render(&findings),
        "data": dr::to_json(&findings),
        "exit": exit,
    }))
}
