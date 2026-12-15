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
  text: string;
  by: string;
  ts: number;
}

export function memoryOf(facts: ReadonlyMap<string, { value: string; by?: string; ts?: number }>): MemoryNote[] {
  const out: MemoryNote[] = [];
  for (const [key, f] of facts) {
    if (!key.startsWith(MEMORY_FACT)) continue;
    const topic = key.slice(MEMORY_FACT.length);
    if (!isTopic(topic)) continue;
    out.push({ topic, text: String(f.value ?? ""), by: f.by ?? "", ts: f.ts ?? 0 });
  }
  return out.sort((a, b) => b.ts - a.ts || a.topic.localeCompare(b.topic));
}

export const isMemoryKey = (key: string): boolean => key.startsWith(MEMORY_FACT) && isTopic(key.slice(MEMORY_FACT.length));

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
  `The project keeps a shared memory that outlives every session and every harness: \`${mc} memory\` lists its notes, \`${mc} memory TOPIC\` reads one. Read the notes that bear on your work before you start. When you learn something a later agent would otherwise have to ask a person again (a decision, a preference, how a system works, a trap), save it in the same turn with \`${mc} memory TOPIC --file note.md\` (or \`--append "…"\`), one note per subject, updating the note rather than starting a second one. Don't save what the repository already records.`;
