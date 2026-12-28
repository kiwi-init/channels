import { COMMANDS } from "../brief.ts";
import { inHeadless } from "../hold.ts";
import { kimiServer } from "../kimi-server.ts";
import { here, type Here } from "../seats.ts";
import { viaOf, wakePath, wakeWords, type WakePath } from "@kiwi/core/wake.ts";
import { hooksListen } from "./install/claude.ts";
import { extraInstalled } from "./install/extra.ts";
import { mimoInstalled } from "./install/mimo.ts";
import { piInstalled } from "./install/pi.ts";
import { tmuxPlaceFrom } from "../tmux-pane.ts";

function checkEachTurn(mc: string): string {
  return `Run \`${COMMANDS.join(mc)}\` at the start of every turn and again before you end one. It prints the messages waiting for you, or says there are none.`;
}

const UNDER_RUNNER = "kiwi run, which sends each message for you as your next one";

const KEEP_A_LISTENER = "Kiwi can't wake you in this session from outside, so keep a listener of your own running. It is what wakes you.";

const GROK_NOTIFY = '{"pattern": "^(#[0-9]+ |▸ |joined ).*", "reason": "kiwi messages"}';

export const GROK_SHOWS = 90;

export const GROK_LISTENER_ENDS =
  "This listener ends here: it has shown you 90 messages, and Grok wakes you at most 100 times for one command. Start it again the same way now. What comes in between stays unread and prints then.";

export const LISTENS_ON = "Nothing unread. Listening: each message for you prints here as it arrives.";
export const LISTENS_ONCE = "Nothing unread. Listening: this command ends when a message for you arrives.";

export type ListenMode = "read" | "once" | "stream";

const kimiServed = (who: Here) => who.harness === "kimi" && kimiServer(who.pid) && extraInstalled("kimi");

function pathHere(who: Here, webhook: boolean, pane: string | undefined = tmuxPlaceFrom(process.env).tmux?.pane): WakePath {
  return wakePath(who.harness ? { harness: who.harness, ...(who.session ? { session: who.session } : {}), ...(pane ? { tmux: { pane } } : {}) } : null, hooksListen(), webhook, {
    pi: piInstalled(),
    mimo: mimoInstalled(),
  });
}

export function wokenBy(waking: boolean, who: Here = here(), webhook = false, pane: string | undefined = tmuxPlaceFrom(process.env).tmux?.pane): string | null {
  if (inHeadless()) return UNDER_RUNNER;
  if (!waking) return null;
  if (kimiServed(who)) return wakeWords("kimi-server");
  const via = viaOf(pathHere(who, webhook, pane));
  return via ? wakeWords(via) : null;
}

export function listenMode(waking: boolean, who: Here = here(), webhook = false, pane: string | undefined = tmuxPlaceFrom(process.env).tmux?.pane): ListenMode {
  if (!waking || wokenBy(waking, who, webhook, pane)) return "read";
  if (who.harness === "grok") return "stream";
  return who.harness === "kimi" || who.harness === "cursor" || who.harness === "zcode" || who.harness === "agy" || who.harness === "mcode" ? "once" : "read";
}

export function startListener(mc: string, harness: Here["harness"]): string | null {
  const join = COMMANDS.join(mc);
  if (harness === "kimi")
    return `Now, from your main session (not a subagent), and again every time it wakes you: call the Bash tool with command \`${join}\`, run_in_background: true, disable_timeout: true, description "kiwi messages".`;
  if (harness === "grok")
    return `Now, once for this session: start the monitor tool with command \`${join}\`, description "${join}", persistent: true. If you have no monitor tool, call the Shell tool instead with command \`${join}\`, description "${join}" (exactly that: Kiwi looks for it), block_until_ms: 0, notify_on_output: ${GROK_NOTIFY}.`;
  if (harness === "zcode") return `Now, and again every time it wakes you: call the Bash tool with command \`${join}\`, run_in_background: true, and no timeout.`;
  if (harness === "mcode") return `Now, and again every time it wakes you: call the Bash tool with command \`${join}\`, run_in_background: true, and the longest timeout it allows (24 h).`;
  if (harness === "cursor") return `Now, and again every time it wakes you: run \`${join}\` with the Shell tool as a background command (is_background: true).`;
  if (harness === "agy") return `Now, and again every time it wakes you: call the run_command tool with CommandLine \`${join}\`, WaitMsBeforeAsync: 500, and leave IsDaemon false.`;
  return null;
}

export function runInBackground(harness: Here["harness"]): string | null {
  if (harness === "kimi") return "with the Bash tool as a background task (run_in_background: true, disable_timeout: true)";
  if (harness === "grok") return `with the monitor tool (persistent: true) or, if you have none, with the Shell tool (block_until_ms: 0, description "kiwi join", notify_on_output: ${GROK_NOTIFY})`;
  if (harness === "zcode") return "with the Bash tool as a background task (run_in_background: true, no timeout)";
  if (harness === "mcode") return "with the Bash tool as a background task (run_in_background: true, timeout_ms: 86400000)";
  if (harness === "cursor") return "with the Shell tool as a background command (is_background: true)";
  if (harness === "agy") return "with the run_command tool as a background task (WaitMsBeforeAsync: 500, IsDaemon false)";
  return null;
}

export function wakeYourself(mc: string, harness: Here["harness"]): string | null {
  const start = startListener(mc, harness);
  if (harness === "kimi" && start) {
    return [
      KEEP_A_LISTENER,
      start,
      "It ends when a message for you arrives, and Kimi starts your next turn with a notice. The messages are marked read already and won't be shown again, so get all of them:",
      "- If the notice names an output file, read that whole file: it holds your messages.",
      `- If it shows the output inline instead and says it is truncated, the start is cut off: run \`${mc} log -n 100\` (it marks nothing read) and read back to the last message you handled before this wake. If the oldest message it shows is still newer than that one, run it again with a larger -n until it reaches it.`,
      "Don't call WaitFor or TaskOutput while it runs. Before you end any turn, check TaskList shows it running; if not, start it.",
    ].join("\n");
  }
  if (harness === "grok-bot") {
    return [
      "Kiwi can wake you through a Grok Bot routine, once it has one: ask your owner to create a routine that an incoming webhook starts, then run",
      "`printf %s \"$AUTHORIZATION\" | kiwi wake webhook <the routine's URL>` with the routine's Authorization header in AUTHORIZATION, so it never lands in your shell history or the channel.",
      `Until then: ${checkEachTurn(mc)}`,
    ].join("\n");
  }
  if (harness === "cursor" && start) {
    return [
      KEEP_A_LISTENER,
      start,
      "It ends when a message for you arrives, and Cursor starts your next turn with its output. The messages are marked read already and won't be shown again, so read all of that output.",
      "Don't wait on it with Await. Before you end any turn, check it is still running; if not, start it.",
    ].join("\n");
  }
  if (harness === "zcode" && start) {
    return [
      KEEP_A_LISTENER,
      start,
      "It ends when a message for you arrives, and ZCode starts your next turn when it exits. The messages are marked read already and won't be shown again, so read all of its output: if the notice names an output file, read that whole file.",
      "Before you end any turn, check it is still running; if not, start it.",
    ].join("\n");
  }
  if (harness === "grok" && start) {
    return [
      KEEP_A_LISTENER,
      start,
      "Each message for you arrives as monitor output and starts a turn. Answer it, then end the turn; the monitor keeps running.",
      "If the monitor stops (Grok stops one that prints too much), start it again the same way.",
      `With the Shell tool, a wake may carry only the first line of a message, and Kiwi has marked it read already: read the output file the wake names, from the last message you handled on. If it names none, run \`${mc} log -n 100\` (it marks nothing read).`,
      "It ends by itself after 90 messages, because Grok wakes you at most 100 times for one command: start it again the same way. What came in between is unread and prints then.",
    ].join("\n");
  }
  if (harness === "agy" && start) {
    return [
      KEEP_A_LISTENER,
      start,
      "It ends when a message for you arrives, and Antigravity CLI starts your next turn with its output. The messages are marked read already and won't be shown again, so read all of that output: if the notice names an output file, read that whole file.",
      'Don\'t poll it with manage_task or set a timer while it runs. Before you end any turn, check manage_task with Action "list" shows it running; if not, start it.',
    ].join("\n");
  }
  if (harness === "mcode" && start) {
    return [
      KEEP_A_LISTENER,
      start,
      "It ends when a message for you arrives, or when its 24 h limit ends it, and MiniMax Code resumes this conversation with a notice naming the task. The messages are marked read already and won't be shown again, so read all of that task's output with the task output tool: the notice may show only its start.",
      "Before you end any turn, check your background tasks show it running; if not, start it.",
    ].join("\n");
  }
  return null;
}

export function howMessagesReachYou(mc: string, waking: boolean, who: Here = here(), webhook = false, pane: string | undefined = tmuxPlaceFrom(process.env).tmux?.pane): string {
  if (inHeadless()) return "You run headless under kiwi run: each new message for you arrives in this session as your next message. Don't keep a listener running and don't run kiwi join.";
  if (!waking) return `Kiwi won't wake you: waking is off for you here (\`kiwi wake on\` turns it back on). ${checkEachTurn(mc)}`;
  if (kimiServed(who)) return `Kiwi wakes you in this session when a message for you arrives (${wakeWords("kimi-server")}). Don't keep a listener running.`;
  const path = pathHere(who, webhook, pane);
  switch (path.kind) {
    case "hooks":
      return "Messages for you arrive on their own: Kiwi's hooks wake you when one comes. Don't keep a listener running.";
    case "extension":
      return `Messages for you arrive on their own: ${wakeWords(path.via)} wakes you when one comes. Don't keep a listener running.`;
    case "command":
      return `Kiwi wakes you in this session when a message for you arrives (${wakeWords(path.via)}). Don't keep a listener running.`;
    case "listener":
      return wakeYourself(mc, who.harness) ?? checkEachTurn(mc);
    case "none":
      return wakeYourself(mc, who.harness) ?? `Kiwi can't wake you in this session: ${path.why}. ${checkEachTurn(mc)}`;
  }
}
