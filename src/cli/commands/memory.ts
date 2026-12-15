import * as Effect from "effect/Effect";
import { isTopic, MEMORY_FACT, MEMORY_MAX, memoryIndex, memoryOf, nearTopics, topicOf } from "@kiwi/core/memory.ts";
import { args, opt } from "../args.ts";
import { type Command, die, out, readSession, session } from "../context.ts";
import { text } from "../input.ts";

const USAGE = 'usage: kiwi memory [TOPIC [TEXT | --file note.md | --append "…" | --clear]]';

const list = Effect.gen(function* () {
  const s = yield* readSession();
  const notes = memoryOf((yield* s.state()).state.facts);
  if (!notes.length) return out('no project memory yet: save the first note with kiwi memory TOPIC --file note.md (or kiwi memory TOPIC "…")');
  out(memoryIndex(notes).join("\n"));
});

const read = (topic: string) =>
  Effect.gen(function* () {
    const s = yield* readSession();
    const facts = (yield* s.state()).state.facts;
    const f = facts.get(`${MEMORY_FACT}${topic}`);
    if (!f) {
      const near = nearTopics(
        topic,
        memoryOf(facts).map((n) => n.topic),
      );
      return yield* die(`no memory note "${topic}" yet${near.length ? `; did you mean ${near.join(", ")}?` : ""}: kiwi memory lists them`, 2);
    }
    out(f.value);
  });

const save = (topic: string, value: string, verb: string) =>
  Effect.gen(function* () {
    if (value.length > MEMORY_MAX) return yield* die(`"${topic}" would be ${value.length} characters, over the ${MEMORY_MAX} a note holds: split it into narrower topics`);
    const s = yield* session();
    yield* s.setFact(`${MEMORY_FACT}${topic}`, value);
    out(`${verb} memory note "${topic}" (${value.length} characters)`);
  });

export const memoryCommands: Record<string, Command> = {
  memory: () =>
    Effect.gen(function* () {
      const raw = args[1];
      if (raw === undefined) return yield* opt.clear || opt.append !== undefined ? die(USAGE) : list;
      const topic = topicOf(raw);
      if (!isTopic(topic)) return yield* die(`"${raw}" can't be a topic: use letters, numbers and dashes, like release-flow; ${USAGE}`);
      if (opt.clear) {
        const s = yield* session();
        if (!(yield* s.state()).state.facts.has(`${MEMORY_FACT}${topic}`)) return yield* die(`no memory note "${topic}" to forget`, 2);
        yield* s.delFact(`${MEMORY_FACT}${topic}`);
        return out(`forgot memory note "${topic}"`);
      }
      if (opt.append !== undefined) {
        const s = yield* readSession();
        const was = (yield* s.state()).state.facts.get(`${MEMORY_FACT}${topic}`)?.value;
        const line = opt.append.trim();
        if (!line) return yield* die(`--append takes the text to add; ${USAGE}`);
        return yield* save(topic, was ? `${was.replace(/\n+$/, "")}\n${line}` : line, was ? "added to" : "saved");
      }
      const value = (yield* text(2)).trim();
      if (value) return yield* save(topic, value, "saved");
      if (opt.file !== undefined) return yield* die(`${opt.file} is empty: nothing to save in "${topic}"`);
      return yield* read(topic);
    }),
};
