//! Port of src/up/launch-record.ts (the reading side): how a Claude seat was launched, and
//! whether `up` can launch it the same way. Recording a launch lives in the daemon's hooks.

use super::Record;
use serde_json::Value;
use std::collections::HashSet;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LaunchView {
    Unrecorded {
        launcher: Option<Vec<String>>,
    },
    Ready {
        args: Vec<String>,
        launcher: Option<Vec<String>>,
        vars: Vec<String>,
        checked: bool,
    },
    NeedsLauncher {
        vars: Vec<String>,
    },
    NotReplayable {
        flags: Vec<String>,
    },
}

/// A launch record as config.json keeps it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Launch {
    Replayable {
        args: Vec<String>,
        env: Vec<String>,
    },
    NotReplayable {
        flags: Vec<String>,
        env: Vec<String>,
    },
}

const AMBIENT_NAMES: &[&str] = &[
    "_",
    "PWD",
    "OLDPWD",
    "SHLVL",
    "TERM",
    "COLORTERM",
    "COLUMNS",
    "LINES",
    "TMUX",
    "TMUX_PANE",
    "STY",
    "WINDOW",
    "WINDOWID",
    "VTE_VERSION",
    "CLAUDECODE",
    "CLAUDE_PID",
    "CLAUDE_PROJECT_DIR",
    "CLAUDE_ENV_FILE",
    "NO_COLOR",
    "FORCE_COLOR",
    "AI_AGENT",
    "COREPACK_ENABLE_AUTO_PIN",
    "NoDefaultCurrentDirectoryInExePath",
    "OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE",
    "INVOCATION_ID",
    "JOURNAL_STREAM",
    "MANAGERPID",
    "MANAGERPIDFDID",
    "MEMORY_PRESSURE_WATCH",
    "MEMORY_PRESSURE_WRITE",
    "NOTIFY_SOCKET",
    "LISTEN_PID",
    "LISTEN_FDS",
    "LISTEN_FDNAMES",
    "DBUS_SESSION_BUS_ADDRESS",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XAUTHORITY",
    "DESKTOP_SESSION",
    "SESSION_MANAGER",
];

const AMBIENT_PREFIXES: &[&str] = &[
    "TERM_",
    "KIWI_",
    "CLAUDE_CODE_",
    "SSH_",
    "SYSTEMD_",
    "XDG_",
    "KDE_",
    "GNOME_",
    "GTK_",
    "QT_",
    "KONSOLE_",
    "KITTY_",
    "WEZTERM_",
    "ALACRITTY_",
    "ITERM_",
    "GHOSTTY_",
    "LC_",
];

fn is_ambient(name: &str) -> bool {
    AMBIENT_NAMES.contains(&name) || AMBIENT_PREFIXES.iter().any(|p| name.starts_with(p))
}

/// `/^[A-Za-z_][A-Za-z0-9_]*$/`
pub fn env_name(s: &str) -> bool {
    let mut b = s.bytes();
    matches!(b.next(), Some(c) if c.is_ascii_alphabetic() || c == b'_')
        && b.all(|c| c.is_ascii_alphanumeric() || c == b'_')
}

/// `/^[\w@%+=:,./-]+$/`: a word that needs no quoting.
pub fn plain_word(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_@%+=:,./-".contains(&c))
}

fn strings(v: Option<&Value>) -> Option<Vec<String>> {
    v?.as_array()?
        .iter()
        .map(|s| s.as_str().map(str::to_string))
        .collect()
}

/// `readLaunch`.
pub fn read_launch(x: &Value) -> Option<Launch> {
    let o = x.as_object()?;
    if !o.contains_key("kind") || !o.contains_key("env") {
        return None;
    }
    let env = strings(o.get("env"))?;
    if !env.iter().all(|n| env_name(n)) {
        return None;
    }
    match o.get("kind").and_then(Value::as_str) {
        Some("replayable") if o.contains_key("args") => Some(Launch::Replayable {
            args: strings(o.get("args"))?,
            env,
        }),
        Some("not-replayable") if o.contains_key("flags") => Some(Launch::NotReplayable {
            flags: strings(o.get("flags"))?,
            env,
        }),
        _ => None,
    }
}

/// `launcherWords`: a launcher as plain words, or None.
pub fn launcher_words(text: &str) -> Option<Vec<String>> {
    let words: Vec<String> = crate::js::words(text).map(str::to_string).collect();
    (!words.is_empty() && words.iter().all(|w| plain_word(w))).then_some(words)
}

fn launcher_of(b: &Record) -> Option<Vec<String>> {
    b.get("launcher")
        .and_then(Value::as_str)
        .and_then(launcher_words)
}

/// `addedNames`: variables the launch had that the login shell doesn't set.
pub fn added_names(env: &[String], baseline: &HashSet<String>) -> Vec<String> {
    env.iter()
        .filter(|n| !baseline.contains(*n) && !is_ambient(n))
        .cloned()
        .collect()
}

/// `launchView`.
pub fn launch_view(b: &Record, baseline: Option<&HashSet<String>>) -> LaunchView {
    let launcher = launcher_of(b);
    let Some(launch) = b.get("launch").and_then(read_launch) else {
        return LaunchView::Unrecorded { launcher };
    };
    match launch {
        Launch::NotReplayable { flags, .. } => LaunchView::NotReplayable { flags },
        Launch::Replayable { args, env } => {
            let vars = baseline.map(|bl| added_names(&env, bl)).unwrap_or_default();
            if !vars.is_empty() && launcher.is_none() {
                return LaunchView::NeedsLauncher { vars };
            }
            LaunchView::Ready {
                args,
                launcher,
                vars,
                checked: baseline.is_some(),
            }
        }
    }
}

/// `missingNames`.
pub fn missing_names(wanted: &[String], now: &[String]) -> Vec<String> {
    let have: HashSet<&String> = now.iter().collect();
    wanted
        .iter()
        .filter(|n| !have.contains(n))
        .cloned()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn rec(v: Value) -> Record {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn launch_views() {
        let base: HashSet<String> = ["PATH".to_string(), "HOME".to_string()].into();
        let b = rec(
            json!({"launch": {"kind": "replayable", "args": ["--model", "opus"], "env": ["PATH", "ANTHROPIC_BASE_URL", "TERM", "KIWI_X"]}}),
        );
        assert_eq!(
            launch_view(&b, Some(&base)),
            LaunchView::NeedsLauncher {
                vars: vec!["ANTHROPIC_BASE_URL".into()]
            }
        );
        let mut with = b.clone();
        with.insert("launcher".into(), json!("  myclaude --fast "));
        assert_eq!(
            launch_view(&with, Some(&base)),
            LaunchView::Ready {
                args: vec!["--model".into(), "opus".into()],
                launcher: Some(vec!["myclaude".into(), "--fast".into()]),
                vars: vec!["ANTHROPIC_BASE_URL".into()],
                checked: true
            }
        );
        assert_eq!(
            launch_view(&b, None),
            LaunchView::Ready {
                args: vec!["--model".into(), "opus".into()],
                launcher: None,
                vars: vec![],
                checked: false
            }
        );
        let nr =
            rec(json!({"launch": {"kind": "not-replayable", "flags": ["--weird"], "env": []}}));
        assert_eq!(
            launch_view(&nr, None),
            LaunchView::NotReplayable {
                flags: vec!["--weird".into()]
            }
        );
        let bad = rec(
            json!({"launch": {"kind": "replayable", "args": [], "env": ["1x"]}, "launcher": "a;b"}),
        );
        assert_eq!(
            launch_view(&bad, None),
            LaunchView::Unrecorded { launcher: None }
        );
        assert_eq!(launcher_words("   "), None);
        assert_eq!(
            missing_names(&["A".into(), "B".into()], &["B".into()]),
            vec!["A".to_string()]
        );
    }
}
