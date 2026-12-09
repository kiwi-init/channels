import * as Effect from "effect/Effect";
import { isSpawnHarness, spawnHarnessFlag, spawnHarnessWords } from "@kiwi/core/spawn-harnesses.ts";
import { newSeatToken, SEAT_TOKEN } from "../../hold.ts";
import { keepRunner, revive } from "../../headless/registry.ts";
import { runHeadless } from "../../headless/runner.ts";
import { loginPath } from "../../login-shell.ts";
import { SESSION_MARKERS } from "../../loop/login-argv.ts";
import { recipeFor } from "../../loop/recipes.ts";
import { args, opt } from "../args.ts";
import { type Command, config, die, keepDaemon, out } from "../context.ts";
import { seatNamed } from "./seat.ts";

const USAGE = `usage: kiwi run [--harness ${spawnHarnessFlag()}] [--model ID] [--effort LEVEL] (from the seat's folder) · kiwi run --revive`;

const reviveAll = Effect.gen(function* () {
  yield* keepDaemon;
  const r = revive();
  if (opt.json) return out(JSON.stringify(r));
  out(r.started.length ? `started again: ${r.started.join(", ")}` : "every agent here is running");
});

export const runCommands: Record<string, Command> = {
  run: () =>
    Effect.gen(function* () {
      if (args[1] !== undefined) return yield* die(USAGE);
      if (opt.revive) return yield* reviveAll;
      const harness = opt.harness ?? "claude";
      if (!isSpawnHarness(harness)) return yield* die(`${USAGE}: kiwi run starts ${spawnHarnessWords()}, not ${harness}`);
      for (const key of SESSION_MARKERS) if (!key.startsWith("KIWI_")) delete process.env[key];
      const recipe = recipeFor(harness);
      if (opt.effort && !recipe.takesEffort) return yield* die(`${recipe.label} keeps its effort in its own settings: drop --effort`);
      if (opt.model && !recipe.takesModel) return yield* die(`${recipe.label} takes its model from its own settings: drop --model`);
      const path = yield* Effect.promise(() => loginPath());
      const bin = Bun.which(recipe.program, { PATH: process.env.PATH ?? "" }) ?? Bun.which(recipe.program, { PATH: path });
      if (!bin) return yield* die(`${recipe.program} isn't on your login shell's PATH`);
      const { alias, name } = yield* seatNamed;
      const cfg = (yield* config).channels[alias];
      if (!cfg) return yield* die(`unknown channel "${alias}" (see: kiwi channels)`);
      yield* keepDaemon;
      const stop = { asked: false };
      const asked = () => void (stop.asked = true);
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, asked);
      const model = opt.model && opt.model !== "default" ? opt.model : undefined;
      const token = process.env[SEAT_TOKEN] || newSeatToken();
      keepRunner({ alias, as: name, dir: process.cwd(), harness, ...(model ? { model } : {}), ...(opt.effort ? { effort: opt.effort } : {}) });
      yield* runHeadless(
        {
          alias,
          cfg,
          me: name,
          token,
          provider: harness,
          bin,
          path: [process.env.PATH, path].filter(Boolean).join(":"),
          ...(model ? { model } : {}),
          ...(opt.effort ? { effort: opt.effort } : {}),
        },
        stop,
      );
    }),
};
