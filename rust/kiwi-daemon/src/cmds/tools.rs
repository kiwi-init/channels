//! The `tools` group of commands: see the table in `cmds/mod.rs`. Owned by the tools porting thread.
//!
//! Ported so far: `hooks` (bare status), `hooks install`, `hooks uninstall`, for Claude Code only
//! (src/cli/commands/hooks.ts over src/hooks/install/claude.ts). The settings rules are in
//! `kiwi_core::claude_hooks`; this file reads and writes the file and config.json.
//! Not yet: the other harnesses (codex, gemini, cursor, grok, kimi, pi, mimo, zcode, agy), `doctor`,
//! `update`, and the `--listen`-less `hooks` JSON rows for those harnesses.

use super::{Out, arg, done, fail};
use crate::hooks::config;
use crate::session::http as kiwi_daemon_http;
use crate::{Failure, Shared};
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
        ["doctor"] => Some(doctor(shared, c).await),
        ["update"] => Some(update(shared, c).await),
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

pub fn status(shared: &Arc<Shared>, c: &CmdParams) -> Out {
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

async fn doctor(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    if c.args.get("fix").and_then(Value::as_bool).unwrap_or(false) {
        return Ok(cleanup_reply(shared, c));
    }
    let exe = std::env::current_exe().map_err(|e| fail(e.to_string()))?;
    let relay = relay_findings(&shared.home, &c.env).await;
    let findings = doctor_findings(&shared.home, &c.env, &exe, &relay);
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
    let main = home.join("machine.json");
    let backup = home.join("machine.json.bak");
    let valid = |p: &Path| -> Option<Value> {
        let v: Value = serde_json::from_str(&std::fs::read_to_string(p).ok()?).ok()?;
        let id = v.get("identity")?;
        (id.get("pk")?.is_string() && id.get("sk")?.is_string()).then_some(v)
    };
    let machine = match valid(&main) {
        Some(m) => m,
        None => match valid(&backup) {
            Some(m) => m,
            None if main.exists() => {
                return dr::Login::Unreadable(format!(
                    "{} is unreadable and there is no backup of it: move it aside to make this computer a new key, and pair it again",
                    main.display()
                ));
            }
            None => return dr::Login::NotPaired,
        },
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
fn cleanup_reply(shared: &Arc<Shared>, c: &CmdParams) -> Value {
    let places = Places::from_env(&shared.home, &c.env);
    let done = cleanup_at(&places);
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
async fn update(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let _ = c;
    let root = shared.home.clone();
    let exe = std::env::current_exe()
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
    if !exe.starts_with(&versions) {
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
    std::fs::create_dir_all(&stage_dir).map_err(|e| fail(e.to_string()))?;
    std::fs::write(&staged, &binary).map_err(|e| fail(e.to_string()))?;
    make_executable(&staged).map_err(fail)?;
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
    point_links(&staged, &bin).map_err(fail)?;
    let _ = std::fs::write(bin.join(".current"), &version);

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
    let stopper = shared.clone();
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        stopper.stop();
    });
    done(
        format!(
            "upgraded channels {installed} → {version} at {}. The daemon restarts on the next channels command.",
            link_path(&bin).display()
        ),
        json!({ "from": installed, "to": version, "updated": true, "pruned": pruned, "restart": true }),
    )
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

#[cfg(unix)]
fn make_executable(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))
        .map_err(|e| e.to_string())
}

#[cfg(not(unix))]
fn make_executable(_path: &Path) -> Result<(), String> {
    Ok(())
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
fn point_links(staged: &Path, bin: &Path) -> Result<(), String> {
    for name in ["channels", "chn", "kiwi"] {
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
fn point_links(staged: &Path, bin: &Path) -> Result<(), String> {
    let pid = std::process::id();
    for name in ["channels", "chn", "kiwi"] {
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
    std::fs::create_dir_all(&dir).map_err(|e| fail(e.to_string()))?;
    std::fs::copy(&file, &staged).map_err(|e| fail(e.to_string()))?;
    make_executable(&staged).map_err(fail)?;
    if !check_version(&staged, &v) {
        let _ = std::fs::remove_dir_all(&dir);
        return Ok(None);
    }
    clear_old_links(&bin);
    point_links(&staged, &bin).map_err(fail)?;
    let _ = std::fs::write(bin.join(".current"), &v);
    Ok(Some(v))
}
