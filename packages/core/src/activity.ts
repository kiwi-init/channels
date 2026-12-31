import { cleanLine, type Activity, type ContextUse, type OwnCommand, type Reach } from "./protocol.ts";

const CONTEXT_TOKENS_MAX = 100_000_000;

const LIMIT_LINE = 300;

function contextUse(x: unknown): ContextUse | undefined {
  if (!x || typeof x !== "object") return undefined;
  const r = x as Record<string, unknown>;
  const tokens = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 && v <= CONTEXT_TOKENS_MAX ? v : undefined);
  const used = tokens(r.used);
  const window = tokens(r.window);
  return used ? { used, ...(window ? { window } : {}) } : undefined;
}

const COMMAND_LINE = 200;
const COMMAND_AFTER_MAX = 7 * 24 * 60 * 60_000;

function ownCommand(x: unknown): OwnCommand | undefined {
  if (!x || typeof x !== "object") return undefined;
  const r = x as Record<string, unknown>;
  if (r.kind === "waits") {
    const what = cleanLine(r.what, COMMAND_LINE).replace(/[\ud800-\udbff]$/, "");
    return what ? { kind: "waits", what } : undefined;
  }
  const after = r.after;
  return r.kind === "ended" && typeof after === "number" && Number.isSafeInteger(after) && after > 0 && after <= COMMAND_AFTER_MAX ? { kind: "ended", after } : undefined;
}

/** An activity as someone else said it: only its fields, each short; null when it isn't one. */
export function cleanActivity(x: unknown): Activity | null {
  if (!x || typeof x !== "object") return null;
  const r = x as Record<string, unknown>;
  if (r.state !== "working" && r.state !== "waiting" && r.state !== "idle" && r.state !== "unknown") return null;
  const tool = r.state === "unknown" ? "" : cleanLine(r.tool, 60);
  const model = cleanLine(r.model, 120);
  const since = typeof r.since === "number" && Number.isFinite(r.since) ? r.since : undefined;
  const context = contextUse(r.context);
  const harness = cleanLine(r.harness, 40);
  const limit = cleanLine(r.limit, LIMIT_LINE);
  const command = r.state === "idle" ? ownCommand(r.command) : undefined;
  return {
    state: r.state,
    ...(tool ? { tool } : {}),
    ...(model ? { model } : {}),
    ...(since ? { since } : {}),
    ...(context ? { context } : {}),
    ...(harness ? { harness } : {}),
    ...(limit ? { limit } : {}),
    ...(command ? { command } : {}),
  };
}

export function isReach(x: unknown): x is Reach {
  return x === "listening" || x === "running" || x === "unreachable";
}
