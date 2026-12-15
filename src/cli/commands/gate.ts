import * as Effect from "effect/Effect";
import { gateHead, gateNote } from "@kiwi/core/flow.ts";
import { inlineText } from "@kiwi/core/membership.ts";
import { parseDuration } from "@kiwi/core/format.ts";
import { parseTaskId, taskId } from "@kiwi/core/state.ts";
import { spanText } from "@kiwi/core/steps.ts";
import { args, opt } from "../args.ts";
import { type Command, die, out, session } from "../context.ts";

const DEFAULT_TIMEOUT = "30m";
const FAILED = 1;
const TAIL = 300;
const NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;

type Outcome = { ok: boolean; detail: string };

const tail = (text: string): string => {
  const t = text.trim().split("\n").slice(-3).join(" / ");
  return t.length > TAIL ? `…${t.slice(-TAIL)}` : t;
};

const GRACE_MS = 2_000;

/** Ends the command's whole process group: `sh -c "npm test"` leaves npm and its workers running if only sh is killed, and they hold the output open. */
function stopGroup(child: Bun.Subprocess, signal: NodeJS.Signals): void {
  try {
    if (process.platform === "win32") throw new Error("no process groups");
    process.kill(-child.pid, signal);
  } catch {
    // Already gone, or no process groups here: stop the shell at least.
    child.kill(signal);
  }
}

async function runCommand(command: string, ms: number, limit: string): Promise<Outcome> {
  const child = Bun.spawn(["sh", "-c", command], { stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true });
  let late = false;
  let hard: ReturnType<typeof setTimeout> | undefined;
  const timer = setTimeout(() => {
    late = true;
    stopGroup(child, "SIGTERM");
    hard = setTimeout(() => stopGroup(child, "SIGKILL"), GRACE_MS);
  }, ms);
  // Its own group no longer hears Ctrl-C or a stop meant for kiwi gate, so pass those on before going.
  const passOn = (signal: NodeJS.Signals) => {
    stopGroup(child, signal);
    process.exit(128 + (signal === "SIGINT" ? 2 : signal === "SIGHUP" ? 1 : 15));
  };
  const stops = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((signal) => [signal, () => passOn(signal)] as const);
  for (const [signal, on] of stops) process.on(signal, on);
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  for (const [signal, on] of stops) process.off(signal, on);
  clearTimeout(timer);
  clearTimeout(hard);
  const said = tail(code === 0 ? stdout : stderr || stdout);
  if (late) return { ok: false, detail: `timed out after ${limit}${said ? `: ${said}` : ""}` };
  return { ok: code === 0, detail: `exit ${code}${said ? `: ${said}` : ""}` };
}

async function fetchUrl(url: string, ms: number): Promise<Outcome> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(ms), redirect: "follow" });
    return { ok: res.ok, detail: `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

export const gateCommands: Record<string, Command> = {
  gate: () =>
    Effect.gen(function* () {
      const name = args[1];
      const usage = 'usage: kiwi gate NAME --task T7 (--run "command" | --link https://… | --result pass|fail ["detail"]) [--timeout 30m]';
      if (!name || !NAME.test(name)) return yield* die(usage);
      const id = opt.task === undefined ? null : parseTaskId(opt.task);
      if (id === null) return yield* die(usage);
      const command = opt.run?.length === 1 ? opt.run[0] : undefined;
      const link = opt.link?.length === 1 ? opt.link[0] : undefined;
      if ((opt.run?.length ?? 0) > 1 || (opt.link?.length ?? 0) > 1) return yield* die(usage);
      const ways = [command, link, opt.result].filter((x) => x !== undefined).length;
      if (ways !== 1) return yield* die(usage);
      if (opt.result !== undefined && opt.result !== "pass" && opt.result !== "fail") return yield* die(usage);
      if (link !== undefined && !/^https?:\/\//.test(link)) return yield* die("--link takes an http or https address");
      const s = yield* session();
      const { state } = yield* s.state();
      const task = state.tasks.get(id);
      if (!task) return yield* die(`no task ${taskId(id)}`);
      const head = gateHead(state, task);
      const limit = opt.timeout ?? DEFAULT_TIMEOUT;
      const ms = parseDuration(limit) * 1000;
      const started = Date.now();
      let outcome: Outcome;
      if (opt.result !== undefined) outcome = { ok: opt.result === "pass", detail: inlineText(args.slice(2).join(" ").trim() || "reported", 200) };
      else {
        yield* s.taskWait(id, { reason: `gate ${name}: running`, until: started + ms });
        outcome = yield* Effect.promise(() => (command !== undefined ? runCommand(command, ms, limit) : fetchUrl(link ?? "", ms)));
      }
      const fresh = (yield* s.state()).state.tasks.get(id);
      if (fresh?.wait) yield* s.taskWait(id, "end");
      const took = opt.result === undefined ? ` in ${spanText(Date.now() - started)}` : "";
      const note = gateNote(name, outcome.ok, head, `${took} (${outcome.detail})`);
      yield* s.taskUpdate(id, { note });
      out(`${taskId(id)}: ${note}`);
      if (!outcome.ok) return yield* die(`gate ${name} failed`, FAILED);
    }),
};
