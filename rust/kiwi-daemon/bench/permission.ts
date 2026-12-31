// End to end check of Claude Code's permission hook against a real relay: a local bun
// relay, a channel whose agent "dev" belongs to the person bea, the Rust daemon answering
// `channels hook permission`. The hook asks bea in the channel; her signed Allow comes back
// as Claude Code's allow, and a Deny says who denied it.
//
//   bun rust/kiwi-daemon/bench/permission.ts <path to the channels binary>
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateIdentity } from "../../../packages/core/src/identity.ts";
import { permissionReply } from "../../../packages/core/src/permission-answers.ts";
import type { Message } from "../../../packages/core/src/protocol.ts";
import { fold } from "../../../packages/core/src/state.ts";
import { startRelay } from "../../../src/relay/bun.ts";
import { joinAgent, joinPerson, pairComputer, setupChannel } from "../../../test/owner.ts";

const bin = process.argv[2]!;
const safe = (s: string) => [...s].map((c) => (/[a-z0-9_.-]/.test(c) ? c : `~${c.codePointAt(0)!.toString(16)}~`)).join("");

const data = mkdtempSync(join(tmpdir(), "kiwi-perm-"));
const server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir: join(data, "relay") });
const relay = server.url.origin;
const home = join(data, "home");
const work = join(data, "work");
mkdirSync(work, { recursive: true });
const s = await setupChannel(relay, { ownerName: "ada" });
const bea = await generateIdentity("bea-person");
const human = (await joinPerson(s, "bea", bea)).ch;
const dev = await joinAgent(s, "dev", await pairComputer(bea));
mkdirSync(join(home, "identities", safe(s.roomId)), { recursive: true });
writeFileSync(join(home, "identities", safe(s.roomId), "dev.json"), JSON.stringify(dev.id));
const access = (dev.ch as unknown as { access: object }).access;
writeFileSync(
  join(home, "config.json"),
  JSON.stringify({ channels: { perm: { ...access, relay, code: s.code, as: "dev" } }, bindings: { [work]: { alias: "perm", as: "dev", harness: "claude", session: "s1", at: Date.now() } } }),
);

const proc = Bun.spawn([bin, "daemon", "run", "--home", home], { stderr: "inherit" });
for (let i = 0; i < 100; i++) {
  try {
    readFileSync(join(home, "daemon.token"));
    break;
  } catch {
    await Bun.sleep(50);
  }
}
const env = { ...process.env, CHANNELS_HOME: home, KIWI_HOME: home, CLAUDECODE: "1", CLAUDE_PID: String(process.pid) };

let calls = 0;
const ask = (command: string) => {
  const transcript = join(data, `t${calls}.jsonl`);
  const id = `toolu_${String(calls++).padStart(4, "0")}`;
  const input = { command, description: "Create a file" };
  writeFileSync(transcript, JSON.stringify({ type: "assistant", message: { id: `msg_${id}`, content: [{ type: "tool_use", id, name: "Bash", input }] } }) + "\n");
  const stdin = JSON.stringify({ session_id: "s1", transcript_path: transcript, cwd: work, hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: input });
  const hook = Bun.spawn([bin, "hook", "permission", "--harness=claude"], { cwd: work, env, stdin: new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
  return { id, hook, out: new Response(hook.stdout).text(), err: new Response(hook.stderr).text() };
};

const theAsk = async (p: ReturnType<typeof ask>, command: string): Promise<Message> => {
  const end = Date.now() + 20_000;
  for (;;) {
    if (p.hook.exitCode !== null) throw new Error(`the hook exited ${p.hook.exitCode} before asking: ${await p.err}`);
    const m = (await human.history(0)).messages.find((x: Message) => x.from === "dev" && x.permission?.command === command);
    if (m) return m;
    if (Date.now() > end) throw new Error(`no ask for ${command}`);
    await Bun.sleep(300);
  }
};

const answer = async (m: Message, allow: boolean) => {
  const state = fold((await human.history(0)).messages, await human.members());
  return human.send(allow ? "A: Allow once" : "B: Deny", { to: [m.from], re: [m.seq], perm: permissionReply(m, allow, state)! });
};

const results: Record<string, unknown> = {};
for (const [command, allow] of [
  ["touch allowed.txt", true],
  ["touch denied.txt", false],
] as const) {
  const p = ask(command);
  const t = performance.now();
  const m = await theAsk(p, command);
  const asked = Math.round(performance.now() - t);
  const a = performance.now();
  await answer(m, allow);
  const code = await p.hook.exited;
  results[command] = { asked, answered: Math.round(performance.now() - a), code, out: await p.out, to: m.to, call: m.permission?.call === p.id, choices: m.choices };
}
proc.kill();
await proc.exited;
server.stop(true);
rmSync(data, { recursive: true, force: true });
console.log(JSON.stringify(results, null, 2));
const allowed = results["touch allowed.txt"] as { out: string; code: number };
const denied = results["touch denied.txt"] as { out: string };
const ok =
  allowed.code === 0 &&
  allowed.out === JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } }) &&
  JSON.parse(denied.out).hookSpecificOutput?.decision?.message === "Denied from the Kiwi app by bea";
if (!ok) {
  console.error("permission bench failed");
  process.exit(1);
}
process.exit(0);
