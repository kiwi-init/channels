//! Port of the pure parts of `src/loop/{claude,codex,gemini,grok,mimo,kimi,zcode}.ts` and
//! `tmuxPastesFlag` / `tmuxVersion` in `src/loop/kimi.ts`: the argv each harness starts with,
//! the permission mode flags, and the tmux version rule. No I/O.
//!
//! The file reads that TS does for MiMoCode (`mimoChosenModel`) stay out of this module: the
//! caller passes the resolved model, so `mimo_argv` takes `model: Option<&str>` and the caller
//! supplies the chosen model when the flag was not given.

/// Port of `Permission` in `packages/core/src/launch-options.ts`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Permission {
    Default,
    AcceptEdits,
    Plan,
    Bypass,
}

impl Permission {
    /// The TS spelling of the value (`accept-edits`, ...).
    pub fn as_str(self) -> &'static str {
        match self {
            Permission::Default => "default",
            Permission::AcceptEdits => "accept-edits",
            Permission::Plan => "plan",
            Permission::Bypass => "bypass",
        }
    }

    /// Parses the TS spelling. Unknown values are `None`.
    pub fn parse(s: &str) -> Option<Permission> {
        match s {
            "default" => Some(Permission::Default),
            "accept-edits" => Some(Permission::AcceptEdits),
            "plan" => Some(Permission::Plan),
            "bypass" => Some(Permission::Bypass),
            _ => None,
        }
    }
}

/// The 1M context window that Claude Code takes as a `[1m]` model suffix.
const CLAUDE_1M: i64 = 1_000_000;

/// JavaScript truthiness for an optional string: present and not empty.
fn truthy(s: Option<&str>) -> Option<&str> {
    s.filter(|s| !s.is_empty())
}

/// `claudeMode`: the `--permission-mode` value, or `None` for the default.
pub fn claude_mode(permission: Option<Permission>) -> Option<&'static str> {
    match permission? {
        Permission::Default => None,
        Permission::AcceptEdits => Some("acceptEdits"),
        Permission::Plan => Some("plan"),
        Permission::Bypass => Some("bypassPermissions"),
    }
}

/// Inputs of `claudeArgv`.
#[derive(Clone, Debug, Default)]
pub struct ClaudeStart<'a> {
    pub bin: &'a str,
    pub model: Option<&'a str>,
    pub effort: Option<&'a str>,
    pub permission: Option<Permission>,
    pub context: Option<i64>,
    pub tools: Option<&'a str>,
    pub resume: Option<&'a str>,
    pub prompt: &'a str,
}

/// `claudeArgv`. The prompt follows `--` so a prompt that starts with `-` is not a flag.
pub fn claude_argv(s: &ClaudeStart) -> Vec<String> {
    let id = match (truthy(s.model), s.context) {
        (Some(m), Some(CLAUDE_1M)) => Some(format!("{m}[1m]")),
        (m, _) => m.map(str::to_string),
    };
    let mut out = vec![s.bin.to_string()];
    if let Some(r) = truthy(s.resume) {
        out.extend(["--resume".into(), r.into()]);
    }
    if let Some(id) = id {
        out.extend(["--model".into(), id]);
    }
    if let Some(e) = truthy(s.effort) {
        out.extend(["--effort".into(), e.into()]);
    }
    if let Some(mode) = claude_mode(s.permission) {
        out.extend(["--permission-mode".into(), mode.into()]);
    }
    if let Some(t) = truthy(s.tools) {
        out.extend(["--allowedTools".into(), t.into()]);
    }
    out.push("--".into());
    out.push(s.prompt.to_string());
    out
}

/// Inputs of `codexArgv`.
#[derive(Clone, Debug, Default)]
pub struct CodexStart<'a> {
    pub bin: &'a str,
    pub model: Option<&'a str>,
    pub effort: Option<&'a str>,
    pub permission: Option<Permission>,
    pub context: Option<i64>,
    pub prompt: &'a str,
}

/// The codex sandbox flags per permission (`CODEX_PERMISSIONS`).
fn codex_permission_flags(p: Permission) -> &'static [&'static str] {
    match p {
        Permission::Default => &[],
        Permission::AcceptEdits => &[
            "--sandbox",
            "workspace-write",
            "--ask-for-approval",
            "on-request",
        ],
        Permission::Plan => &["--sandbox", "read-only", "--ask-for-approval", "on-request"],
        Permission::Bypass => &["--dangerously-bypass-approvals-and-sandbox"],
    }
}

/// `codexArgv`.
pub fn codex_argv(s: &CodexStart) -> Vec<String> {
    let mut out = vec![s.bin.to_string()];
    if let Some(m) = truthy(s.model) {
        out.extend(["-m".into(), m.into()]);
    }
    if let Some(e) = truthy(s.effort) {
        out.extend(["-c".into(), format!("model_reasoning_effort=\"{e}\"")]);
    }
    if let Some(c) = s.context.filter(|c| *c != 0) {
        out.extend(["-c".into(), format!("model_context_window={c}")]);
    }
    if let Some(p) = s.permission {
        out.extend(codex_permission_flags(p).iter().map(|f| f.to_string()));
    }
    out.push("--".into());
    out.push(s.prompt.to_string());
    out
}

/// `geminiArgv`: `bin [-m model] -i prompt`.
pub fn gemini_argv(bin: &str, model: Option<&str>, prompt: &str) -> Vec<String> {
    let mut out = vec![bin.to_string()];
    if let Some(m) = truthy(model) {
        out.extend(["-m".into(), m.into()]);
    }
    out.extend(["-i".into(), prompt.into()]);
    out
}

/// Inputs of `grokArgv`.
#[derive(Clone, Debug, Default)]
pub struct GrokStart<'a> {
    pub bin: &'a str,
    pub model: Option<&'a str>,
    pub effort: Option<&'a str>,
    pub permission: Option<Permission>,
    pub prompt: &'a str,
}

/// `grokArgv`.
pub fn grok_argv(s: &GrokStart) -> Vec<String> {
    let mut out = vec![s.bin.to_string()];
    if let Some(m) = truthy(s.model) {
        out.extend(["-m".into(), m.into()]);
    }
    if let Some(e) = truthy(s.effort) {
        out.extend(["--reasoning-effort".into(), e.into()]);
    }
    if let Some(mode) = claude_mode(s.permission) {
        out.extend(["--permission-mode".into(), mode.into()]);
    }
    out.push("--".into());
    out.push(s.prompt.to_string());
    out
}

/// `mimoArgv`. `model` is the flag value, or the model MiMoCode chose itself, which the caller
/// reads from its state file; `None` leaves the choice to MiMoCode.
pub fn mimo_argv(
    bin: &str,
    model: Option<&str>,
    permission: Option<Permission>,
    prompt: &str,
) -> Vec<String> {
    let mut out = vec![bin.to_string()];
    if let Some(m) = truthy(model) {
        out.extend(["-m".into(), m.into()]);
    }
    let flags: &[&str] = match permission {
        None | Some(Permission::Default) | Some(Permission::AcceptEdits) => &[],
        Some(Permission::Plan) => &["--agent", "plan"],
        Some(Permission::Bypass) => &["--dangerously-skip-permissions"],
    };
    out.extend(flags.iter().map(|f| f.to_string()));
    out.extend(["--prompt".into(), prompt.into()]);
    out
}

/// `kimiArgv`. The model and mode come from the caller; kimi takes its prompt on the screen.
pub fn kimi_argv(bin: &str, model: Option<&str>, permission: Option<Permission>) -> Vec<String> {
    let mode = match permission {
        None | Some(Permission::Default) => None,
        Some(Permission::AcceptEdits) => Some("--yolo"),
        Some(Permission::Plan) => Some("--plan"),
        Some(Permission::Bypass) => Some("--auto"),
    };
    let mut out = vec![bin.to_string()];
    if let Some(m) = truthy(model) {
        out.extend(["-m".into(), m.into()]);
    }
    if let Some(m) = mode {
        out.push(m.into());
    }
    out
}

/// `zcodeArgv`: ZCode starts with no arguments.
pub fn zcode_argv(bin: &str) -> Vec<String> {
    vec![bin.to_string()]
}

/// `tmuxPastesFlag`: tmux 3.7 or later can check bracketed paste. A version with no `N.M` in it
/// passes only if it names `master`. Port of the TS regex `(\d+)\.(\d+)`, first match.
pub fn tmux_pastes_flag(version: &str) -> bool {
    match first_version(version) {
        None => version
            .split(|c: char| !c.is_ascii_alphanumeric())
            .any(|w| w == "master"),
        Some((major, minor)) => major > 3 || (major == 3 && minor >= 7),
    }
}

/// The first `digits.digits` in `text`, as the TS regex finds it.
fn first_version(text: &str) -> Option<(u64, u64)> {
    let b = text.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if !b[i].is_ascii_digit() {
            i += 1;
            continue;
        }
        let start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        // A digit run that is not followed by `.digits` cannot start a match, and nor can any
        // shorter run inside it, so the scan moves on past the whole run.
        if i < b.len() && b[i] == b'.' && i + 1 < b.len() && b[i + 1].is_ascii_digit() {
            let major = parse_saturating(&text[start..i]);
            let minor_start = i + 1;
            let mut j = minor_start;
            while j < b.len() && b[j].is_ascii_digit() {
                j += 1;
            }
            return Some((major, parse_saturating(&text[minor_start..j])));
        }
    }
    None
}

fn parse_saturating(digits: &str) -> u64 {
    digits.parse::<u64>().unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_argv_builds_flags_in_order() {
        let s = ClaudeStart {
            bin: "/bin/claude",
            model: Some("opus"),
            effort: Some("high"),
            prompt: "-go",
            ..Default::default()
        };
        assert_eq!(
            claude_argv(&s),
            [
                "/bin/claude",
                "--model",
                "opus",
                "--effort",
                "high",
                "--",
                "-go"
            ]
        );
        let s = ClaudeStart {
            bin: "claude",
            prompt: "go",
            ..Default::default()
        };
        assert_eq!(claude_argv(&s), ["claude", "--", "go"]);
    }

    #[test]
    fn claude_1m_context_is_a_model_suffix() {
        let s = ClaudeStart {
            bin: "claude",
            model: Some("opus"),
            context: Some(CLAUDE_1M),
            prompt: "go",
            ..Default::default()
        };
        assert_eq!(
            claude_argv(&s),
            ["claude", "--model", "opus[1m]", "--", "go"]
        );
        let s = ClaudeStart {
            bin: "claude",
            model: Some("opus"),
            context: Some(200_000),
            prompt: "go",
            ..Default::default()
        };
        assert_eq!(claude_argv(&s), ["claude", "--model", "opus", "--", "go"]);
    }

    #[test]
    fn claude_resume_tools_and_mode() {
        let s = ClaudeStart {
            bin: "claude",
            resume: Some("abc"),
            tools: Some("Bash"),
            permission: Some(Permission::Bypass),
            prompt: "go",
            ..Default::default()
        };
        assert_eq!(
            claude_argv(&s),
            [
                "claude",
                "--resume",
                "abc",
                "--permission-mode",
                "bypassPermissions",
                "--allowedTools",
                "Bash",
                "--",
                "go"
            ]
        );
    }

    #[test]
    fn codex_argv_flags() {
        let s = CodexStart {
            bin: "codex",
            model: Some("gpt-6-astra"),
            effort: Some("high"),
            prompt: "go",
            ..Default::default()
        };
        assert_eq!(
            codex_argv(&s),
            [
                "codex",
                "-m",
                "gpt-6-astra",
                "-c",
                "model_reasoning_effort=\"high\"",
                "--",
                "go"
            ]
        );
        let s = CodexStart {
            bin: "codex",
            prompt: "go",
            ..Default::default()
        };
        assert_eq!(codex_argv(&s), ["codex", "--", "go"]);
        let s = CodexStart {
            bin: "codex",
            permission: Some(Permission::Plan),
            context: Some(8000),
            prompt: "go",
            ..Default::default()
        };
        assert_eq!(
            codex_argv(&s),
            [
                "codex",
                "-c",
                "model_context_window=8000",
                "--sandbox",
                "read-only",
                "--ask-for-approval",
                "on-request",
                "--",
                "go"
            ]
        );
    }

    #[test]
    fn gemini_grok_mimo_kimi_zcode_argv() {
        assert_eq!(
            gemini_argv("gemini", Some("gemini-3.1-pro"), "do T7"),
            ["gemini", "-m", "gemini-3.1-pro", "-i", "do T7"]
        );
        assert_eq!(
            gemini_argv("gemini", None, "do T7"),
            ["gemini", "-i", "do T7"]
        );

        let g = GrokStart {
            bin: "grok",
            model: Some("grok-4.7"),
            effort: Some("high"),
            prompt: "go",
            ..Default::default()
        };
        assert_eq!(
            grok_argv(&g),
            [
                "grok",
                "-m",
                "grok-4.7",
                "--reasoning-effort",
                "high",
                "--",
                "go"
            ]
        );
        let g = GrokStart {
            bin: "grok",
            prompt: "go",
            ..Default::default()
        };
        assert_eq!(grok_argv(&g), ["grok", "--", "go"]);

        assert_eq!(
            mimo_argv("mimo", Some("xiaomi/x"), None, "go"),
            ["mimo", "-m", "xiaomi/x", "--prompt", "go"]
        );
        assert_eq!(
            mimo_argv("mimo", None, None, "go"),
            ["mimo", "--prompt", "go"]
        );
        assert_eq!(
            mimo_argv("mimo", None, Some(Permission::Plan), "go"),
            ["mimo", "--agent", "plan", "--prompt", "go"]
        );

        assert_eq!(
            kimi_argv("kimi", Some("kimi-code/k3"), None),
            ["kimi", "-m", "kimi-code/k3"]
        );
        assert_eq!(kimi_argv("kimi", None, None), ["kimi"]);
        assert_eq!(
            kimi_argv("kimi", None, Some(Permission::Bypass)),
            ["kimi", "--auto"]
        );

        assert_eq!(zcode_argv("zcode-cli"), ["zcode-cli"]);
    }

    #[test]
    fn tmux_pastes_flag_from_tmux_3_7() {
        assert!(!tmux_pastes_flag("3.6a"));
        assert!(!tmux_pastes_flag("tmux 3.4"));
        assert!(tmux_pastes_flag("3.7"));
        assert!(tmux_pastes_flag("tmux 3.8"));
        assert!(tmux_pastes_flag("next-4.0"));
        assert!(tmux_pastes_flag("master"));
        assert!(!tmux_pastes_flag(""));
    }

    #[test]
    fn permission_round_trips() {
        for p in [
            Permission::Default,
            Permission::AcceptEdits,
            Permission::Plan,
            Permission::Bypass,
        ] {
            assert_eq!(Permission::parse(p.as_str()), Some(p));
        }
        assert_eq!(Permission::parse("yolo"), None);
    }
}
