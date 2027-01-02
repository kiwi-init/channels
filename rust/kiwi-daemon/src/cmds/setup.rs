use super::tools::{
    install, read_regular, read_settings, runnable_name, self_bin, settings_path, user_home,
    version_of, which_in_env,
};
use super::{Out, arg, done, fail};
use crate::hooks::config;
use kiwi_core::claude_hooks::{self as ch, State};
use kiwi_core::doctor::tilde;
use kiwi_ipc::CmdParams;
use serde_json::{Map, Value, json};
use std::io::Write;
use std::path::{Path, PathBuf};

pub(super) const PATH_MARK: &str = "# Added by channels setup";

type Env = Map<String, Value>;

pub(super) fn setup(home: &Path, c: &CmdParams) -> Out {
    let yes = c.args.get("yes").and_then(Value::as_bool) == Some(true);
    match arg(c, "answer") {
        None => look(home, &c.env),
        Some("hooks") => hooks_answered(home, c, yes),
        Some("path") => path_answered(&c.env, yes),
        Some(other) => Err(fail(format!("setup doesn't ask about {other}"))),
    }
}

fn look(home: &Path, env: &Env) -> Out {
    let mut steps = vec![json!({
        "id": "home",
        "text": format!(
            "What is kept: your agents' keys and the channels they're in, in {}, readable only by you.",
            shown(home, env)
        ),
    })];
    steps.extend(hooks_step(env));
    steps.extend(path_step(env)?);
    done("", json!({ "steps": steps }))
}

fn shown(path: &Path, env: &Env) -> String {
    let path = path.to_string_lossy();
    match user_home(env) {
        Some(home) => tilde(&path, &home.to_string_lossy()),
        None => path.into_owned(),
    }
}

fn hooks_step(env: &Env) -> Option<Value> {
    let path = settings_path(env).ok()?;
    if !path.parent()?.exists() {
        return None;
    }
    let file = shown(&path, env);
    let step = |text: String| json!({ "id": "hooks", "text": text });
    let state = match read_settings(&path) {
        Ok(settings) => ch::state(&settings, version_of(env)),
        Err(why) => {
            return Some(step(format!(
                "Claude Code: its settings can't be read, so they stay as they are: {why}."
            )));
        }
    };
    if ch::installed(state) {
        return Some(step(format!(
            "Claude Code: the hooks that keep your agents reachable are in {file}.\nchannels hooks uninstall claude removes them."
        )));
    }
    let (now, question) = match state {
        State::Missing => (
            format!("Claude Code: hooks in {file} keep your agents reachable."),
            "Add them?",
        ),
        _ => (
            format!("Claude Code: the hooks in {file} are from an older version or incomplete."),
            "Bring them up to date?",
        ),
    };
    Some(json!({
        "id": "hooks",
        "text": format!("{now} They only act in folders\nwhere an agent joined a channel: they remind it to listen and hand it messages it missed."),
        "question": question,
    }))
}

fn hooks_answered(home: &Path, c: &CmdParams, yes: bool) -> Out {
    if !yes {
        config::update(home, |cfg| {
            cfg.insert("claudeHooks".into(), json!("off"));
        })
        .map_err(fail)?;
        return done(
            "Skipped. channels hooks install claude does it any time.",
            Value::Null,
        );
    }
    let mut claude = c.clone();
    claude.args = Map::from_iter([("harness".to_string(), json!("claude"))]);
    install(home, &claude)?;
    let file = shown(&settings_path(&c.env).map_err(fail)?, &c.env);
    done(format!("Done, in {file}."), Value::Null)
}

struct Profile {
    dir: PathBuf,
    file: PathBuf,
    line: String,
    name: &'static str,
}

enum Way {
    Found,
    Tell(String),
    Offer(Profile),
}

fn said<'a>(env: &'a Env, k: &str) -> Option<&'a str> {
    env.get(k).and_then(Value::as_str).filter(|v| !v.is_empty())
}

const IN_POSIX_QUOTES: &str = "\\\"$`";
const IN_FISH_QUOTES: &str = "\\\"$";

fn export_line(home: Option<&Path>, dir: &Path) -> String {
    format!(
        "export PATH=\"{}:$PATH\"",
        from_home(home, dir, IN_POSIX_QUOTES)
    )
}

fn from_home(home: Option<&Path>, dir: &Path, special: &str) -> String {
    match home.and_then(|home| dir.strip_prefix(home).ok()) {
        Some(rest) => format!("$HOME/{}", escaped(rest, special)),
        None => escaped(dir, special),
    }
}

fn escaped(path: &Path, special: &str) -> String {
    let mut out = String::new();
    for c in path.to_string_lossy().chars() {
        if special.contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

fn names(line: &str, folder: &str) -> bool {
    line.match_indices(folder).any(|(at, _)| {
        let before = line[..at].chars().next_back();
        let after = line[at + folder.len()..]
            .trim_start_matches('/')
            .chars()
            .next();
        before.is_none_or(|c| !c.is_alphanumeric() && !"._-/~}".contains(c))
            && after.is_none_or(|c| c.is_whitespace() || ":;,\"')}&|".contains(c))
    })
}

pub(super) fn fish_dir(env: &Env, home: &Path) -> PathBuf {
    said(env, "XDG_CONFIG_HOME")
        .filter(|dir| Path::new(dir).is_absolute())
        .map_or_else(|| home.join(".config"), PathBuf::from)
        .join("fish")
}

fn bash_file(home: &Path, mac: bool) -> PathBuf {
    if !mac {
        return home.join(".bashrc");
    }
    [".bash_profile", ".bash_login", ".profile"]
        .iter()
        .map(|name| home.join(name))
        .find(|file| file.exists())
        .unwrap_or_else(|| home.join(".bash_profile"))
}

fn profile(env: &Env, home: &Path, dir: PathBuf, name: &'static str) -> Option<Profile> {
    let shell = Path::new(said(env, "SHELL")?).file_name()?.to_str()?;
    let export = export_line(Some(home), &dir);
    let (file, line) = match shell {
        "zsh" => {
            let at = said(env, "ZDOTDIR").map_or(home, Path::new);
            (at.join(".zshrc"), export)
        }
        "bash" => (bash_file(home, cfg!(target_os = "macos")), export),
        "fish" => (
            fish_dir(env, home).join("conf.d/kiwi.fish"),
            format!(
                "fish_add_path -g \"{}\"",
                from_home(Some(home), &dir, IN_FISH_QUOTES)
            ),
        ),
        _ => return None,
    };
    Some(Profile {
        dir,
        file,
        line,
        name,
    })
}

impl Profile {
    fn text(&self) -> Result<String, String> {
        match read_regular(&self.file) {
            Ok(text) => Ok(String::from_utf8_lossy(&text).into_owned()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
            Err(e) => Err(e.to_string()),
        }
    }

    fn named_in(&self, text: &str, home: &Path) -> bool {
        let real = std::fs::canonicalize(&self.dir).ok();
        let same = [".kiwi", ".channels"]
            .iter()
            .map(|name| home.join(name).join("bin"))
            .filter(|dir| real.is_some() && std::fs::canonicalize(dir).ok() == real);
        let mut spelled = Vec::new();
        for dir in std::iter::once(self.dir.clone()).chain(same) {
            for special in ["", IN_POSIX_QUOTES, IN_FISH_QUOTES] {
                spelled.push(escaped(&dir, special));
                if let Ok(rest) = dir.strip_prefix(home) {
                    let rest = escaped(rest, special);
                    spelled.extend(["$HOME/", "${HOME}/", "~/"].map(|at| format!("{at}{rest}")));
                }
            }
        }
        text.lines()
            .filter(|line| !line.trim_start().starts_with('#'))
            .any(|line| spelled.iter().any(|folder| names(line, folder)))
    }

    fn add(&self, text: &str) -> std::io::Result<()> {
        if let Some(dir) = self.file.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let gap = if text.is_empty() || text.ends_with('\n') {
            ""
        } else {
            "\n"
        };
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.file)?
            .write_all(
                format!(
                    "{gap}\n{PATH_MARK}: a new terminal finds it here.\n{}\n",
                    self.line
                )
                .as_bytes(),
            )
    }
}

fn in_temp(path: &Path) -> bool {
    fn real(path: &Path) -> PathBuf {
        match (std::fs::canonicalize(path), path.parent(), path.file_name()) {
            (Ok(real), _, _) => real,
            (Err(_), Some(up), Some(name)) => real(up).join(name),
            (Err(_), _, _) => path.to_path_buf(),
        }
    }
    let at = real(path);
    [std::env::temp_dir(), "/tmp".into(), "/var/tmp".into()]
        .iter()
        .any(|temp| at.starts_with(real(temp)))
}

fn way(env: &Env) -> Result<Way, crate::Failure> {
    const NAMES: [&str; 2] = ["channels", "kiwi"];
    if NAMES.iter().any(|n| which_in_env(n, env)) {
        return Ok(Way::Found);
    }
    let bin = PathBuf::from(self_bin()?);
    let dir = bin.parent().unwrap_or(Path::new("")).to_path_buf();
    let Some(name) = NAMES.into_iter().find(|n| runnable_name(&dir, n)) else {
        return Ok(Way::Tell(no_folder()));
    };
    let missing = format!("PATH: a new terminal doesn't find {name} yet.");
    if cfg!(windows) {
        return Ok(Way::Tell(format!(
            "{missing} To change that, add {} to your user Path.",
            dir.display()
        )));
    }
    let home = user_home(env);
    let found = home
        .as_deref()
        .and_then(|home| Some((home, profile(env, home, dir.clone(), name)?)));
    let Some((home, p)) = found else {
        return Ok(Way::Tell(format!(
            "{missing} Channels doesn't know where your shell keeps its settings.\nIn most shells this line does it:\n{}",
            export_line(home.as_deref(), &dir)
        )));
    };
    if in_temp(&p.dir) && !in_temp(&p.file) {
        return Ok(Way::Tell(no_folder()));
    }
    let file = shown(&p.file, env);
    Ok(match p.text() {
        Err(why) => Way::Tell(format!(
            "{missing} {file} can't be read ({why}), so add this line to it yourself:\n{}",
            p.line
        )),
        Ok(text) if p.named_in(&text, home) => Way::Tell(format!(
            "PATH: {file} already names {}. Open a new terminal to type {name}.\nIf it isn't found there, this line does it:\n{}",
            shown(&p.dir, env),
            p.line
        )),
        Ok(_) => Way::Offer(p),
    })
}

fn path_step(env: &Env) -> Result<Option<Value>, crate::Failure> {
    Ok(match way(env)? {
        Way::Found => None,
        Way::Tell(text) => Some(json!({ "id": "path", "text": text })),
        Way::Offer(p) => Some(json!({
            "id": "path",
            "text": format!(
                "PATH: a new terminal doesn't find {} yet. One line at the end of {} changes that:\n{}",
                p.name,
                shown(&p.file, env),
                p.line
            ),
            "question": "Add it?",
        })),
    })
}

fn no_folder() -> String {
    let file = if cfg!(windows) {
        "channels.exe"
    } else {
        "channels"
    };
    format!(
        "PATH: a new terminal doesn't find channels yet. To change that, keep this program as {file} in a folder that stays,\nand add that folder to your PATH."
    )
}

fn path_answered(env: &Env, yes: bool) -> Out {
    if !yes {
        return done(
            "Skipped. You can add the line yourself any time.",
            Value::Null,
        );
    }
    let Way::Offer(p) = way(env)? else {
        return done("Nothing to add any more.", Value::Null);
    };
    let file = shown(&p.file, env);
    p.text()
        .and_then(|text| p.add(&text).map_err(|e| e.to_string()))
        .map_err(|why| {
            fail(format!(
                "{file} can't be written ({why}). Add the line to it yourself."
            ))
        })?;
    done(
        format!("Added to {file}. Open a new terminal to type {}.", p.name),
        Value::Null,
    )
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn bash_on_a_mac_gets_the_file_it_already_reads() {
        let home = tempfile::tempdir().unwrap();
        let at = |name: &str| home.path().join(name);
        assert_eq!(bash_file(home.path(), false), at(".bashrc"));
        assert_eq!(bash_file(home.path(), true), at(".bash_profile"));
        std::fs::write(at(".profile"), "").unwrap();
        assert_eq!(bash_file(home.path(), true), at(".profile"));
        std::fs::write(at(".bash_profile"), "").unwrap();
        assert_eq!(bash_file(home.path(), true), at(".bash_profile"));
    }

    #[test]
    fn a_folder_named_by_its_other_name_is_named() {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join(".channels/bin");
        std::fs::create_dir_all(&dir).unwrap();
        let env = Map::from_iter([("SHELL".to_string(), json!("/bin/zsh"))]);
        let p = profile(&env, home.path(), dir, "channels").unwrap();
        assert_eq!(p.line, "export PATH=\"$HOME/.channels/bin:$PATH\"");
        let old = "export PATH=\"$HOME/.kiwi/bin:$PATH\"";
        assert!(!p.named_in(old, home.path()), "another folder");
        std::os::unix::fs::symlink(".channels", home.path().join(".kiwi")).unwrap();
        assert!(p.named_in(old, home.path()), "the same folder");
        assert!(p.named_in("PATH=~/.channels/bin:$PATH", home.path()));
        assert!(!p.named_in("PATH=$HOME/bin:$PATH", home.path()));
    }

    #[test]
    fn only_a_line_that_runs_and_means_this_folder_names_it() {
        let home = tempfile::tempdir().unwrap();
        let env = Map::from_iter([("SHELL".to_string(), json!("/bin/zsh"))]);
        let dir = home.path().join(".kiwi/bin");
        let whole = dir.display().to_string();
        let p = profile(&env, home.path(), dir, "channels").unwrap();
        for line in [
            "path=(~/.kiwi/bin $path)",
            "export PATH=$PATH:$HOME/.kiwi/bin",
            "export PATH=\"${HOME}/.kiwi/bin/:$PATH\"",
            "\tfish_add_path '$HOME/.kiwi/bin'",
            &format!("PATH={whole}:$PATH"),
        ] {
            assert!(p.named_in(&format!("# x\n{line}\n"), home.path()), "{line}");
        }
        for line in [
            "# export PATH=\"$HOME/.kiwi/bin:$PATH\"",
            "  # ~/.kiwi/bin",
            "PATH=$HOME/.kiwi/bin-old:$PATH",
            "PATH=$HOME/.kiwi/bin/old:$PATH",
            "PATH=$HOME/.kiwi/binary:$PATH",
            &format!("PATH=/mnt{whole}:$PATH"),
        ] {
            assert!(!p.named_in(line, home.path()), "{line}");
        }
    }

    #[test]
    fn each_shell_finds_it_in_a_folder_with_special_characters() {
        use std::os::unix::fs::PermissionsExt;
        let outside = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        for (shell, script) in [
            ("bash", ". \"$1\"; command -v channels"),
            ("zsh", ". \"$1\"; command -v channels"),
            ("fish", "source $argv[2]; command -s channels"),
        ] {
            let there = std::process::Command::new(shell).arg("--version").output();
            if there.is_err() {
                eprintln!("{shell} isn't on this computer");
                continue;
            }
            for name in ["a$b", "a\"b", "a`b", "a\\b", "a 'b"] {
                for root in [outside.path(), home.path()] {
                    let dir = root.join(name).join("bin");
                    std::fs::create_dir_all(&dir).unwrap();
                    let bin = dir.join("channels");
                    std::fs::write(&bin, "#!/bin/sh\n").unwrap();
                    std::fs::set_permissions(&bin, PermissionsExt::from_mode(0o755)).unwrap();
                    let env = Map::from_iter([("SHELL".to_string(), json!(shell))]);
                    let p = profile(&env, home.path(), dir, "channels").unwrap();
                    let _ = std::fs::remove_file(&p.file);
                    p.add("").unwrap();
                    assert!(p.named_in(&p.text().unwrap(), home.path()), "{}", p.line);
                    let o = std::process::Command::new(shell)
                        .args(["-c", script, "_"])
                        .arg(&p.file)
                        .env("HOME", home.path())
                        .env_remove("XDG_CONFIG_HOME")
                        .env_remove("ZDOTDIR")
                        .output()
                        .unwrap();
                    let found = String::from_utf8_lossy(&o.stdout);
                    assert_eq!(
                        found.trim_end(),
                        bin.to_string_lossy(),
                        "{shell}: {}\n{}",
                        p.line,
                        String::from_utf8_lossy(&o.stderr)
                    );
                }
            }
        }
    }
}
