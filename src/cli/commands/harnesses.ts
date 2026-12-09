import * as Effect from "effect/Effect";
import { opt } from "../args.ts";
import { type Command, out } from "../context.ts";

export const harnessCommands: Record<string, Command> = {
  harnesses: () =>
    Effect.gen(function* () {
      const { daemonHarnesses, ensureDaemon } = yield* Effect.promise(() => import("../../daemon.ts"));
      const { inventoryText, withKits } = yield* Effect.promise(() => import("../../harness-inventory.ts"));
      yield* Effect.promise(() => ensureDaemon());
      const told = yield* Effect.promise(() => daemonHarnesses());
      const rows = told.some((r) => r.kit) ? told : yield* Effect.promise(() => withKits(told));
      out(opt.json ? JSON.stringify(rows) : inventoryText(rows));
    }),
};
