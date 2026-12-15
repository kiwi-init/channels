import * as Effect from "effect/Effect";
import { parseDuration } from "@kiwi/core/format.ts";
import { isTopic, MEMORY_MAX, memoryIndex, memoryNote, memoryOf, nearTopics, topicOf } from "@kiwi/core/memory.ts";
import { args, opt } from "../args.ts";
import { type Command, die, out, readSession, session } from "../context.ts";
import { text } from "../input.ts";

const memoryKey = (topic: string): string => `memory.${topic}`;
const USAGE = 'usage: kiwi memory [TOPIC [TEXT | --file note.md | --append "…" | --clear] [--ttl 7d]]';

export const memoryList = Effect.gen(function* () {
  const s = yield* readSession();
  const notes = memoryOf((yield* s.state()).state.facts);
  if (!notes.length) return out('no project memory yet: save the first note with kiwi memory TOPIC --file note.md (or kiwi memory TOPIC "…")');
  out(memoryIndex(notes).join("\n"));
});

const read = (topic: string) =>
  Effect.gen(function* () {
    const s = yield* readSession();
    const facts = (yield* s.state()).state.facts;
    const n = memoryNote(facts, topic);
    if (!n) {
      const near = nearTopics(
        topic,
        memoryOf(facts).map((m) => m.topic),
      );
      return yield* die(`no memory note "${topic}" yet${near.length ? `; did you mean ${near.join(", ")}?` : ""}: kiwi memory lists them`, 2);
    }
    out(n.text);
  });

export const keepFor = (raw: string | undefined): number | undefined => {
  if (!raw) return undefined;
  const seconds = parseDuration(raw);
  if (seconds <= 0) throw new Error(`--ttl ${raw} would forget it at once: say how long to keep it (try 30m, 2h, 7d), or leave --ttl out to keep it`);
  return seconds;
};

// Saving always lands on memory.TOPIC; a note kept under an older plain key moves there and the old key goes.
const save = (topic: string, value: string, verb: string, was: string | undefined) =>
  Effect.gen(function* () {
    if (value.length > MEMORY_MAX) return yield* die(`"${topic}" would be ${value.length} characters, over the ${MEMORY_MAX} a note holds: split it into narrower topics`);
    const ttl = keepFor(opt.ttl);
    const s = yield* session();
    yield* s.setFact(memoryKey(topic), value, ttl);
    if (was && was !== memoryKey(topic)) yield* s.delFact(was);
    out(`${verb} memory note "${topic}" (${value.length} characters${ttl ? `, for ${opt.ttl}` : ""})`);
  });

export const memoryCommands: Record<string, Command> = {
  memory: () =>
    Effect.gen(function* () {
      const raw = args[1];
      if (raw === undefined) return yield* opt.clear || opt.append !== undefined || opt.ttl ? die(USAGE) : memoryList;
      const topic = topicOf(raw);
      if (!isTopic(topic)) return yield* die(`"${raw}" can't be a topic: use letters, numbers and dashes, like release-flow; ${USAGE}`);
      const had = memoryNote((yield* (yield* readSession()).state()).state.facts, topic);
      if (opt.clear) {
        if (!had) return yield* die(`no memory note "${topic}" to forget`, 2);
        yield* (yield* session()).delFact(had.key);
        return out(`forgot memory note "${topic}"`);
      }
      if (opt.append !== undefined) {
        const line = opt.append.trim();
        if (!line) return yield* die(`--append takes the text to add; ${USAGE}`);
        return yield* save(topic, had ? `${had.text.replace(/\n+$/, "")}\n${line}` : line, had ? "added to" : "saved", had?.key);
      }
      const value = (yield* text(2)).trim();
      if (value) return yield* save(topic, value, "saved", had?.key);
      if (opt.file !== undefined) return yield* die(`${opt.file} is empty: nothing to save in "${topic}"`);
      if (opt.ttl) return yield* die(`usage: kiwi memory TOPIC TEXT --ttl 7d (a note to keep for that long)`);
      return yield* read(topic);
    }),
};
