import { ACP_ARGS, type SpawnHarness } from "./spawn-harnesses.ts";

export const KIT_PROBED = Object.keys(ACP_ARGS) as readonly SpawnHarness[];

export interface Choice {
  id: string;
  label: string;
  efforts?: string[];
}

export const KIT_STATES = ["asking", "unreadable"] as const;

export type KitState = (typeof KIT_STATES)[number];

export const isKitState = (v: unknown): v is KitState => typeof v === "string" && (KIT_STATES as readonly string[]).includes(v);

export interface Kit {
  models: Choice[];
  efforts: Choice[];
  model: string | null;
  effort: string | null;
  complete?: true;
}

export type Kits = Partial<Record<SpawnHarness, Kit>>;

const EFFORT_WORDS: Record<string, string> = { minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };

export const effortChoice = (id: string): Choice => ({ id, label: EFFORT_WORDS[id] ?? id });

export const CLAUDE_KIT: Kit = {
  models: [
    { id: "fable", label: "Fable" },
    { id: "opus", label: "Opus" },
    { id: "sonnet", label: "Sonnet" },
    { id: "haiku", label: "Haiku" },
  ],
  efforts: ["low", "medium", "high", "xhigh", "max"].map(effortChoice),
  model: "opus",
  effort: "high",
};

const WORD = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,119}$/;

function choices(v: unknown): Choice[] | null {
  if (!Array.isArray(v)) return null;
  const out: Choice[] = [];
  for (const c of v) {
    if (!c || typeof c !== "object") return null;
    const { id, label, efforts } = c as Record<string, unknown>;
    if (typeof id !== "string" || !WORD.test(id) || typeof label !== "string" || label.length > 120) return null;
    const takes = Array.isArray(efforts) ? efforts.filter((e): e is string => typeof e === "string" && WORD.test(e)) : null;
    out.push({ id, label, ...(takes ? { efforts: takes } : {}) });
  }
  return out;
}

export function readKit(x: unknown): Kit | null {
  if (!x || typeof x !== "object") return null;
  const k = x as Record<string, unknown>;
  const models = choices(k.models);
  const efforts = choices(k.efforts);
  if (!models || !efforts) return null;
  const model = typeof k.model === "string" && models.some((m) => m.id === k.model) ? k.model : null;
  const effort = typeof k.effort === "string" && efforts.some((e) => e.id === k.effort) ? k.effort : null;
  return { models, efforts, model, effort, ...(k.complete === true ? { complete: true as const } : {}) };
}

export function effortsFor(kit: Kit, model: string): Choice[] {
  const own = kit.models.find((m) => m.id === model)?.efforts;
  return own ? kit.efforts.filter((e) => own.includes(e.id)) : kit.efforts;
}

export interface Picked {
  model?: string;
  effort?: string;
}

export function pickFrom(kit: Kit | undefined, label: string, want: Picked): { picked: Picked; note?: string } {
  if (!kit) return { picked: want };
  const model = want.model ?? kit.model ?? undefined;
  const effort = want.effort ?? kit.effort ?? undefined;
  const picked = { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
  if (!kit.complete) return { picked };
  const unlisted = [
    model && kit.models.length && !kit.models.some((m) => m.id === model) ? `the model ${model}` : null,
    effort && kit.efforts.length && !kit.efforts.some((e) => e.id === effort) ? `the effort ${effort}` : null,
  ].filter((x): x is string => !!x);
  return unlisted.length ? { picked, note: `${label} doesn't list ${unlisted.join(" or ")}: it starts with them anyway, and keeps its own if it refuses` } : { picked };
}
