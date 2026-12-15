import * as Effect from "effect/Effect";
import { formatFact, parseDuration } from "@kiwi/core/format.ts";
import { isSettingKey, memoryOf } from "@kiwi/core/memory.ts";
import { args, opt } from "../args.ts";
import { type Command, die, out, readSession, session } from "../context.ts";
import { text } from "../input.ts";
import { memoryCommands, memoryList } from "./memory.ts";

// Notes are project memory: `kiwi note KEY …` is `kiwi memory KEY …`. Only the settings the app keeps under a key
// (role.*, route.*, flow, schedules, …) are still written here as they are.

const store = (key: string, value: string) =>
  Effect.gen(function* () {
    const s = yield* session();
    const ttl = opt.ttl ? parseDuration(opt.ttl) : undefined;
    yield* s.setFact(key, value, ttl);
    out(ttl ? `${key} = ${value} (for ${opt.ttl})` : `${key} = ${value}`);
  });

const setting = (key: string) =>
  Effect.gen(function* () {
    if (opt.clear) {
      const s = yield* session();
      if (!(yield* s.state()).state.facts.has(key)) return yield* die(`no setting "${key}" to clear`, 2);
      yield* s.delFact(key);
      return out(`cleared ${key}`);
    }
    const value = yield* text(2);
    if (value) return yield* store(key, value);
    if (opt.file !== undefined) return yield* die(`${opt.file} is empty: nothing to keep in "${key}"`);
    if (opt.ttl) return yield* die("usage: kiwi note KEY VALUE --ttl 7d (a value to keep for that long)");
    const f = (yield* (yield* readSession()).state()).state.facts.get(key);
    if (!f) return yield* die(`no setting "${key}"`, 2);
    out(f.value);
  });

const all = Effect.gen(function* () {
  const { facts } = (yield* (yield* readSession()).state()).state;
  const settings = [...facts.values()].filter((f) => isSettingKey(f.key)).sort((a, b) => a.key.localeCompare(b.key));
  if (memoryOf(facts).length || !settings.length) yield* memoryList;
  if (settings.length) out(["settings:", ...settings.map((f) => `  ${formatFact(f)}`)].join("\n"));
});

export const factCommands: Record<string, Command> = {
  note: () =>
    Effect.gen(function* () {
      const key = args[1];
      if (!key) return yield* opt.clear || opt.ttl ? die("usage: kiwi note KEY --clear, or kiwi note KEY VALUE --ttl 7d") : all;
      if (isSettingKey(key)) return yield* setting(key);
      return yield* memoryCommands.memory!();
    }),
};
