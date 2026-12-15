import { inlineText } from "./membership.ts";

export const MEMORY_FACT = "memory.";
export const MEMORY_MAX = 10_000;

const TOPIC = /^[a-z0-9][a-z0-9-]{0,47}$/;

export const isTopic = (v: string): boolean => TOPIC.test(v);

export const topicOf = (raw: string): string =>
  raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);

export interface MemoryNote {
  topic: string;
  /** The fact it's stored under: memory.TOPIC, or the key of a note saved before notes and memory were one. */
  key: string;
  text: string;
  by: string;
  ts: number;
  expires?: number;
}

export const memoryKey = (topic: string): string => `${MEMORY_FACT}${topic}`;

/**
 * Keys the app and the CLI keep for themselves (role and routing preferences, schedules, the flow, checkpoints).
 * They're settings, not memory: kept out of the memory list and written as they are by `kiwi note`.
 * test/memory-notes.test.ts checks these against the constants they mirror.
 */
export const SETTING_PREFIXES: readonly string[] = ["role.", "route.", "areas.", "schedule.", "schedule-ran.", "ended.", "lead checkpoint/", "answering #"];
export const SETTING_KEYS: readonly string[] = ["flow", "next"];

export const isSettingKey = (key: string): boolean => SETTING_KEYS.includes(key) || SETTING_PREFIXES.some((p) => key.startsWith(p));

type FactLike = { value: string; by?: string; ts?: number; expires?: number };

export function memoryOf(facts: ReadonlyMap<string, FactLike>): MemoryNote[] {
  const out = new Map<string, MemoryNote>();
  const note = (topic: string, key: string, f: FactLike): MemoryNote => ({
    topic,
    key,
    text: String(f.value ?? ""),
    by: f.by ?? "",
    ts: f.ts ?? 0,
    ...(f.expires !== undefined ? { expires: f.expires } : {}),
  });
  for (const [key, f] of facts) {
    if (!key.startsWith(MEMORY_FACT)) continue;
    const topic = key.slice(MEMORY_FACT.length);
    if (isTopic(topic)) out.set(topic, note(topic, key, f));
  }
  // A note saved with `kiwi note KEY` before notes were memory reads as the memory note on its key's topic, unless one is there already.
  for (const [key, f] of facts) {
    if (key.startsWith(MEMORY_FACT) || isSettingKey(key)) continue;
    const topic = topicOf(key);
    if (isTopic(topic) && !out.has(topic)) out.set(topic, note(topic, key, f));
  }
  return [...out.values()].sort((a, b) => b.ts - a.ts || a.topic.localeCompare(b.topic));
}

export const memoryNote = (facts: ReadonlyMap<string, FactLike>, topic: string): MemoryNote | undefined => memoryOf(facts).find((n) => n.topic === topic);

export const isMemoryKey = (key: string): boolean => key.startsWith(MEMORY_FACT) && isTopic(key.slice(MEMORY_FACT.length));

/** Whether a fact shows as memory: a memory.TOPIC note, or any other key that isn't a setting. */
export const readsAsMemory = (key: string): boolean => isMemoryKey(key) || (!key.startsWith(MEMORY_FACT) && !isSettingKey(key) && isTopic(topicOf(key)));

export function nearTopics(topic: string, topics: readonly string[], most = 3): string[] {
  const words = new Set(topic.split("-").filter(Boolean));
  return topics
    .map((t) => ({ t, shared: t.split("-").filter((w) => words.has(w)).length, inside: t.includes(topic) || topic.includes(t) }))
    .filter((x) => x.t !== topic && (x.shared > 0 || x.inside))
    .sort((a, b) => b.shared - a.shared || Number(b.inside) - Number(a.inside) || a.t.localeCompare(b.t))
    .slice(0, most)
    .map((x) => x.t);
}

export function summaryOf(text: string): string {
  const first = text
    .split("\n")
    .map((l) => l.replace(/^#+\s*/, "").trim())
    .find(Boolean);
  return inlineText(first ?? "", 100);
}

export function memoryIndex(notes: readonly MemoryNote[], mc = "kiwi"): string[] {
  if (!notes.length) return [];
  return [
    `project memory (${notes.length} note${notes.length === 1 ? "" : "s"}; \`${mc} memory TOPIC\` reads one, \`${mc} memory TOPIC --file note.md\` saves one):`,
    ...notes.map((n) => `  ${n.topic}: ${summaryOf(n.text)} (${inlineText(n.by, 40)})`),
  ];
}

export const MEMORY_RULE = (mc = "kiwi") =>
  `Project memory outlives sessions: read the notes in \`${mc} memory\` that bear on your work first, and save what a later agent would otherwise ask a person (a decision, a preference, a trap) with \`${mc} memory TOPIC --append "…"\`, one note per subject.`;
