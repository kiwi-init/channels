import { isKitState, readKit, type Kit, type KitState } from "./kits.ts";
import { isWakeVia, type WakeHarness, type WakeVia } from "./wake.ts";

export const KNOWN_HARNESSES = ["claude", "codex", "gemini", "cursor", "grok", "opencode", "kimi", "mimo", "pi", "agy", "mcode"] as const satisfies readonly WakeHarness[];

export type KnownHarness = (typeof KNOWN_HARNESSES)[number];

export interface HarnessRow {
  harness: KnownHarness;
  path: string | null;
  version: string | null;
  wake: WakeVia | null;
  why: string | null;
  kit?: Kit;
  kitState?: KitState;
}

const isKnownHarness = (v: unknown): v is KnownHarness => typeof v === "string" && (KNOWN_HARNESSES as readonly string[]).includes(v);

const HOOK_HARNESSES = [...KNOWN_HARNESSES, "zcode"] as const satisfies readonly WakeHarness[];

export type HookHarness = (typeof HOOK_HARNESSES)[number];

export const isHookHarness = (v: unknown): v is HookHarness => typeof v === "string" && (HOOK_HARNESSES as readonly string[]).includes(v);

const text = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

const HOOK_STATES = ["installed", "partial", "outdated", "missing", "off", "absent"] as const;

export type HookState = (typeof HOOK_STATES)[number];

export interface HookRow {
  harness: HookHarness;
  state: HookState;
  text: string;
}

const isHookState = (v: unknown): v is HookState => typeof v === "string" && (HOOK_STATES as readonly string[]).includes(v);

export function readHookRow(x: unknown): HookRow | null {
  if (!x || typeof x !== "object") return null;
  const r = x as Record<string, unknown>;
  if (!isHookHarness(r.harness) || !isHookState(r.state)) return null;
  return { harness: r.harness, state: r.state, text: text(r.text) ?? r.state };
}

function kitOf(r: Record<string, unknown>): Pick<HarnessRow, "kit" | "kitState"> {
  const kit = readKit(r.kit);
  if (kit) return { kit };
  return isKitState(r.kitState) ? { kitState: r.kitState } : {};
}

export function readHarnessRow(x: unknown): HarnessRow | null {
  if (!x || typeof x !== "object") return null;
  const r = x as Record<string, unknown>;
  if (!isKnownHarness(r.harness)) return null;
  return {
    harness: r.harness,
    path: text(r.path),
    version: text(r.version),
    wake: isWakeVia(r.wake) ? r.wake : null,
    why: text(r.why),
    ...kitOf(r),
  };
}

export function versionIn(text: string): string | null {
  return /\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.]+)?/.exec(text)?.[0] ?? null;
}
