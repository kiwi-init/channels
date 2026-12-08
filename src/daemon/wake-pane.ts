import type { WakeHarness } from "@kiwi/core/wake.ts";
import { OLDER_PANE_WHY, sameServerPane, type Pane, type TmuxPlace } from "../tmux-pane.ts";

const STILL_MS = 700;
const BUSY = /esc to (?:cancel|interrupt|stop)|ctrl\+c to (?:stop|cancel|interrupt)|press esc to|\bworking\.\.\.|\bthinking\.\.\./i;
const ASKING =
  /do you want to|allow (?:once|always|this|for)|\(y\/n\)|\[y\/n\]|yes, allow|approve (?:this|once)|\b1\.\s*yes\b|trust this folder|waiting for (?:your )?(?:approval|confirmation)|↑\/↓ navigate|enter confirm/i;
const AGY_INPUT = /^> ?(.*)$/;
const AGY_HINT = /\(shift\+tab to cycle\)$/;
const DEEPCODE_FOOTER = /^enter send · .+ · ctrl\+d exit$/;
const DEEPCODE_EMPTY = /^>\s+Type your message\.\.\.$/;
const DEEPCODE_RULE = /^─{3,}$/;
const DEEPCODE_STATUS = /^(?:\S )?status: ([a-z_]+)\b/;
const DEEPCODE_ASKING = /^Permission required$|Enter submit\/next|Enter select · Esc interrupt/m;
const DEEPCODE_STATUSES: Readonly<Record<string, "ready" | "busy" | "asking">> = {
  completed: "ready",
  interrupted: "ready",
  failed: "ready",
  permission_denied: "ready",
  pending: "busy",
  processing: "busy",
  ask_permission: "asking",
  waiting_for_user: "asking",
};

const MCODE_RULE = /^\s*─{3,}\s*$/;
const MCODE_PROMPT = /^\s*›(?:\s|$)/;
const MCODE_EMPTY = /^\s*›(?:\s+Ask Mcode to do anything)?\s*$/;
const MCODE_SUGGESTED = /^(?:Suggested next message · |Suggestion · )?\S+ accept$/;
const MCODE_LIVE = /^\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s|\b(?:Alt\+Enter queue|Enter steer|Ctrl\+O details|Esc stop)\b/i;
const MCODE_DIALOG = /^\s*│[^\n]*↑\/↓ choose[^\n]*│\s*$/m;

export type PromptState = "ready" | "busy" | "asking" | "draft" | "unknown" | "moving" | "gone";

function bottom(screen: string): string[] {
  return screen.trimEnd().split("\n").slice(-12);
}

function agyDraft(lines: readonly string[]): boolean {
  const input = lines.findLast((l) => AGY_INPUT.test(l.trimEnd()));
  const typed = input === undefined ? "" : (AGY_INPUT.exec(input.trimEnd())?.[1] ?? "").trim();
  return typed !== "" && !AGY_HINT.test(typed);
}

function deepcodeState(lines: readonly string[]): Exclude<PromptState, "moving" | "gone"> {
  const rows = lines.map((l) => l.trimEnd());
  if (DEEPCODE_ASKING.test(rows.join("\n"))) return "asking";
  const status = rows.map((l) => DEEPCODE_STATUS.exec(l)?.[1]).findLast((s) => s !== undefined);
  const told = status === undefined ? "ready" : (DEEPCODE_STATUSES[status] ?? "unknown");
  if (told !== "ready") return told;
  const close = rows.length - 2;
  const open = rows.findLastIndex((l, i) => i < close && DEEPCODE_RULE.test(l));
  if (!DEEPCODE_FOOTER.test(rows.at(-1) ?? "") || !DEEPCODE_RULE.test(rows[close] ?? "") || open < 0) return "unknown";
  const input = rows.slice(open + 1, close);
  if (input.length === 1 && DEEPCODE_EMPTY.test(input[0] ?? "")) return "ready";
  return input[0]?.startsWith(">") ? "draft" : "unknown";
}

function mcodeState(screen: string): Exclude<PromptState, "moving" | "gone"> {
  if (MCODE_DIALOG.test(screen)) return "asking";
  const rows = screen.split("\n").map((l) => l.trimEnd());
  const close = rows.findLastIndex((l) => MCODE_RULE.test(l));
  const open = close > 0 ? rows.findLastIndex((l, i) => i < close && MCODE_RULE.test(l)) : -1;
  if (open < 0) return "unknown";
  const chrome = [...rows.slice(Math.max(0, open - 6), open), ...rows.slice(close + 1, close + 4)];
  if (chrome.some((l) => MCODE_LIVE.test(l))) return "busy";
  const input = rows.slice(open + 1, close);
  if (input.length === 1 && MCODE_EMPTY.test(input[0] ?? "")) return "ready";
  if (input.length === 1 && MCODE_PROMPT.test(input[0] ?? "") && MCODE_SUGGESTED.test((rows[open - 1] ?? "").trim())) return "ready";
  return input[0] !== undefined && MCODE_PROMPT.test(input[0]) ? "draft" : "unknown";
}

export function promptState(before: string | null, after: string | null, harness?: WakeHarness): PromptState {
  if (before === null || after === null) return "gone";
  const lines = bottom(after);
  const tail = lines.join("\n");
  if (ASKING.test(tail)) return "asking";
  if (BUSY.test(tail)) return "busy";
  if (harness === "agy" && agyDraft(lines)) return "draft";
  const deepcode = harness === "deepcode" ? deepcodeState(lines) : "ready";
  if (deepcode !== "ready") return deepcode;
  const mcode = harness === "mcode" ? mcodeState(after) : "ready";
  if (mcode !== "ready") return mcode;
  return before === after ? "ready" : "moving";
}

const WHY: Record<Exclude<PromptState, "ready">, string> = {
  busy: "it's in the middle of a turn",
  asking: "it's asking a question on its screen",
  draft: "someone has started typing at its prompt",
  unknown: "its screen isn't an empty prompt Kiwi recognizes",
  moving: "its screen is still changing",
  gone: "its tmux pane is gone",
};

export type Typed = { ok: true } | { ok: false; why: string; retry: boolean };

export interface PasteWait {
  waitMs: number;
  pollMs: number;
}

const PASTE_WAIT: PasteWait = { waitMs: 3_000, pollMs: 100 };
const PASTED = /\[Pasted text/gi;

const count = (text: string, part: string | RegExp): number => (typeof part === "string" ? (part ? text.split(part).length - 1 : 0) : (text.match(part) ?? []).length);

export function pasteShown(before: string, now: string, prompt: string, harness?: WakeHarness): boolean {
  if (promptState(now, now, harness) === "draft") return true;
  const was = bottom(before).join("\n");
  const is = bottom(now).join("\n");
  const head = (prompt.split("\n")[0] ?? "").trim().slice(0, 30);
  return count(is, head) > count(was, head) || count(is, PASTED) > count(was, PASTED);
}

async function pasteLanded(pane: Pane, before: string, prompt: string, harness: WakeHarness | undefined, wait: PasteWait): Promise<void> {
  const until = Date.now() + wait.waitMs;
  while (Date.now() < until) {
    const now = pane.screen();
    if (now !== null && pasteShown(before, now, prompt, harness)) return;
    await Bun.sleep(wait.pollMs);
  }
}

export const OLDER_PANE_WAKE_WHY = `${OLDER_PANE_WHY}; rejoin from the agent's session to refresh it`;

export interface WakePaneRecord {
  tmux?: TmuxPlace;
  harness?: WakeHarness;
  pid?: number;
  started?: string;
}

export interface WakePaneProbe {
  server: (socket: string, pane: string) => { server: string } | null;
  processGone: (record: Pick<WakePaneRecord, "pid" | "started">) => boolean | null;
  open: (place: TmuxPlace) => Pane;
}

export async function typeWake(pane: Pane | null, prompt: string, harness?: WakeHarness, stillMs = STILL_MS, paste: PasteWait = PASTE_WAIT, stillOwn: () => boolean = () => true): Promise<Typed> {
  if (!pane) return { ok: false, why: WHY.gone, retry: false };
  const before = pane.screen();
  await Bun.sleep(stillMs);
  const ready = pane.screen();
  if (!stillOwn()) return { ok: false, why: WHY.gone, retry: false };
  const state = promptState(before, ready, harness);
  if (state !== "ready") return { ok: false, why: WHY[state], retry: state !== "gone" };
  if (!pane.type(prompt)) return { ok: false, why: "tmux didn't type into its pane", retry: true };
  if (ready !== null) await pasteLanded(pane, ready, prompt, harness, paste);
  if (!stillOwn()) return { ok: false, why: WHY.gone, retry: false };
  return pane.enter() ? { ok: true } : { ok: false, why: "tmux didn't press Enter in its pane", retry: true };
}

export async function typeSeatPane(record: WakePaneRecord | null, pane: string, prompt: string, probe: WakePaneProbe, stillMs = STILL_MS, paste: PasteWait = PASTE_WAIT): Promise<Typed> {
  if (!record || record.tmux?.pane !== pane) return { ok: false, why: WHY.gone, retry: false };
  const place = record.tmux;
  const same = sameServerPane(place, probe.server);
  if (!same.ok) return { ok: false, why: same.kind === "older" ? OLDER_PANE_WAKE_WHY : WHY.gone, retry: false };
  if (probe.processGone(record) === true) return { ok: false, why: WHY.gone, retry: false };
  const stillOwn = (): boolean => sameServerPane(place, probe.server).ok && probe.processGone(record) !== true;
  return typeWake(probe.open(place), prompt, record.harness, stillMs, paste, stillOwn);
}
