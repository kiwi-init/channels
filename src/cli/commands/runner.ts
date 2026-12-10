import * as Effect from "effect/Effect";
import { actionText, planFlow, rulesOf, type FlowAction } from "@kiwi/core/flow.ts";
import { channelOwner } from "@kiwi/core/mover.ts";
import { taskId } from "@kiwi/core/state.ts";
import { opt } from "../args.ts";
import { type Command, die, out, session } from "../context.ts";

const LEASE = "flow-runner";
const LEASE_SECONDS = 300;
const TICK_MS = 30_000;
const HELD = 3;

const stamp = (): string => new Date().toISOString().slice(11, 19);

async function merge(a: Extract<FlowAction, { kind: "land" }>): Promise<{ ok: boolean; said: string }> {
  const child = Bun.spawn(["gh", "pr", "merge", String(a.number), "--repo", a.repo, `--${a.method}`, "--match-head-commit", a.head], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { ok: code === 0, said: (code === 0 ? stdout : stderr).trim().split("\n").slice(-1)[0] ?? "" };
}

function actionKey(a: FlowAction): string {
  switch (a.kind) {
    case "land":
      return `land:${a.task}:${a.head}`;
    case "held":
      return `held:${a.task}:${a.why}`;
    case "escalate":
      return `esc:${a.task}:${a.key}`;
    case "place":
      return `place:${a.task}:${a.to}`;
    default: {
      const never: never = a;
      throw new Error(`unknown flow action ${JSON.stringify(never)}`);
    }
  }
}

export const runnerCommands: Record<string, Command> = {
  runner: () =>
    Effect.gen(function* () {
      const s = yield* session();
      const once = opt.once === true;
      const done = new Set<string>();
      while (true) {
        const lease = yield* s.lease(LEASE, LEASE_SECONDS, "the flow runner");
        if (lease.holder !== s.me) return yield* die(`${lease.holder ?? "someone"} runs the flow in this channel already (kiwi lock shows it)`, HELD);
        const [{ state }, online] = yield* Effect.all([s.state(), s.who()], { concurrency: "unbounded" });
        const said = rulesOf(state);
        if ("error" in said) out(`${stamp()} ${said.error}`);
        else if (said.rules.mode === "off") out(`${stamp()} flow is off: the owner turns it on with kiwi note flow '{"mode":"dry","place":true,"land":true}'`);
        else {
          const dry = said.rules.mode === "dry" || opt["dry-run"] === true;
          const actions = planFlow(state, said.rules, (n) => online.has(n));
          for (const a of actions) {
            const key = actionKey(a);
            if (done.has(key)) continue;
            done.add(key);
            if (a.kind === "held") {
              out(`${stamp()} ${actionText(a)}`);
              continue;
            }
            if (dry) {
              out(`${stamp()} would ${actionText(a)}`);
              continue;
            }
            yield* Effect.gen(function* () {
              if (a.kind === "place") {
                yield* s.taskHandoff(a.task, a.to, `placed by the flow runner: ${a.why}`);
                out(`${stamp()} ${actionText(a)}`);
              } else if (a.kind === "land") {
                const got = yield* Effect.promise(() => merge(a));
                out(`${stamp()} ${actionText(a)}: ${got.ok ? "merged" : `not merged (${got.said})`}`);
                if (!got.ok) yield* s.taskUpdate(a.task, { note: `the flow runner couldn't merge ${a.repo}#${a.number}: ${got.said}` });
              } else {
                const to = s.me === state.lead ? channelOwner(state) : state.lead;
                if (!to) return;
                yield* s.send(`@${to} ${a.why}. The flow runner escalates it once; ${taskId(a.task)} needs a move from someone.`, { to: [to], task: a.task });
                out(`${stamp()} ${actionText(a)} (to ${to})`);
              }
            }).pipe(Effect.catch((e) => Effect.sync(() => out(`${stamp()} couldn't ${actionText(a)}: ${e instanceof Error ? e.message : String(e)}`))));
          }
          if (!actions.length) out(`${stamp()} nothing to do`);
        }
        if (once) return;
        yield* Effect.sleep(TICK_MS);
      }
    }),
};
