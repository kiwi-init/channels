//! Port of packages/core/src/wake.ts: how Kiwi can wake an agent in its own session (its
//! wake path), the words for each way, the commands that hand a running session a prompt,
//! and the shell-quoted `-c`/`--as` options a command names its seat with.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// `WakeHarness`: the harnesses a seat record names.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WakeHarness {
    Claude,
    Codex,
    Gemini,
    Cursor,
    Grok,
    Opencode,
    Kimi,
    Mimo,
    GrokBot,
    Pi,
    Zcode,
    Agy,
    Deepcode,
    Mcode,
}

impl WakeHarness {
    pub const ALL: [WakeHarness; 14] = [
        WakeHarness::Claude,
        WakeHarness::Codex,
        WakeHarness::Gemini,
        WakeHarness::Cursor,
        WakeHarness::Grok,
        WakeHarness::Opencode,
        WakeHarness::Kimi,
        WakeHarness::Mimo,
        WakeHarness::GrokBot,
        WakeHarness::Pi,
        WakeHarness::Zcode,
        WakeHarness::Agy,
        WakeHarness::Deepcode,
        WakeHarness::Mcode,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            WakeHarness::Claude => "claude",
            WakeHarness::Codex => "codex",
            WakeHarness::Gemini => "gemini",
            WakeHarness::Cursor => "cursor",
            WakeHarness::Grok => "grok",
            WakeHarness::Opencode => "opencode",
            WakeHarness::Kimi => "kimi",
            WakeHarness::Mimo => "mimo",
            WakeHarness::GrokBot => "grok-bot",
            WakeHarness::Pi => "pi",
            WakeHarness::Zcode => "zcode",
            WakeHarness::Agy => "agy",
            WakeHarness::Deepcode => "deepcode",
            WakeHarness::Mcode => "mcode",
        }
    }

    pub fn parse(s: &str) -> Option<WakeHarness> {
        WakeHarness::ALL.into_iter().find(|h| h.as_str() == s)
    }
}

/// `WakeCommand`: a command that hands a running session a prompt.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WakeCommand {
    CodexQueue,
    OpencodeApi,
    Webhook,
    KimiServer,
    TmuxTyping,
    ClaudeResume,
}

/// `WakeExtension`: a plugin inside the harness that wakes it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WakeExtension {
    PiExtension,
    MimoPlugin,
}

/// `WakeVia`: every way Kiwi wakes an agent.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WakeVia {
    Hooks,
    PiExtension,
    MimoPlugin,
    Listener,
    CodexQueue,
    OpencodeApi,
    Webhook,
    KimiServer,
    TmuxTyping,
    ClaudeResume,
}

/// `WAKE_VIA`, in order.
pub const WAKE_VIA: [WakeVia; 10] = [
    WakeVia::Hooks,
    WakeVia::PiExtension,
    WakeVia::MimoPlugin,
    WakeVia::Listener,
    WakeVia::CodexQueue,
    WakeVia::OpencodeApi,
    WakeVia::Webhook,
    WakeVia::KimiServer,
    WakeVia::TmuxTyping,
    WakeVia::ClaudeResume,
];

impl WakeVia {
    pub fn as_str(self) -> &'static str {
        match self {
            WakeVia::Hooks => "hooks",
            WakeVia::PiExtension => "pi-extension",
            WakeVia::MimoPlugin => "mimo-plugin",
            WakeVia::Listener => "listener",
            WakeVia::CodexQueue => "codex-queue",
            WakeVia::OpencodeApi => "opencode-api",
            WakeVia::Webhook => "webhook",
            WakeVia::KimiServer => "kimi-server",
            WakeVia::TmuxTyping => "tmux-typing",
            WakeVia::ClaudeResume => "claude-resume",
        }
    }

    pub fn parse(s: &str) -> Option<WakeVia> {
        WAKE_VIA.into_iter().find(|v| v.as_str() == s)
    }

    pub fn is_command(self) -> bool {
        matches!(
            self,
            WakeVia::CodexQueue
                | WakeVia::OpencodeApi
                | WakeVia::Webhook
                | WakeVia::KimiServer
                | WakeVia::TmuxTyping
                | WakeVia::ClaudeResume
        )
    }
}

impl From<WakeCommand> for WakeVia {
    fn from(c: WakeCommand) -> WakeVia {
        match c {
            WakeCommand::CodexQueue => WakeVia::CodexQueue,
            WakeCommand::OpencodeApi => WakeVia::OpencodeApi,
            WakeCommand::Webhook => WakeVia::Webhook,
            WakeCommand::KimiServer => WakeVia::KimiServer,
            WakeCommand::TmuxTyping => WakeVia::TmuxTyping,
            WakeCommand::ClaudeResume => WakeVia::ClaudeResume,
        }
    }
}

impl From<WakeExtension> for WakeVia {
    fn from(e: WakeExtension) -> WakeVia {
        match e {
            WakeExtension::PiExtension => WakeVia::PiExtension,
            WakeExtension::MimoPlugin => WakeVia::MimoPlugin,
        }
    }
}

/// `WakePath`: how a seat's session is woken, or why it can't be. JSON as TS writes it
/// (`{"kind":"command","via":"codex-queue","session":"t"}`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum WakePath {
    Hooks,
    Extension { via: WakeExtension },
    Command { via: WakeCommand, session: String },
    Listener,
    None { why: String },
}

/// `isWakeVia`.
pub fn is_wake_via(v: &Value) -> bool {
    v.as_str().and_then(WakeVia::parse).is_some()
}

/// `wakeWords`: the way Kiwi wakes, as people read it.
pub fn wake_words(via: WakeVia) -> &'static str {
    match via {
        WakeVia::Hooks => "Claude Code's hooks",
        WakeVia::PiExtension => "Kiwi's Pi extension",
        WakeVia::MimoPlugin => "Kiwi's MiMoCode plugin",
        WakeVia::Listener => "its background listener",
        WakeVia::CodexQueue => "codex queue",
        WakeVia::OpencodeApi => "OpenCode's service",
        WakeVia::Webhook => "its routine's webhook",
        WakeVia::KimiServer => "Kimi's server",
        WakeVia::TmuxTyping => "typing into its tmux pane",
        WakeVia::ClaudeResume => "resuming its sleeping background session",
    }
}

/// `wakesInSession`.
pub fn wakes_in_session(via: Option<&str>) -> bool {
    matches!(via, Some("hooks" | "pi-extension" | "mimo-plugin"))
}

/// `TYPED_IN_TMUX`.
pub fn typed_in_tmux(h: Option<WakeHarness>) -> bool {
    matches!(
        h,
        Some(WakeHarness::Agy | WakeHarness::Gemini | WakeHarness::Deepcode | WakeHarness::Mcode)
    )
}

/// `pullsWake`: a harness whose agent keeps its own listener, which ending starts its turn.
pub fn pulls_wake(harness: Option<WakeHarness>) -> bool {
    matches!(
        harness,
        Some(
            WakeHarness::Kimi
                | WakeHarness::Cursor
                | WakeHarness::Grok
                | WakeHarness::Zcode
                | WakeHarness::Agy
                | WakeHarness::Mcode
        )
    )
}

pub const NOT_LISTENING: &str = "not listening: messages will not wake it";

/// `listenedPath`.
pub fn listened_path(path: &WakePath, listening: bool, quiet: bool) -> WakePath {
    if listening {
        return path.clone();
    }
    match path {
        WakePath::Hooks => {
            if quiet {
                WakePath::None {
                    why: format!(
                        "{NOT_LISTENING} (Claude Code's hook listener isn't running in this session and no turn is running; it starts when a turn ends, and a prompt typed into the session starts it again)"
                    ),
                }
            } else {
                path.clone()
            }
        }
        WakePath::Extension { via } => WakePath::None {
            why: if *via == WakeExtension::MimoPlugin {
                "Kiwi's MiMoCode plugin has no listener running for this session (it starts with the session or its first shell command; restarting MiMoCode starts it again)".to_owned()
            } else {
                "Kiwi's Pi extension has no listener running for this session (/reload in Pi starts it again)".to_owned()
            },
        },
        _ => path.clone(),
    }
}

/// The seat `pulledPath` reads: `{ harness?, held? } | null`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PullSeat {
    pub harness: Option<WakeHarness>,
    pub held: bool,
}

/// `pulledPath`.
pub fn pulled_path(path: &WakePath, seat: Option<&PullSeat>, attached: bool) -> WakePath {
    if attached
        && matches!(path, WakePath::None { .. })
        && !seat.is_some_and(|s| s.held)
        && pulls_wake(seat.and_then(|s| s.harness))
    {
        WakePath::Listener
    } else {
        path.clone()
    }
}

/// `viaOf`.
pub fn via_of(path: &WakePath) -> Option<WakeVia> {
    match path {
        WakePath::Hooks => Some(WakeVia::Hooks),
        WakePath::Listener => Some(WakeVia::Listener),
        WakePath::Extension { via } => Some((*via).into()),
        WakePath::Command { via, .. } => Some((*via).into()),
        WakePath::None { .. } => None,
    }
}

/// The seat record `wakePath` reads. Strings are tested for truthiness as TS does: an
/// empty `session` counts as none; `tmux_pane: Some(_)` is a `tmux` object, whatever its pane.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct WakeRecord {
    pub harness: Option<WakeHarness>,
    pub session: Option<String>,
    pub harness_session: Option<String>,
    pub served: bool,
    pub held: bool,
    /// A Claude Code background session its supervisor put to sleep: no process, still resumable.
    pub asleep: bool,
    pub tmux_pane: Option<String>,
}

/// `extensions` in `wakePath`: which in-harness plugins are installed.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct WakeExtensions {
    pub pi: bool,
    pub mimo: bool,
}

fn none(why: &str) -> WakePath {
    WakePath::None {
        why: why.to_owned(),
    }
}

fn truthy(s: &Option<String>) -> Option<&str> {
    s.as_deref().filter(|s| !s.is_empty())
}

/// `wakePath`: how a seat's session is woken. (TS defaults: `webhook` false, no
/// extensions.) A harness TS doesn't know falls out of its switch as `undefined`; here every
/// harness is known.
pub fn wake_path(
    record: Option<&WakeRecord>,
    claude_hooks: bool,
    webhook: bool,
    extensions: WakeExtensions,
) -> WakePath {
    let Some(record) = record else {
        return none("no session of a harness Kiwi knows has used this seat yet");
    };
    if record.held {
        return none(
            "its loop holds it between sessions, and wakes nothing until it hands the seat to a new session",
        );
    }
    if let Some(pane) = &record.tmux_pane {
        if typed_in_tmux(record.harness) {
            return WakePath::Command {
                via: WakeCommand::TmuxTyping,
                session: pane.clone(),
            };
        }
    }
    let session = truthy(&record.session);
    let Some(harness) = record.harness else {
        return none("Kiwi doesn't recognise this agent's harness");
    };
    match harness {
        WakeHarness::Claude => {
            if let Some(s) = session.filter(|_| record.asleep) {
                WakePath::Command {
                    via: WakeCommand::ClaudeResume,
                    session: s.to_owned(),
                }
            } else if claude_hooks {
                WakePath::Hooks
            } else {
                none(
                    "Claude Code's listening hooks aren't installed, or this Claude Code is older than 2.1.296 (kiwi hooks install)",
                )
            }
        }
        WakeHarness::Codex => match session {
            Some(s) => WakePath::Command {
                via: WakeCommand::CodexQueue,
                session: s.to_owned(),
            },
            None => none("Codex didn't say which thread this is"),
        },
        WakeHarness::Opencode => match session {
            Some(s) => WakePath::Command {
                via: WakeCommand::OpencodeApi,
                session: s.to_owned(),
            },
            None => none("OpenCode didn't say which session this is"),
        },
        WakeHarness::Grok => none(
            "Kiwi can't tell whether a Grok session is live in its leader, and waking one that isn't would start a second copy",
        ),
        WakeHarness::Gemini => none(
            "Gemini CLI gives Kiwi no way to start a turn in a running session outside tmux (in tmux, Kiwi types into its pane)",
        ),
        WakeHarness::Cursor => none(
            "its background listener isn't running: Cursor starts a turn only when the agent's own background kiwi join ends, and the agent starts it again after each message",
        ),
        WakeHarness::Zcode => none("ZCode gives Kiwi no way to start a turn in a running session"),
        WakeHarness::Agy => none(
            "its background listener isn't running: outside tmux, Antigravity CLI starts a turn only when the agent's own background kiwi join ends, and the agent starts it again after each message (in tmux, Kiwi types into its pane)",
        ),
        WakeHarness::Deepcode => none(
            "Deep Code takes no turn from outside a running session, so Kiwi wakes it only in tmux, by typing into its pane",
        ),
        WakeHarness::Mcode => none(
            "its background listener isn't running: MiniMax Code starts a turn only when the agent's own background kiwi join ends, and the agent starts it again after each message (in tmux, Kiwi types into its pane)",
        ),
        WakeHarness::Kimi => {
            if !record.served {
                return none(
                    "Kimi Code gives Kiwi no way to start a turn in a session run in its terminal; one opened with kimi web (or /web) can be woken",
                );
            }
            match truthy(&record.harness_session) {
                Some(s) => WakePath::Command {
                    via: WakeCommand::KimiServer,
                    session: s.to_owned(),
                },
                None => none("Kiwi learns which Kimi Code session this is when its turn ends"),
            }
        }
        WakeHarness::Mimo => {
            if !extensions.mimo {
                return none(
                    "Kiwi's MiMoCode plugin isn't installed (kiwi hooks install mimo, then restart MiMoCode)",
                );
            }
            match session {
                Some(s) if !s.starts_with("mimo-pid-") => WakePath::Extension {
                    via: WakeExtension::MimoPlugin,
                },
                _ => none(
                    "this MiMoCode session started before Kiwi's MiMoCode plugin was installed (restarting MiMoCode loads it)",
                ),
            }
        }
        WakeHarness::GrokBot => {
            if webhook {
                WakePath::Command {
                    via: WakeCommand::Webhook,
                    session: "webhook".to_owned(),
                }
            } else {
                none("no routine webhook is set for it yet (kiwi wake webhook URL)")
            }
        }
        WakeHarness::Pi => {
            if !extensions.pi {
                return none(
                    "Kiwi's Pi extension isn't installed (kiwi hooks install pi, then /reload in Pi)",
                );
            }
            if session.is_some() {
                WakePath::Extension {
                    via: WakeExtension::PiExtension,
                }
            } else {
                none(
                    "this Pi session started before Kiwi's Pi extension was installed (/reload in Pi loads it)",
                )
            }
        }
    }
}

/// `shellWord`: the word as is when the shell leaves it alone, else single-quoted.
pub fn shell_word(s: &str) -> String {
    let plain = !s.is_empty()
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || "_.@%+=:,/-".contains(c));
    if plain {
        s.to_owned()
    } else {
        format!("'{}'", s.replace('\'', "'\\''"))
    }
}

/// `channelOption`: `-c ALIAS`, or `--channel=ALIAS` when the alias looks like an option.
pub fn channel_option(alias: &str) -> String {
    if alias.starts_with('-') {
        shell_word(&format!("--channel={alias}"))
    } else {
        format!("-c {}", shell_word(alias))
    }
}

/// `asOption`: `--as NAME`, or `--as=NAME` when the name looks like an option.
pub fn as_option(name: &str) -> String {
    if name.starts_with('-') {
        shell_word(&format!("--as={name}"))
    } else {
        format!("--as {}", shell_word(name))
    }
}

/// `JSON.stringify` of a string.
pub(crate) fn json_str(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_default()
}

/// `wakePrompt`: the fixed prompt a wake hands a running session; it carries no message text.
pub fn wake_prompt(alias: &str, agent: &str) -> String {
    format!(
        "New Kiwi messages for you in {}. If they aren't shown here, read them with: kiwi {} {} join, then act on them.",
        json_str(alias),
        channel_option(alias),
        as_option(agent)
    )
}

/// `wakeArgv`, for the two commands it takes (`codex-queue`, `opencode-api`); `None` for
/// the others, which TS's type rules out.
pub fn wake_argv(via: WakeCommand, session: &str, prompt: &str) -> Option<Vec<String>> {
    let v = |xs: &[&str]| xs.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
    match via {
        WakeCommand::CodexQueue => Some(v(&[
            "codex",
            "queue",
            "--thread",
            session,
            "--message",
            prompt,
        ])),
        WakeCommand::OpencodeApi => Some(v(&[
            "opencode",
            "api",
            "session.prompt",
            "--param",
            &format!("sessionID={session}"),
            "-d",
            &format!("{{\"text\":{},\"delivery\":\"queue\"}}", json_str(prompt)),
        ])),
        _ => None,
    }
}

/// `wakeKey`.
pub fn wake_key(alias: &str, agent: &str) -> String {
    format!("{alias}/{agent}")
}

/// `WakeSeat`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct WakeSeat {
    pub room: String,
    pub alias: String,
    pub agent: String,
    /// `"on"` or `"off"`.
    pub wake: String,
}

/// `readWakeSeat`: a wake seat from JSON, or `None` when anything is off.
pub fn read_wake_seat(x: &Value) -> Option<WakeSeat> {
    let r = x.as_object()?;
    let room = r.get("room")?.as_str()?;
    if room.len() != 32 || !room.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return None;
    }
    let alias = r.get("alias")?.as_str().filter(|s| !s.is_empty())?;
    let agent = r.get("agent")?.as_str().filter(|s| !s.is_empty())?;
    let wake = r
        .get("wake")?
        .as_str()
        .filter(|w| *w == "on" || *w == "off")?;
    Some(WakeSeat {
        room: room.to_owned(),
        alias: alias.to_owned(),
        agent: agent.to_owned(),
        wake: wake.to_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rec(h: WakeHarness, session: Option<&str>) -> WakeRecord {
        WakeRecord {
            harness: Some(h),
            session: session.map(str::to_owned),
            ..WakeRecord::default()
        }
    }

    fn cmd(via: WakeCommand, s: &str) -> WakePath {
        WakePath::Command {
            via,
            session: s.to_owned(),
        }
    }

    fn is_none(p: &WakePath) -> bool {
        matches!(p, WakePath::None { .. })
    }

    const NO: WakeExtensions = WakeExtensions {
        pi: false,
        mimo: false,
    };

    // wake.test.ts: "each harness gets its in-session path or a reason"
    #[test]
    fn each_harness_gets_its_path_or_a_reason() {
        use WakeHarness::*;
        let p = |r: &WakeRecord, hooks: bool| wake_path(Some(r), hooks, false, NO);
        assert_eq!(
            p(&rec(Codex, Some("t")), false),
            cmd(WakeCommand::CodexQueue, "t")
        );
        assert_eq!(
            p(&rec(Opencode, Some("s")), false),
            cmd(WakeCommand::OpencodeApi, "s")
        );
        assert_eq!(p(&rec(Claude, Some("c")), true), WakePath::Hooks);
        assert!(is_none(&p(&rec(Claude, Some("c")), false)));
        assert!(is_none(&p(&rec(Codex, None), true)));
        assert!(is_none(&p(&rec(Grok, Some("g")), true)));
        assert!(is_none(&p(&rec(Gemini, None), true)));
        assert!(is_none(&p(&rec(Cursor, None), true)));
        assert_eq!(
            p(&rec(Zcode, Some("zcode-pid-9")), true),
            none("ZCode gives Kiwi no way to start a turn in a running session")
        );
        assert!(is_none(&p(&rec(Agy, Some("conv-1")), true)));
        let served = WakeRecord {
            served: true,
            ..rec(Kimi, Some("kimi-pid-9"))
        };
        assert_eq!(
            p(&served, true),
            none("Kiwi learns which Kimi Code session this is when its turn ends")
        );
        let named = WakeRecord {
            harness_session: Some("session_1".into()),
            ..served
        };
        assert_eq!(p(&named, true), cmd(WakeCommand::KimiServer, "session_1"));
        assert_eq!(
            wake_path(
                Some(&rec(Mimo, Some("mimo-pid-9"))),
                true,
                false,
                WakeExtensions {
                    mimo: true,
                    pi: false
                }
            ),
            none(
                "this MiMoCode session started before Kiwi's MiMoCode plugin was installed (restarting MiMoCode loads it)"
            )
        );
    }

    #[test]
    fn a_sleeping_background_session_is_resumed() {
        let asleep = WakeRecord {
            asleep: true,
            ..rec(WakeHarness::Claude, Some("c"))
        };
        for hooks in [true, false] {
            assert_eq!(
                wake_path(Some(&asleep), hooks, false, NO),
                cmd(WakeCommand::ClaudeResume, "c")
            );
        }
        let held = WakeRecord {
            held: true,
            ..asleep.clone()
        };
        assert!(is_none(&wake_path(Some(&held), true, false, NO)));
        let nameless = WakeRecord {
            session: None,
            ..asleep
        };
        assert_eq!(wake_path(Some(&nameless), true, false, NO), WakePath::Hooks);
        assert_eq!(WakeVia::parse("claude-resume"), Some(WakeVia::ClaudeResume));
    }

    // wake.test.ts: "a seat that pulls its wakes is woken via its listener only while one is attached"
    #[test]
    fn pulled_only_while_attached() {
        let seat = PullSeat {
            harness: Some(WakeHarness::Cursor),
            held: false,
        };
        let cursor = wake_path(
            Some(&rec(WakeHarness::Cursor, Some("chat-1"))),
            true,
            false,
            NO,
        );
        assert_eq!(pulled_path(&cursor, Some(&seat), true), WakePath::Listener);
        assert_eq!(
            via_of(&pulled_path(&cursor, Some(&seat), true)),
            Some(WakeVia::Listener)
        );
        assert!(is_none(&pulled_path(&cursor, Some(&seat), false)));
        let agy = WakeRecord {
            tmux_pane: Some("%4".into()),
            ..rec(WakeHarness::Agy, Some("conv-1"))
        };
        let agy_seat = PullSeat {
            harness: Some(WakeHarness::Agy),
            held: false,
        };
        assert_eq!(
            pulled_path(
                &wake_path(Some(&agy), true, false, NO),
                Some(&agy_seat),
                true
            ),
            cmd(WakeCommand::TmuxTyping, "%4")
        );
        let held = WakeRecord {
            held: true,
            ..rec(WakeHarness::Cursor, Some("chat-1"))
        };
        let path = wake_path(Some(&held), true, false, NO);
        let held_seat = PullSeat {
            harness: Some(WakeHarness::Cursor),
            held: true,
        };
        assert_eq!(pulled_path(&path, Some(&held_seat), true), path);
        assert_eq!(via_of(&path), None);
    }

    // wake.test.ts: the commands and the prompt
    #[test]
    fn commands_and_prompt() {
        assert_eq!(
            wake_argv(WakeCommand::OpencodeApi, "s", "p").unwrap(),
            [
                "opencode",
                "api",
                "session.prompt",
                "--param",
                "sessionID=s",
                "-d",
                "{\"text\":\"p\",\"delivery\":\"queue\"}"
            ]
        );
        assert_eq!(
            wake_prompt("c", "w"),
            "New Kiwi messages for you in \"c\". If they aren't shown here, read them with: kiwi -c c --as w join, then act on them."
        );
        assert!(
            wake_prompt("release notes", "worker")
                .contains("kiwi -c 'release notes' --as worker join")
        );
        assert!(
            wake_prompt("it's; rm -rf ~", "w").contains("kiwi -c 'it'\\''s; rm -rf ~' --as w join")
        );
    }

    // wake-pane.test.ts
    #[test]
    fn tmux_typing_and_unknown_harness() {
        assert!(is_wake_via(&Value::from("tmux-typing")));
        assert_eq!(wake_words(WakeVia::TmuxTyping), "typing into its tmux pane");
        let deep = WakeRecord {
            tmux_pane: Some("%16".into()),
            ..rec(WakeHarness::Deepcode, None)
        };
        assert_eq!(
            wake_path(Some(&deep), false, false, NO),
            cmd(WakeCommand::TmuxTyping, "%16")
        );
        let unknown = WakeRecord {
            tmux_pane: Some("%16".into()),
            ..WakeRecord::default()
        };
        assert!(is_none(&wake_path(Some(&unknown), false, false, NO)));
    }

    // alias-shell.test.ts
    #[test]
    fn option_like_aliases_stay_values() {
        assert_eq!(channel_option("--help"), "--channel=--help");
        assert_eq!(as_option("-x"), "--as=-x");
        assert_eq!(channel_option("- x"), "'--channel=- x'");
    }
}
