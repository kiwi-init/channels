//! `doctor` findings: the pure half of src/cli/doctor.ts. The findings are plain values, the
//! words are TS's, and the rules that pick a finding are here. The daemon's tools group reads
//! the PATH, the files and the binaries, and hands them to these functions.
//!
//! Every check of TS doctor.ts is here; the daemon reads the files and asks the relay.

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

/// The clock check (TS clockAgainst). `relay_now` is the relay's time in Unix milliseconds, as
/// it answered; `here` is this computer's time, measured around that answer.
pub fn clock(relay_now: Option<f64>, here: f64) -> Finding {
    const AFTER_SKEW_MS: f64 = 10_000.0;
    let Some(relay_now) = relay_now.filter(|n| n.is_finite()) else {
        return Finding::fix(
            "The relay doesn't say what time it is, so it takes no quiet-task marks.",
            "Update the relay.",
        );
    };
    let off = relay_now - here;
    let secs = format!("{:.1}", off.abs() / 1000.0);
    let side = if off > 0.0 { "behind" } else { "ahead of" };
    if off.abs() <= AFTER_SKEW_MS / 2.0 {
        return Finding::ok(format!("clock    {secs}s {side} the relay's"));
    }
    Finding::fix(
        format!(
            "This computer's clock is {secs}s {side} the relay's, and quiet-task marks are held when the two differ by more than {}s.",
            AFTER_SKEW_MS / 1000.0
        ),
        "Turn on network time on this computer (timedatectl set-ntp true, or its date and time settings), then run kiwi doctor again.",
    )
}

/// What this computer's key file says (TS checkPaired, after machine.ts's loadMachine).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Login {
    /// The key file exists but can't be read, and there is no good backup.
    Unreadable(String),
    /// Paired: a person's cert or device list is on the computer. `name` is the person's, when known.
    Device { name: Option<String>, label: String },
    /// No pairing: agents here ask to join and wait for the owner.
    NotPaired,
}

/// The login finding (TS checkPaired). Never a failure for a computer that isn't paired.
pub fn login(state: &Login) -> Finding {
    match state {
        Login::Unreadable(err) => {
            Finding::fix("This computer's key file can't be read.", err.clone())
        }
        Login::Device { name, label } => Finding::ok(format!(
            "login    one of {}'s devices ({label}): its agents get in on their own",
            name.as_deref().unwrap_or("your")
        )),
        Login::NotPaired => Finding::ok(
            "login    no: agents here ask to join and wait for the owner (kiwi login adds this computer to your devices)",
        ),
    }
}

pub const LIST_SPLIT: &str = "This computer got a devices list that does not continue the one it has, and kept its own. If you added or removed a device lately and this computer does not know it, run kiwi unpair here and pair it again. If not, there is nothing to do.";

#[cfg(test)]
mod login_tests {
    use super::*;

    #[test]
    fn login_findings_follow_ts_words() {
        assert_eq!(
            login(&Login::NotPaired),
            Finding::ok(
                "login    no: agents here ask to join and wait for the owner (kiwi login adds this computer to your devices)"
            )
        );
        assert_eq!(
            login(&Login::Device {
                name: Some("Ana".into()),
                label: "laptop".into()
            }),
            Finding::ok("login    one of Ana's devices (laptop): its agents get in on their own")
        );
        assert_eq!(
            login(&Login::Device {
                name: None,
                label: "laptop".into()
            }),
            Finding::ok("login    one of your's devices (laptop): its agents get in on their own")
        );
        assert!(matches!(
            login(&Login::Unreadable("x".into())),
            Finding::Fix { .. }
        ));
    }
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

#[cfg(test)]
mod clock_tests {
    use super::*;

    #[test]
    fn clock_within_half_the_skew_is_ok_and_reports_the_side() {
        assert_eq!(
            clock(Some(1_000_000.0), 1_000_000.0),
            Finding::ok("clock    0.0s ahead of the relay's")
        );
        assert_eq!(
            clock(Some(1_002_500.0), 1_000_000.0),
            Finding::ok("clock    2.5s behind the relay's")
        );
    }

    #[test]
    fn clock_far_off_is_a_fix_and_a_missing_time_is_too() {
        assert!(matches!(
            clock(Some(1_030_000.0), 1_000_000.0),
            Finding::Fix { .. }
        ));
        assert!(matches!(clock(None, 1.0), Finding::Fix { .. }));
    }
}
