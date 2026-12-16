//! `doctor` findings: the pure half of src/cli/doctor.ts. The findings are plain values, the
//! words are TS's, and the rules that pick a finding are here. The daemon's tools group reads
//! the PATH, the files and the binaries, and hands them to these functions.
//!
//! Not ported yet (in TS doctor.ts): the relay check (DNS, /v1/config and the clock against it),
//! the login check (the machine key file), and `doctor --fix`.

use serde_json::{Value, json};

/// One check: `Ok` with what it found, or `Fix` with the plain fix for a problem.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Finding {
    Ok { what: String },
    Fix { what: String, how: String },
}

impl Finding {
    pub fn ok(what: impl Into<String>) -> Self {
        Finding::Ok { what: what.into() }
    }

    pub fn fix(what: impl Into<String>, how: impl Into<String>) -> Self {
        Finding::Fix {
            what: what.into(),
            how: how.into(),
        }
    }

    fn is_ok(&self) -> bool {
        matches!(self, Finding::Ok { .. })
    }
}

/// The text the command prints (TS printFindings): `ok   …`, or `fix  …` with the fix indented under it.
pub fn render(findings: &[Finding]) -> String {
    let mut lines = Vec::new();
    for f in findings {
        match f {
            Finding::Ok { what } => lines.push(format!("ok   {what}")),
            Finding::Fix { what, how } => {
                lines.push(format!("fix  {what}"));
                lines.push(format!("     {how}"));
            }
        }
    }
    lines.join("\n")
}

/// `--json`: `{"findings": [...]}`, each `{ok, what}` or `{ok, what, how}` as TS writes them.
pub fn to_json(findings: &[Finding]) -> Value {
    let items: Vec<Value> = findings
        .iter()
        .map(|f| match f {
            Finding::Ok { what } => json!({ "ok": true, "what": what }),
            Finding::Fix { what, how } => json!({ "ok": false, "what": what, "how": how }),
        })
        .collect();
    json!({ "findings": items })
}

/// TS doctor's exit code: 1 when anything needs fixing, else 0.
pub fn exit_code(findings: &[Finding]) -> i32 {
    if findings.iter().all(Finding::is_ok) {
        0
    } else {
        1
    }
}

/// A runnable `kiwi` on PATH: where it is, and where it really is (symlinks followed).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PathBin {
    pub path: String,
    pub real: String,
}

/// `~/…` for a path under home, as TS tilde() writes it.
pub fn tilde(p: &str, home: &str) -> String {
    if p == home {
        return "~".to_string();
    }
    match p.strip_prefix(home) {
        Some(rest) if rest.starts_with('/') => format!("~{rest}"),
        _ => p.to_string(),
    }
}

/// TS checkShadowed: an older kiwi ahead of Homebrew's on PATH, so a shell runs the old one.
/// `old` and `brew` are what each one prints for `kiwi version`, when it prints one.
/// `profiles` are the marked PATH profile files (already tilded by the caller or not; they are
/// tilded here). None when there is no Homebrew kiwi, or it is already first.
pub fn shadowed(
    bins: &[PathBin],
    home: &str,
    old: Option<&str>,
    brew: Option<&str>,
    profiles: &[String],
) -> Option<Finding> {
    let brew_at = bins.iter().position(|b| b.real.contains("/Cellar/kiwi/"))?;
    if brew_at == 0 {
        return None;
    }
    let first = bins.first()?;
    let shown = tilde(&first.path, home);
    let lines: Vec<String> = profiles.iter().map(|f| tilde(f, home)).collect();
    let old_part = old.map(|v| format!(" ({v})")).unwrap_or_default();
    let brew_part = brew.map(|v| format!(" ({v})")).unwrap_or_default();
    let remove_profiles = if lines.is_empty() {
        String::new()
    } else {
        format!(
            ", and delete the marked PATH lines in {} (each \"# Added by …\" line and the export under it)",
            lines.join(", ")
        )
    };
    Some(Finding::fix(
        format!(
            "{shown}{old_part} comes before Homebrew's kiwi{brew_part} on PATH, so a shell runs the old one."
        ),
        format!(
            "Remove it: rm {shown}{remove_profiles}, then open a new terminal. Your keys and seats in ~/.kiwi stay as they are."
        ),
    ))
}

/// The `ok` line for the hooks, or the fix, from the state of Claude Code's hooks (already
/// read by the caller). `settings_unreadable` is true when settings.json could not be parsed.
pub fn hooks(
    claude_dir_exists: bool,
    settings_unreadable: bool,
    installed: bool,
    config_off: bool,
) -> Finding {
    if !claude_dir_exists {
        return Finding::ok("hooks    Claude Code is not installed here");
    }
    if settings_unreadable {
        return Finding::fix(
            "Claude Code's settings.json could not be read.",
            "Fix ~/.claude/settings.json, then run kiwi hooks install.",
        );
    }
    if installed {
        return Finding::ok("hooks    Claude Code hooks are installed");
    }
    if config_off {
        return Finding::ok("hooks    skipped at setup (kiwi hooks install adds them)");
    }
    Finding::fix(
        "Claude Code hooks are not installed.",
        "Run kiwi hooks install.",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bin(path: &str, real: &str) -> PathBin {
        PathBin {
            path: path.into(),
            real: real.into(),
        }
    }

    #[test]
    fn renders_ok_and_fix_lines_like_ts() {
        let f = vec![
            Finding::ok("version  1.0.0"),
            Finding::fix("x is wrong.", "Do y."),
        ];
        assert_eq!(
            render(&f),
            "ok   version  1.0.0\nfix  x is wrong.\n     Do y."
        );
        assert_eq!(exit_code(&f), 1);
        assert_eq!(exit_code(&f[..1]), 0);
    }

    #[test]
    fn json_is_findings_with_ok_what_and_how() {
        let v = to_json(&[Finding::ok("a"), Finding::fix("b", "c")]);
        assert_eq!(
            v,
            json!({"findings": [{"ok": true, "what": "a"}, {"ok": false, "what": "b", "how": "c"}]})
        );
    }

    #[test]
    fn shadowed_only_when_brew_is_not_first() {
        let home = "/home/u";
        let none = vec![bin("/home/u/.kiwi/bin/kiwi", "/home/u/.kiwi/bin/kiwi")];
        assert_eq!(shadowed(&none, home, None, None, &[]), None);
        let brew_first = vec![bin(
            "/opt/homebrew/Cellar/kiwi/1/bin/kiwi",
            "/opt/homebrew/Cellar/kiwi/1/bin/kiwi",
        )];
        assert_eq!(shadowed(&brew_first, home, None, None, &[]), None);
    }

    #[test]
    fn shadowed_names_the_old_kiwi_and_the_profiles() {
        let home = "/home/u";
        let bins = vec![
            bin("/home/u/.kiwi/bin/kiwi", "/home/u/.kiwi/bin/kiwi"),
            bin(
                "/opt/homebrew/bin/kiwi",
                "/opt/homebrew/Cellar/kiwi/2/bin/kiwi",
            ),
        ];
        let got = shadowed(
            &bins,
            home,
            Some("1.0.0"),
            Some("2.0.0"),
            &["/home/u/.zshrc".to_string()],
        )
        .unwrap();
        assert_eq!(
            got,
            Finding::fix(
                "~/.kiwi/bin/kiwi (1.0.0) comes before Homebrew's kiwi (2.0.0) on PATH, so a shell runs the old one.",
                "Remove it: rm ~/.kiwi/bin/kiwi, and delete the marked PATH lines in ~/.zshrc (each \"# Added by …\" line and the export under it), then open a new terminal. Your keys and seats in ~/.kiwi stay as they are.",
            )
        );
    }

    #[test]
    fn hooks_findings_follow_ts_order() {
        assert_eq!(
            hooks(false, false, false, false),
            Finding::ok("hooks    Claude Code is not installed here")
        );
        assert!(matches!(
            hooks(true, true, false, false),
            Finding::Fix { .. }
        ));
        assert_eq!(
            hooks(true, false, true, false),
            Finding::ok("hooks    Claude Code hooks are installed")
        );
        assert_eq!(
            hooks(true, false, false, true),
            Finding::ok("hooks    skipped at setup (kiwi hooks install adds them)")
        );
        assert!(matches!(
            hooks(true, false, false, false),
            Finding::Fix { .. }
        ));
    }
}
