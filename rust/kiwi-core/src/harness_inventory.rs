//! Port of the pure parts of src/harness-inventory.ts and packages/core/src/harnesses.ts: which
//! binary counts as a harness, what its version text says, and how the rows read as text.
//! Probing the disk (PATH lookup, running `--version`) stays in kiwi-daemon's ops group.

use crate::versions::compare_versions;
use crate::wake::{
    WakeExtensions, WakeHarness, WakePath, WakeRecord, WakeVia, via_of, wake_path, wake_words,
};
use std::cmp::Ordering;

/// `KNOWN_HARNESSES`, in TypeScript's order.
pub const KNOWN_HARNESSES: [&str; 11] = [
    "claude", "codex", "gemini", "cursor", "grok", "opencode", "kimi", "mimo", "pi", "agy", "mcode",
];

/// `REWAKE_SINCE`: the first Claude Code version Kiwi can wake through hooks.
pub const REWAKE_SINCE: [u32; 3] = [2, 1, 296];

/// One program name a harness may be found under. `vouch` must appear in the real path or the
/// version text; `not` must not (case-insensitive), and needs version text to pass.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Binary {
    pub bin: &'static str,
    pub vouch: Option<&'static str>,
    pub not: Option<&'static str>,
}

/// `BINARIES` in harness-inventory.ts. The Kimi home check there is left out: it needs the
/// kimi-server module, and the program name check decides in every case that matters here.
pub fn binaries(harness: &str) -> &'static [Binary] {
    match harness {
        "claude" => &[Binary {
            bin: "claude",
            vouch: None,
            not: None,
        }],
        "codex" => &[Binary {
            bin: "codex",
            vouch: None,
            not: None,
        }],
        "gemini" => &[Binary {
            bin: "gemini",
            vouch: None,
            not: None,
        }],
        "cursor" => &[
            Binary {
                bin: "cursor-agent",
                vouch: None,
                not: None,
            },
            Binary {
                bin: "agent",
                vouch: Some("cursor-agent"),
                not: Some("grok"),
            },
        ],
        "grok" => &[Binary {
            bin: "grok",
            vouch: None,
            not: None,
        }],
        "opencode" => &[Binary {
            bin: "opencode",
            vouch: None,
            not: None,
        }],
        "kimi" => &[
            Binary {
                bin: "kimi",
                vouch: Some("kimi-code"),
                not: None,
            },
            Binary {
                bin: "kimi-code",
                vouch: None,
                not: None,
            },
        ],
        "mimo" => &[Binary {
            bin: "mimo",
            vouch: None,
            not: None,
        }],
        "pi" => &[Binary {
            bin: "pi",
            vouch: Some("pi-coding-agent"),
            not: None,
        }],
        "agy" => &[Binary {
            bin: "agy",
            vouch: None,
            not: None,
        }],
        "mcode" => &[Binary {
            bin: "mcode",
            vouch: None,
            not: None,
        }],
        _ => &[],
    }
}

/// `BARE_VERSION`: a version and nothing else on the first line.
fn is_bare_version(line: &str) -> bool {
    let s = line.trim();
    let s = s.strip_prefix('v').unwrap_or(s);
    let (core, pre) = match s.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (s, None),
    };
    let parts: Vec<&str> = core.split('.').collect();
    if parts.len() != 3
        || parts
            .iter()
            .any(|p| p.is_empty() || !p.bytes().all(|c| c.is_ascii_digit()))
    {
        return false;
    }
    match pre {
        None => true,
        Some(p) => !p.is_empty() && p.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'.'),
    }
}

/// `vouched`: whether a binary found at `real` with `text` from `--version` is the harness.
pub fn vouched(binary: &Binary, real: &str, text: Option<&str>) -> bool {
    if binary.vouch.is_none() && binary.not.is_none() {
        return true;
    }
    if let Some(not) = binary.not {
        let not = not.to_ascii_lowercase();
        match text {
            None => return false,
            Some(t) => {
                if format!("{real}\n{t}").to_ascii_lowercase().contains(&not) {
                    return false;
                }
            }
        }
    }
    let Some(vouch) = binary.vouch else {
        return true;
    };
    if real.contains(vouch) {
        return true;
    }
    let first = text.and_then(|t| t.split('\n').next()).unwrap_or("");
    is_bare_version(first)
}

/// `versionIn`: the first version-looking run in a program's output, `\d+\.\d+(\.\d+)?` with an
/// optional `-prerelease`.
pub fn version_in(text: &str) -> Option<String> {
    let b = text.as_bytes();
    let n = b.len();
    for start in 0..n {
        if !b[start].is_ascii_digit() || (start > 0 && b[start - 1].is_ascii_digit()) {
            continue;
        }
        let mut i = start;
        let mut groups = 0;
        loop {
            let s = i;
            while i < n && b[i].is_ascii_digit() {
                i += 1;
            }
            if i == s {
                break;
            }
            groups += 1;
            if groups < 3 && i + 1 < n && b[i] == b'.' && b[i + 1].is_ascii_digit() {
                i += 1;
                continue;
            }
            break;
        }
        if groups < 2 {
            continue;
        }
        if i + 1 < n && b[i] == b'-' {
            let mut j = i + 1;
            while j < n && (b[j].is_ascii_alphanumeric() || b[j] == b'.') {
                j += 1;
            }
            if j > i + 1 {
                i = j;
            }
        }
        return Some(text[start..i].to_string());
    }
    None
}

/// One row of the `harnesses` verb (`HarnessRow` in packages/core/src/harnesses.ts).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Row {
    pub harness: &'static str,
    pub path: Option<String>,
    pub version: Option<String>,
    pub wake: Option<WakeVia>,
    pub why: Option<String>,
}

/// `wakeOf`: how Kiwi can wake this harness at the version it has. Claude Code older than
/// `REWAKE_SINCE` can't be woken; anything else is asked of `wake_path` for a new session.
pub fn wake_of(harness: &str, version: Option<&str>) -> (Option<WakeVia>, Option<String>) {
    if harness == "claude" {
        if let Some(v) = version {
            let since = REWAKE_SINCE.map(|n| n.to_string()).join(".");
            if compare_versions(v, &since) == Ordering::Less {
                return (
                    None,
                    Some(format!(
                        "Claude Code {v} is older than {since}, the first Kiwi can wake"
                    )),
                );
            }
        }
    }
    let Some(h) = WakeHarness::parse(harness) else {
        return (None, Some("no way known".to_string()));
    };
    let record = WakeRecord {
        harness: Some(h),
        session: Some("new".to_string()),
        ..Default::default()
    };
    let path = wake_path(
        Some(&record),
        true,
        false,
        WakeExtensions {
            pi: true,
            mimo: true,
        },
    );
    let why = match &path {
        WakePath::None { why } => Some(why.clone()),
        _ => None,
    };
    (via_of(&path), why)
}

/// `inventoryText`: the lines `kiwi agent harnesses` prints, one per harness.
pub fn inventory_text(rows: &[Row]) -> String {
    rows.iter()
        .map(|r| match &r.path {
            None => format!("{}: not installed", r.harness),
            Some(path) => {
                let wake = match r.wake {
                    Some(via) => format!("Kiwi wakes it via {}", wake_words(via)),
                    None => format!(
                        "Kiwi can't wake it: {}",
                        r.why.as_deref().unwrap_or("no way known")
                    ),
                };
                let version = r.version.as_deref().unwrap_or("version unknown");
                format!("{}: {version} at {path}; {wake}", r.harness)
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// The row as `--json` shows it: `harness`, `path`, `version`, `wake`, `why`, each null when unknown.
pub fn row_json(r: &Row) -> serde_json::Value {
    serde_json::json!({
        "harness": r.harness,
        "path": r.path,
        "version": r.version,
        "wake": r.wake.map(|v| v.as_str()),
        "why": r.why,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_in_takes_the_first_version_run() {
        assert_eq!(version_in("2.0.1 (Claude Code)").as_deref(), Some("2.0.1"));
        assert_eq!(version_in("codex-cli 0.163.0").as_deref(), Some("0.163.0"));
        assert_eq!(
            version_in("grok 1.0.62 (1474f9cbdd91) [stable]").as_deref(),
            Some("1.0.62")
        );
        assert_eq!(version_in("kimi, version 0.9.0").as_deref(), Some("0.9.0"));
        assert_eq!(
            version_in("v1.2.3-rc.1 build").as_deref(),
            Some("1.2.3-rc.1")
        );
        assert_eq!(version_in("no digits here"), None);
    }

    #[test]
    fn bare_version_is_one_version_on_a_line() {
        assert!(is_bare_version("0.73.1"));
        assert!(is_bare_version("v1.0.0-rc.1"));
        assert!(!is_bare_version("pi 0.73.1"));
        assert!(!is_bare_version("1.2"));
    }

    #[test]
    fn cursor_agent_is_cursor_unless_it_is_grok() {
        let agent = binaries("cursor")[1];
        assert!(!vouched(&agent, "/bin/agent", Some("grok 1.0.62 [stable]")));
        assert!(!vouched(&agent, "/bin/agent", None));
        assert!(vouched(&agent, "/usr/bin/cursor-agent", Some("2026.01.02")));
        assert!(vouched(&agent, "/bin/agent", Some("2026.01.02-abc123")));
    }

    #[test]
    fn pi_and_kimi_are_vouched_by_their_package_or_a_bare_version() {
        let pi = binaries("pi")[0];
        assert!(vouched(
            &pi,
            "/x/node_modules/@mariozechner/pi-coding-agent/dist/cli.js",
            None
        ));
        assert!(vouched(&pi, "/bin/pi", Some("0.73.1")));
        assert!(!vouched(
            &pi,
            "/bin/pi",
            Some("Debugger attached.\npi things")
        ));
        let kimi = binaries("kimi")[0];
        assert!(!vouched(
            &kimi,
            "/bin/kimi",
            Some("kimi, version 0.9.0\nmore")
        ));
    }

    #[test]
    fn claude_older_than_the_rewake_version_cannot_be_woken() {
        let (via, why) = wake_of("claude", Some("2.1.295"));
        assert_eq!(via, None);
        assert_eq!(
            why.as_deref(),
            Some("Claude Code 2.1.295 is older than 2.1.296, the first Kiwi can wake")
        );
        assert_eq!(wake_of("claude", Some("2.1.296")).0, Some(WakeVia::Hooks));
    }

    #[test]
    fn text_names_each_row_its_wake_or_its_reason() {
        let rows = vec![
            Row {
                harness: "claude",
                path: Some("/bin/claude".into()),
                version: Some("2.0.1".into()),
                wake: None,
                why: Some("older".into()),
            },
            Row {
                harness: "codex",
                path: None,
                version: None,
                wake: None,
                why: None,
            },
            Row {
                harness: "codex",
                path: Some("/bin/codex".into()),
                version: None,
                wake: Some(WakeVia::CodexQueue),
                why: None,
            },
        ];
        assert_eq!(
            inventory_text(&rows),
            "claude: 2.0.1 at /bin/claude; Kiwi can't wake it: older\ncodex: not installed\ncodex: version unknown at /bin/codex; Kiwi wakes it via codex queue"
        );
    }
}
