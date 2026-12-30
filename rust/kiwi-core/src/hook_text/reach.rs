//! Port of src/hooks/reach.ts (the text): how messages reach an agent, and the exact tool
//! call that keeps its own listener running where Kiwi can't wake it from outside.

use crate::agent_brief::commands;
use crate::wake::{WakeHarness, WakePath, WakeVia, via_of, wake_words};

fn check_each_turn(mc: &str) -> String {
    format!(
        "Run `{}` at the start of every turn and again before you end one. It prints the messages waiting for you, or says there are none.",
        commands::join(mc)
    )
}

const KEEP_A_LISTENER: &str = "Kiwi can't wake you in this session from outside, so keep a listener of your own running. It is what wakes you.";

pub const GROK_SHOWS: usize = 90;

pub const GROK_LISTENER_ENDS: &str = "This listener ends here: it has shown you 90 messages, and Grok wakes you at most 100 times for one command. Start it again the same way now. What comes in between stays unread and prints then.";

pub const LISTENS_ON: &str =
    "Nothing unread. Listening: each message for you prints here as it arrives.";
pub const LISTENS_ONCE: &str =
    "Nothing unread. Listening: this command ends when a message for you arrives.";

const GROK_NOTIFY: &str =
    "{\"pattern\": \"^(#[0-9]+ |▸ |joined ).*\", \"reason\": \"kiwi messages\"}";

/// `startListener`: the one tool call that starts the agent's own listener, for the
/// harnesses that pull their wakes; `None` for the rest.
pub fn start_listener(mc: &str, harness: Option<WakeHarness>) -> Option<String> {
    let join = commands::join(mc);
    Some(match harness? {
        WakeHarness::Kimi => format!(
            "Now, from your main session (not a subagent), and again every time it wakes you: call the Bash tool with command `{join}`, run_in_background: true, disable_timeout: true, description \"kiwi messages\"."
        ),
        WakeHarness::Grok => format!(
            "Now, once for this session: start the monitor tool with command `{join}`, description \"{join}\", persistent: true. If you have no monitor tool, call the Shell tool instead with command `{join}`, description \"{join}\" (exactly that: Kiwi looks for it), block_until_ms: 0, notify_on_output: {GROK_NOTIFY}."
        ),
        WakeHarness::Zcode => format!(
            "Now, and again every time it wakes you: call the Bash tool with command `{join}`, run_in_background: true, and no timeout."
        ),
        WakeHarness::Mcode => format!(
            "Now, and again every time it wakes you: call the Bash tool with command `{join}`, run_in_background: true, and the longest timeout it allows (24 h)."
        ),
        WakeHarness::Cursor => format!(
            "Now, and again every time it wakes you: run `{join}` with the Shell tool as a background command (is_background: true)."
        ),
        WakeHarness::Agy => format!(
            "Now, and again every time it wakes you: call the run_command tool with CommandLine `{join}`, WaitMsBeforeAsync: 500, and leave IsDaemon false."
        ),
        _ => return None,
    })
}

/// `runInBackground`: how the harness runs a command in the background.
pub fn run_in_background(harness: Option<WakeHarness>) -> Option<&'static str> {
    Some(match harness? {
        WakeHarness::Kimi => {
            "with the Bash tool as a background task (run_in_background: true, disable_timeout: true)"
        }
        WakeHarness::Grok => {
            "with the monitor tool (persistent: true) or, if you have none, with the Shell tool (block_until_ms: 0, description \"kiwi join\", notify_on_output: {\"pattern\": \"^(#[0-9]+ |▸ |joined ).*\", \"reason\": \"kiwi messages\"})"
        }
        WakeHarness::Zcode => {
            "with the Bash tool as a background task (run_in_background: true, no timeout)"
        }
        WakeHarness::Mcode => {
            "with the Bash tool as a background task (run_in_background: true, timeout_ms: 86400000)"
        }
        WakeHarness::Cursor => "with the Shell tool as a background command (is_background: true)",
        WakeHarness::Agy => {
            "with the run_command tool as a background task (WaitMsBeforeAsync: 500, IsDaemon false)"
        }
        _ => return None,
    })
}

/// `wakeYourself`: how an agent Kiwi can't wake keeps itself wakeable; `None` for a
/// harness with no such way.
pub fn wake_yourself(mc: &str, harness: Option<WakeHarness>) -> Option<String> {
    let start = start_listener(mc, harness);
    let lines: Vec<String> = match (harness, start) {
        (Some(WakeHarness::Kimi), Some(start)) => vec![
            KEEP_A_LISTENER.to_owned(),
            start,
            "It ends when a message for you arrives, and Kimi starts your next turn with a notice. The messages are marked read already and won't be shown again, so get all of them:".to_owned(),
            "- If the notice names an output file, read that whole file: it holds your messages.".to_owned(),
            format!("- If it shows the output inline instead and says it is truncated, the start is cut off: run `{mc} log -n 100` (it marks nothing read) and read back to the last message you handled before this wake. If the oldest message it shows is still newer than that one, run it again with a larger -n until it reaches it."),
            "Don't call WaitFor or TaskOutput while it runs. Before you end any turn, check TaskList shows it running; if not, start it.".to_owned(),
        ],
        (Some(WakeHarness::GrokBot), _) => vec![
            "Kiwi can wake you through a Grok Bot routine, once it has one: ask your owner to create a routine that an incoming webhook starts, then run".to_owned(),
            "`printf %s \"$AUTHORIZATION\" | kiwi wake webhook <the routine's URL>` with the routine's Authorization header in AUTHORIZATION, so it never lands in your shell history or the channel.".to_owned(),
            format!("Until then: {}", check_each_turn(mc)),
        ],
        (Some(WakeHarness::Cursor), Some(start)) => vec![
            KEEP_A_LISTENER.to_owned(),
            start,
            "It ends when a message for you arrives, and Cursor starts your next turn with its output. The messages are marked read already and won't be shown again, so read all of that output.".to_owned(),
            "Don't wait on it with Await. Before you end any turn, check it is still running; if not, start it.".to_owned(),
        ],
        (Some(WakeHarness::Zcode), Some(start)) => vec![
            KEEP_A_LISTENER.to_owned(),
            start,
            "It ends when a message for you arrives, and ZCode starts your next turn when it exits. The messages are marked read already and won't be shown again, so read all of its output: if the notice names an output file, read that whole file.".to_owned(),
            "Before you end any turn, check it is still running; if not, start it.".to_owned(),
        ],
        (Some(WakeHarness::Grok), Some(start)) => vec![
            KEEP_A_LISTENER.to_owned(),
            start,
            "Each message for you arrives as monitor output and starts a turn. Answer it, then end the turn; the monitor keeps running.".to_owned(),
            "If the monitor stops (Grok stops one that prints too much), start it again the same way.".to_owned(),
            format!("With the Shell tool, a wake may carry only the first line of a message, and Kiwi has marked it read already: read the output file the wake names, from the last message you handled on. If it names none, run `{mc} log -n 100` (it marks nothing read)."),
            "It ends by itself after 90 messages, because Grok wakes you at most 100 times for one command: start it again the same way. What came in between is unread and prints then.".to_owned(),
        ],
        (Some(WakeHarness::Agy), Some(start)) => vec![
            KEEP_A_LISTENER.to_owned(),
            start,
            "It ends when a message for you arrives, and Antigravity CLI starts your next turn with its output. The messages are marked read already and won't be shown again, so read all of that output: if the notice names an output file, read that whole file.".to_owned(),
            "Don't poll it with manage_task or set a timer while it runs. Before you end any turn, check manage_task with Action \"list\" shows it running; if not, start it.".to_owned(),
        ],
        (Some(WakeHarness::Mcode), Some(start)) => vec![
            KEEP_A_LISTENER.to_owned(),
            start,
            "It ends when a message for you arrives, or when its 24 h limit ends it, and MiniMax Code resumes this conversation with a notice naming the task. The messages are marked read already and won't be shown again, so read all of that task's output with the task output tool: the notice may show only its start.".to_owned(),
            "Before you end any turn, check your background tasks show it running; if not, start it.".to_owned(),
        ],
        _ => return None,
    };
    Some(lines.join("\n"))
}

/// What `howMessagesReachYou` reads from the computer, gathered by the caller.
///
/// - `headless`: `inHeadless()` (`KIWI_HEADLESS=1` with a seat token).
/// - `kimi_served`: `kimiServed(who)`: the harness is Kimi, `kimiServer(who.pid)` finds its
///   server, and Kiwi's Kimi hooks are installed (`extraInstalled("kimi")`).
/// - `path`: `pathHere(who, webhook, pane)`, which is `wake::wake_path` over
///   `{ harness, session, tmux: { pane } }` (the pane from `tmuxPlaceFrom(process.env)` unless
///   given), `hooksListen()`, the webhook flag and `{ pi: piInstalled(), mimo:
///   mimoInstalled() }`. TS only builds it when the first three checks pass; it reads
///   files, and changes nothing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReachFacts {
    pub headless: bool,
    pub kimi_served: bool,
    pub path: WakePath,
}

/// `howMessagesReachYou`: the brief's line on how messages reach the agent. The pure part:
/// the caller passes what TS reads from the computer (see `ReachFacts`).
pub fn how_messages_reach_you(
    mc: &str,
    waking: bool,
    harness: Option<WakeHarness>,
    facts: &ReachFacts,
) -> String {
    if facts.headless {
        return "You run headless under kiwi run: each new message for you arrives in this session as your next message. Don't keep a listener running and don't run kiwi join.".to_owned();
    }
    if !waking {
        return format!(
            "Kiwi won't wake you: waking is off for you here (`kiwi wake on` turns it back on). {}",
            check_each_turn(mc)
        );
    }
    if facts.kimi_served {
        return format!(
            "Kiwi wakes you in this session when a message for you arrives ({}). Don't keep a listener running.",
            wake_words(WakeVia::KimiServer)
        );
    }
    match &facts.path {
        WakePath::Hooks => "Messages for you arrive on their own: Kiwi's hooks wake you when one comes. Don't keep a listener running.".to_owned(),
        WakePath::Extension { via } => format!(
            "Messages for you arrive on their own: {} wakes you when one comes. Don't keep a listener running.",
            wake_words((*via).into())
        ),
        WakePath::Command { via, .. } => format!(
            "Kiwi wakes you in this session when a message for you arrives ({}). Don't keep a listener running.",
            wake_words((*via).into())
        ),
        WakePath::Listener => {
            wake_yourself(mc, harness).unwrap_or_else(|| check_each_turn(mc))
        }
        WakePath::None { why } => wake_yourself(mc, harness).unwrap_or_else(|| {
            format!(
                "Kiwi can't wake you in this session: {why}. {}",
                check_each_turn(mc)
            )
        }),
    }
}

/// `wokenBy`'s pure part: what wakes the agent in this session, in words; `None` when it
/// isn't woken from outside. `headless`, `kimi_served` and `path` as in `ReachFacts`.
pub fn woken_by(waking: bool, facts: &ReachFacts) -> Option<String> {
    if facts.headless {
        return Some("kiwi run, which sends each message for you as your next one".to_owned());
    }
    if !waking {
        return None;
    }
    if facts.kimi_served {
        return Some(wake_words(WakeVia::KimiServer).to_owned());
    }
    via_of(&facts.path).map(|v| wake_words(v).to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wake::{WakeExtensions, WakeRecord, wake_path};

    fn facts(
        h: Option<WakeHarness>,
        session: Option<&str>,
        pane: Option<&str>,
        webhook: bool,
    ) -> ReachFacts {
        let record = h.map(|h| WakeRecord {
            harness: Some(h),
            session: session.map(str::to_owned),
            tmux_pane: pane.map(str::to_owned),
            ..WakeRecord::default()
        });
        ReachFacts {
            headless: false,
            kimi_served: false,
            path: wake_path(record.as_ref(), false, webhook, WakeExtensions::default()),
        }
    }

    /// `/ listen\b/`.
    fn says_listen(s: &str) -> bool {
        s.match_indices(" listen").any(|(i, m)| {
            !s[i + m.len()..]
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_')
        })
    }

    fn reach(mc: &str, waking: bool, h: WakeHarness, session: Option<&str>) -> String {
        how_messages_reach_you(mc, waking, Some(h), &facts(Some(h), session, None, false))
    }

    // wake.test.ts: "an agent is told how messages reach it, without a Monitor"
    #[test]
    fn told_how_messages_reach_it() {
        assert!(
            reach("kiwi", true, WakeHarness::Codex, Some("t"))
                .contains("Kiwi wakes you in this session")
        );
        let gemini = reach("kiwi", true, WakeHarness::Gemini, None);
        assert!(gemini.contains("Kiwi can't wake you in this session: Gemini CLI gives Kiwi no way to start a turn in a running session outside tmux (in tmux, Kiwi types into its pane)."));
        assert!(
            gemini.contains(
                "Run `kiwi join` at the start of every turn and again before you end one."
            )
        );
        assert!(!gemini.contains("Monitor"));
        let pi = reach("kiwi", true, WakeHarness::Pi, None);
        assert!(pi.contains("Kiwi can't wake you in this session: Kiwi's Pi extension isn't installed (kiwi hooks install pi, then /reload in Pi)."));
        let cursor = reach("kiwi", true, WakeHarness::Cursor, Some("chat-1"));
        assert!(cursor.contains(
            "run `kiwi join` with the Shell tool as a background command (is_background: true)"
        ));
        assert!(cursor.contains("Cursor starts your next turn with its output"));
        assert!(!says_listen(&cursor));
        let zcode = reach(
            "kiwi -c ch --as glm",
            true,
            WakeHarness::Zcode,
            Some("zcode-pid-7"),
        );
        assert!(zcode.contains("call the Bash tool with command `kiwi -c ch --as glm join`, run_in_background: true, and no timeout"));
        assert!(zcode.contains("ZCode starts your next turn when it exits"));
        assert!(
            zcode.contains("Before you end any turn, check it is still running; if not, start it.")
        );
        assert!(!says_listen(&zcode));
        let agy = reach(
            "kiwi -c ch --as bot",
            true,
            WakeHarness::Agy,
            Some("conv-1"),
        );
        assert!(agy.contains("call the run_command tool with CommandLine `kiwi -c ch --as bot join`, WaitMsBeforeAsync: 500, and leave IsDaemon false."));
    }

    // wake.test.ts: "Kimi Code and Grok are told the exact tool call that keeps them wakeable"
    #[test]
    fn kimi_and_grok_get_the_tool_call() {
        let kimi = reach(
            "kiwi -c ch --as k3",
            true,
            WakeHarness::Kimi,
            Some("kimi-pid-7"),
        );
        assert!(kimi.contains("call the Bash tool with command `kiwi -c ch --as k3 join`, run_in_background: true, disable_timeout: true"));
        assert!(kimi.contains("from your main session (not a subagent)"));
        assert!(kimi.contains("run `kiwi -c ch --as k3 log -n 100` (it marks nothing read)"));
        assert!(kimi.contains("check TaskList shows it running"));
        assert!(!says_listen(&kimi));
        let grok = reach("kiwi", true, WakeHarness::Grok, Some("g"));
        assert!(grok.contains("start the monitor tool with command `kiwi join`, description \"kiwi join\", persistent: true"));
        assert!(grok.contains("start it again the same way"));
        assert!(grok.contains("If you have no monitor tool, call the Shell tool instead with command `kiwi join`, description \"kiwi join\""));
        assert!(grok.contains("run `kiwi log -n 100` (it marks nothing read)"));
        assert!(!grok.contains("leader"));
        assert!(!says_listen(&grok));
        assert!(reach("kiwi", false, WakeHarness::Grok, Some("g")).contains("Run `kiwi join`"));
    }

    // wake.test.ts: "a Grok Bot is told to set up its routine's webhook until it has one"
    #[test]
    fn grok_bot_webhook() {
        let before = reach("kiwi", true, WakeHarness::GrokBot, None);
        assert!(
            before.contains("printf %s \"$AUTHORIZATION\" | kiwi wake webhook <the routine's URL>")
        );
        assert!(before.contains("Run `kiwi join` at the start of every turn"));
        let f = facts(Some(WakeHarness::GrokBot), None, None, true);
        assert_eq!(
            how_messages_reach_you("kiwi", true, Some(WakeHarness::GrokBot), &f),
            "Kiwi wakes you in this session when a message for you arrives (its routine's webhook). Don't keep a listener running."
        );
        assert_eq!(woken_by(true, &f).as_deref(), Some("its routine's webhook"));
    }

    // wake-pane.test.ts: "an agy agent in tmux is told not to keep a listener running"
    #[test]
    fn agy_in_tmux() {
        let f = facts(Some(WakeHarness::Agy), Some("c"), Some("%7"), false);
        assert_eq!(
            how_messages_reach_you("kiwi", true, Some(WakeHarness::Agy), &f),
            "Kiwi wakes you in this session when a message for you arrives (typing into its tmux pane). Don't keep a listener running."
        );
        assert!(reach("kiwi", true, WakeHarness::Agy, Some("c")).contains("run_command"));
    }

    // headless-runner.test.ts
    #[test]
    fn headless_is_told_so() {
        let f = ReachFacts {
            headless: true,
            ..facts(Some(WakeHarness::Agy), None, None, false)
        };
        assert!(
            how_messages_reach_you("kiwi", true, Some(WakeHarness::Agy), &f)
                .contains("headless under kiwi run")
        );
    }
}
