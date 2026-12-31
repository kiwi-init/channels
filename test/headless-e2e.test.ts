import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { endWords } from "@kiwi/core/finished.ts";
import { fold, rosterOf } from "@kiwi/core/state.ts";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as join_ } from "node:path";
import { createHeadlessE2e, type HeadlessE2e } from "./headless-e2e.ts";

setDefaultTimeout(90_000);

let env: HeadlessE2e | null = null;

afterEach(async () => {
  if (!env) return;
  const current = env;
  env = null;
  await current.close();
});

async function stopDaemonAndRunner(e: HeadlessE2e, handle: string): Promise<void> {
  await e.stopDaemon();
  const ownRunner = e.seatHolder(handle);
  if (ownRunner !== null) process.kill(ownRunner, "SIGTERM");
  await e.until(() => e.liveAgents(handle).length === 0 && e.seatHolder(handle) === null, "runner and agent stopped");
}

describe("v2 headless lifecycle e2e harness", () => {
  test("coordinator starts, joins, reads an owner message and replies", async () => {
    env = await createHeadlessE2e({ stub: { autoListen: true, replyPrefix: "ack" } });
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    expect(coord.handle).toBe("clever-fox");
    // The runner notes the session when the harness reports it started, which can land just after the brief.
    await env.until(() => env!.readRunners().some((r) => r.as === "clever-fox" && typeof r.session === "string"), "coordinator session noted");

    const askSeq = await env.owner.ownerCh.send("Please plan the release", { kind: "msg" });
    await env.until(() => env!.events("clever-fox").some((e) => e.ev === "replied" && e.code === 0), "coordinator reply");
    expect(env.events("clever-fox").some((e) => e.ev === "listened" && e.out?.includes("Please plan the release"))).toBe(true);

    const { messages } = await env.owner.ownerCh.history(0);
    const reply = messages.find((m) => m.from === "clever-fox" && m.body.includes(`ack #${askSeq}`));
    expect(reply).toBeDefined();
    expect(env.readLog("clever-fox")).toContain("holding clever-fox");
  });

  test("coordinator spawns a worker in a git worktree and it joins on the lead invite", async () => {
    env = await createHeadlessE2e({ stub: { autoListen: true } });
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    const spawnEv = env.events(coord.handle).find((e) => e.ev === "spawn");
    expect(spawnEv?.token).toBeTruthy();

    const alias = Object.keys(env.readConfig().channels)[0]!;
    const spawned = await env.kiwi(["spawn", "--role", "coder", "--json"], {
      env: { KIWI_CHANNEL: alias, KIWI_AS: coord.handle, KIWI_SEAT_TOKEN: spawnEv!.token! },
    });
    expect([spawned.code, spawned.stderr]).toEqual([0, ""]);
    const worker = JSON.parse(spawned.stdout.trim().split("\n").at(-1) ?? "{}") as { handle: string; dir: string };
    expect(existsSync(worker.dir)).toBe(true);

    const lead = (await env.owner.ownerCh.members()).find((m) => m.name === coord.handle)!;
    await env.until(async () => (await env!.admitSpawned(lead.pk)) > 0, "worker admitted on lead invite");
    await env.until(() => env!.events(worker.handle).some((e) => e.ev === "input"), "worker initial brief");

    await env.owner.ownerCh.send(`@${worker.handle} run the build`, { kind: "msg", to: [worker.handle] });
    await env.until(() => env!.events(worker.handle).some((e) => e.ev === "listened" && e.out?.includes("run the build")), "worker received message");
  });

  test("the app's coordinator starts in a folder that already has seats in other channels", async () => {
    env = await createHeadlessE2e({ stub: { autoListen: true } });
    const file = join_(env.home, "config.json");
    const roomId = "ab".repeat(16);
    const before = JSON.parse(existsSync(file) ? readFileSync(file, "utf8") : "{}") as { channels?: Record<string, unknown>; bindings?: Record<string, unknown> };
    writeFileSync(
      file,
      JSON.stringify({
        ...before,
        channels: { ...before.channels, older: { roomId, ownerPk: "x", epoch: 0, keys: {}, relay: env.relayUrl, as: "someone" } },
        bindings: { ...before.bindings, [env.projectDir]: { alias: "older", as: "someone", plain: true, model: "default", at: Date.now() } },
      }),
    );
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    expect(env.readRunners().some((r) => r.as === coord.handle && r.alias !== "older")).toBe(true);
    expect(env.readLog(coord.handle)).toContain("holding clever-fox");
  });

  test("killing the agent child restarts and resumes the same session", async () => {
    env = await createHeadlessE2e();
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    const first = env.events(coord.handle).find((e) => e.ev === "spawn")!;
    expect(first.sid).toBeTruthy();

    const killed = env.killAgent(coord.handle, "SIGKILL");
    expect(killed).toContain(first.pid);

    const resumed = await env.until(() => env!.events(coord.handle).find((e) => e.ev === "spawn" && e.pid !== first.pid), "agent restarted with resumed session");
    expect(resumed.isResume).toBe(true);
    expect(resumed.sid).toBe(first.sid);
  });

  test("killing kiwi run and stopping the daemon revives the agent and resumes its session", async () => {
    env = await createHeadlessE2e();
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    const first = env.events(coord.handle).find((e) => e.ev === "spawn")!;
    const oldRunner = env.seatHolder(coord.handle);
    expect(oldRunner).not.toBeNull();

    await env.stopDaemon();
    env.killRunner(coord.handle, "SIGKILL");
    env.killAgent(coord.handle, "SIGKILL");
    await env.until(() => env!.liveAgents(coord.handle).length === 0 && env!.seatHolder(coord.handle) === null, "runner and agent dead");

    await env.revive();

    const back = await env.until(() => env!.events(coord.handle).find((e) => e.ev === "spawn" && e.pid !== first.pid), "revived agent spawned");
    expect(back.isResume).toBe(true);
    expect(back.sid).toBe(first.sid);
    expect(env.seatHolder(coord.handle)).not.toBeNull();
  });

  test("a shutdown of the daemon, as at SIGTERM, keeps the agent, and revive brings it back on its session", async () => {
    env = await createHeadlessE2e();
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    const first = env.events(coord.handle).find((e) => e.ev === "spawn")!;
    expect(env.daemonPid()).not.toBeNull();
    await env.stopDaemon();
    // In TypeScript each agent has its own runner process, which the daemon's stop doesn't end;
    // the Rust daemon hosts the agent itself, so there is no separate runner to signal.
    const runner = env.seatHolder(coord.handle);
    if (runner !== null) process.kill(runner, "SIGTERM");
    await env.until(() => env!.liveAgents(coord.handle).length === 0 && env!.seatHolder(coord.handle) === null, "runner and agent stopped");
    expect(env.readRunners().some((r) => r.as === coord.handle)).toBe(true);

    await env.revive();
    const back = await env.until(() => env!.events(coord.handle).find((e) => e.ev === "spawn" && e.pid !== first.pid), "revived agent spawned");
    expect([back.isResume, back.sid]).toEqual([true, first.sid]);
  });

  test.skipIf(!process.env["KIWI_PARITY_BIN"])("an agent brought back by a new daemon isn't woken by its own messages", async () => {
    env = await createHeadlessE2e();
    const { handle, dir } = await env.spawnCoordinator({ handle: "clever-fox" });
    const inputs = () => env!.events(handle).filter((e) => e.ev === "input").length;
    await Bun.sleep(2_000);
    await stopDaemonAndRunner(env, handle);

    const before = inputs();
    const say = (words: string) => env!.kiwi(["send", words], { cwd: dir, env: { KIWI_AS: handle } });
    expect(await say("my own words")).toMatchObject({ code: 0 });
    await Bun.sleep(3_000);
    expect(await say("my own words again")).toMatchObject({ code: 0 });
    await Bun.sleep(4_000);
    expect(inputs()).toBe(before);

    await env.owner.ownerCh.send("words of a person", { kind: "msg" });
    await env.until(() => env!.events(handle).some((e) => e.ev === "listened" && e.out?.includes("words of a person")), "a person's message read");
  });

  test("an agent brought back by a new daemon reads what came while there was none", async () => {
    env = await createHeadlessE2e();
    const { handle, dir } = await env.spawnCoordinator({ handle: "clever-fox" });
    await Bun.sleep(2_000);
    await stopDaemonAndRunner(env, handle);

    await env.owner.ownerCh.send("sent while the daemon was away", { kind: "msg" });
    await env.kiwi(["status"], { cwd: dir });
    await env.until(() => env!.events(handle).some((e) => e.ev === "listened" && e.out?.includes("sent while the daemon was away")), "missed message read");
  });

  test("stopping an agent's kiwi run forgets the agent, so it isn't started again", async () => {
    env = await createHeadlessE2e();
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    const alias = Object.keys(env.readConfig().channels)[0]!;
    const stopped = await env.kiwi(["run", "--stop", "-c", alias, "--as", coord.handle]);
    expect(stopped.code).toBe(0);
    await env.until(() => env!.liveAgents(coord.handle).length === 0 && env!.seatHolder(coord.handle) === null, "runner and agent stopped");

    expect(env.readRunners().some((r) => r.as === coord.handle)).toBe(false);
    expect((await env.revive()).started).toEqual([]);
  });

  test("kiwi run --stop stops the agent and forgets it", async () => {
    env = await createHeadlessE2e();
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    const alias = Object.keys(env.readConfig().channels)[0]!;

    const stopped = await env.kiwi(["run", "--stop", "-c", alias, "--as", coord.handle]);
    expect([stopped.code, stopped.stderr]).toEqual([0, ""]);
    expect(stopped.stdout).toContain("stopped clever-fox");
    expect(env.seatHolder(coord.handle)).toBeNull();
    await env.until(() => env!.liveAgents(coord.handle).length === 0, "agent stopped");
    expect(env.readRunners().some((r) => r.as === coord.handle)).toBe(false);
    expect((await env.revive()).started).toEqual([]);
    const state = fold((await env.owner.ownerCh.history(0)).messages, rosterOf(await env.owner.ownerCh.members()), Date.now());
    expect(state.lead).toBe(coord.handle);
    expect(endWords(state, coord.handle)).toBe("stopped");

    const again = await env.kiwi(["run", "--stop", "-c", alias, "--as", coord.handle]);
    expect([again.code, again.stdout.trim()]).toEqual([0, "clever-fox in " + alias + " isn't running"]);
  });

  test("T686: kiwi run --switch restarts the agent in its seat on the harness and model asked for", async () => {
    env = await createHeadlessE2e({ stub: { autoListen: true } });
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    const alias = Object.keys(env.readConfig().channels)[0]!;
    await env.until(() => env!.events(coord.handle).some((e) => e.ev === "listened"), "first turn listened");

    const wrong = await env.kiwi(["run", "--switch", "nope", "-c", alias, "--as", coord.handle]);
    expect(wrong.code).not.toBe(0);
    expect(wrong.stderr).toContain("kiwi run --switch takes");

    const switched = await env.kiwi(["run", "--switch", "claude", "-c", alias, "--as", coord.handle, "--model", "claude-sonnet-4-6", "--json"]);
    expect([switched.code, switched.stderr]).toEqual([0, ""]);
    expect(JSON.parse(switched.stdout.trim().split("\n").at(-1) ?? "{}")).toEqual({ handle: coord.handle, alias, harness: "claude", started: true });
    expect(env.readRunners().find((r) => r.as === coord.handle)).toMatchObject({ harness: "claude", model: "claude-sonnet-4-6" });
    await env.until(
      () =>
        env!
          .events(coord.handle)
          .filter((e) => e.ev === "spawn")
          .some((e) => e.argv?.includes("claude-sonnet-4-6")),
      "restarted on the new model",
    );
    expect(env.liveAgents(coord.handle)).toHaveLength(1);
  });

  test("T705: the coordinator ends a spawned agent once its task is done, and revive leaves it ended", async () => {
    env = await createHeadlessE2e({ stub: { autoListen: true } });
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    const leadToken = env.events(coord.handle).find((e) => e.ev === "spawn")!.token!;
    const alias = Object.keys(env.readConfig().channels)[0]!;
    const asLead = { KIWI_CHANNEL: alias, KIWI_AS: coord.handle, KIWI_SEAT_TOKEN: leadToken };
    const spawned = await env.kiwi(["spawn", "--role", "coder", "--json"], { env: asLead });
    expect([spawned.code, spawned.stderr]).toEqual([0, ""]);
    const worker = JSON.parse(spawned.stdout.trim().split("\n").at(-1) ?? "{}") as { handle: string; dir: string };
    const lead = (await env.owner.ownerCh.members()).find((m) => m.name === coord.handle)!;
    await env.until(async () => (await env!.admitSpawned(lead.pk)) > 0, "worker admitted on lead invite");
    await env.until(() => env!.events(worker.handle).some((e) => e.ev === "spawn" && e.token), "worker started");
    const asWorker = { KIWI_CHANNEL: alias, KIWI_AS: worker.handle, KIWI_SEAT_TOKEN: env.events(worker.handle).find((e) => e.ev === "spawn")!.token! };

    const ask = await env.owner.ownerCh.send("Please fix the readme", { kind: "msg" });
    const added = await env.kiwi(["task", "add", "Fix the readme", "--ask", String(ask), "--owner", worker.handle], { env: asLead });
    expect(added.code).toBe(0);
    const id = /T\d+/.exec(added.stdout)![0];
    const early = await env.kiwi(["status"], { env: asLead });
    expect(early.stdout).not.toContain("finished and still running");

    const started = await env.kiwi(["task", "start", id], { env: asWorker, cwd: worker.dir });
    expect([started.code, started.stderr, started.stdout]).toEqual([0, "", expect.any(String)]);
    const done = await env.kiwi(["task", "done", id], { env: asWorker, cwd: worker.dir });
    expect([done.code, done.stderr]).toEqual([0, ""]);
    await env.until(async () => (await env!.kiwi(["status"], { env: asLead })).stdout.includes(`@${worker.handle}: ${id} done`), "status lists the finished agent");

    writeFileSync(join_(worker.dir, "notes.md"), "draft\n");
    const dirty = await env.kiwi(["end", worker.handle, "T1 is done"], { env: asLead });
    expect(dirty.code).not.toBe(0);
    expect(dirty.stderr).toContain("ask it to push first");
    expect(env.seatHolder(worker.handle)).not.toBeNull();
    rmSync(join_(worker.dir, "notes.md"));

    const stranger = await env.kiwi(["end", coord.handle, "nothing left"], { env: asLead });
    expect(stranger.stderr).toContain("isn't yours to end");

    const ended = await env.kiwi(["end", worker.handle, "T1 is done, nothing left for it in the spec"], { env: asLead });
    expect([ended.code, ended.stderr]).toEqual([0, ""]);
    await env.until(() => env!.seatHolder(worker.handle) === null && env!.liveAgents(worker.handle).length === 0, "worker stopped");
    expect(env.readRunners().some((r) => r.as === worker.handle)).toBe(false);
    expect((await env.revive()).started).not.toContain(worker.handle);
    expect(env.seatHolder(worker.handle)).toBeNull();

    const { messages } = await env.owner.ownerCh.history(0);
    expect(messages.some((m) => m.from === coord.handle && m.body === `Ended @${worker.handle}: T1 is done, nothing left for it in the spec`)).toBe(true);
    const fact = await env.kiwi(["note", `ended.${worker.handle}`], { env: asLead });
    expect(fact.stdout).toContain("T1 is done, nothing left for it in the spec");
    expect((await env.kiwi(["status"], { env: asLead })).stdout).not.toContain("finished and still running");
  });

  test.skipIf(!process.env["KIWI_PARITY_BIN"])("an agent a person stops is noted as stopped until it runs again, the coordinator too", async () => {
    env = await createHeadlessE2e({ stub: { autoListen: true } });
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    const alias = Object.keys(env.readConfig().channels)[0]!;
    const asLead = { KIWI_CHANNEL: alias, KIWI_AS: coord.handle, KIWI_SEAT_TOKEN: env.events(coord.handle).find((e) => e.ev === "spawn")!.token! };
    const spawned = await env.kiwi(["spawn", "--role", "coder", "--json"], { env: asLead });
    const worker = JSON.parse(spawned.stdout.trim().split("\n").at(-1) ?? "{}") as { handle: string; dir: string };
    const lead = (await env.owner.ownerCh.members()).find((m) => m.name === coord.handle)!;
    await env.until(async () => (await env!.admitSpawned(lead.pk)) > 0, "worker admitted on lead invite");
    await env.until(() => env!.events(worker.handle).some((e) => e.ev === "spawn" && e.token), "worker started");
    const noted = async (name: string) => {
      const { messages } = await env!.owner.ownerCh.history(0);
      return messages.flatMap((m) => (m.ev && "key" in m.ev && m.ev.key === `ended.${name}` ? [m.ev.op] : []));
    };

    expect((await env.kiwi(["run", "--stop", "-c", alias, "--as", worker.handle])).code).toBe(0);
    expect(await noted(worker.handle)).toEqual(["fact.set"]);

    const again = await env.kiwi(["run", "--harness", "claude", "-c", alias, "--as", worker.handle], { cwd: worker.dir });
    expect([again.code, again.stderr]).toEqual([0, ""]);
    await env.until(async () => (await noted(worker.handle)).length === 2, "its end cleared");
    expect(await noted(worker.handle)).toEqual(["fact.set", "fact.del"]);

    const ended = await env.kiwi(["agent", "end", worker.handle], { env: asLead });
    expect([ended.code, ended.stderr]).toEqual([0, ""]);
    await env.until(async () => (await noted(worker.handle)).length === 3, "its end noted without a reason");
    const started = await env.kiwi(["run", "--harness", "claude", "-c", alias, "--as", worker.handle], { cwd: worker.dir });
    expect([started.code, started.stderr]).toEqual([0, ""]);
    await env.until(async () => (await noted(worker.handle)).length === 4, "its start clears the end");
    expect(await noted(worker.handle)).toEqual(["fact.set", "fact.del", "fact.set", "fact.del"]);

    expect((await env.kiwi(["run", "--stop", "-c", alias, "--as", coord.handle])).code).toBe(0);
    expect(await noted(coord.handle)).toEqual(["fact.set"]);
    expect((await env.revive()).started).toEqual([]);

    await env.owner.ownerCh.send("Written while you were stopped", { kind: "msg" });

    const restarted = await env.kiwi(["run", "--switch", "claude", "-c", alias, "--as", coord.handle]);
    expect([restarted.code, restarted.stderr]).toEqual([0, ""]);
    await env.until(async () => (await noted(coord.handle)).length === 2, "the coordinator's stop cleared");
    expect(await noted(coord.handle)).toEqual(["fact.set", "fact.del"]);
    await env.until(() => env!.liveAgents(coord.handle).length === 1, "the coordinator runs again");
    await env.until(() => env!.events(coord.handle).some((e) => e.ev === "listened" && e.out?.includes("Written while you were stopped")), "the coordinator reads what came while it was stopped");
  });

  test.skipIf(!process.env["KIWI_PARITY_BIN"])(
    "a stop is cleared once the relay is back, when the agent was started without it",
    async () => {
      env = await createHeadlessE2e({ stub: { autoListen: true } });
      const coord = await env.spawnCoordinator({ handle: "clever-fox" });
      const alias = Object.keys(env.readConfig().channels)[0]!;
      const stopped = async () => {
        const state = fold((await env!.owner.ownerCh.history(0)).messages, rosterOf(await env!.owner.ownerCh.members()), Date.now());
        return endWords(state, coord.handle) === "stopped";
      };
      expect((await env.kiwi(["run", "--stop", "-c", alias, "--as", coord.handle])).code).toBe(0);
      expect(await stopped()).toBe(true);

      await env.stopRelay();
      const restarted = await env.kiwi(["run", "--switch", "claude", "-c", alias, "--as", coord.handle]);
      expect([restarted.code, restarted.stderr]).toEqual([0, ""]);
      await env.startRelay();
      expect(await stopped()).toBe(true);
      await env.until(async () => !(await stopped()), "the stop is cleared after the relay is back", 90_000);
      expect(env.seatHolder(coord.handle)).not.toBeNull();
    },
    180_000,
  );

  test("T705: kiwi end waits for the agent's turn to end before it stops it", async () => {
    env = await createHeadlessE2e({ stub: { autoListen: true } });
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    const alias = Object.keys(env.readConfig().channels)[0]!;
    const asLead = { KIWI_CHANNEL: alias, KIWI_AS: coord.handle, KIWI_SEAT_TOKEN: env.events(coord.handle).find((e) => e.ev === "spawn")!.token! };
    env.setStub({ autoListen: true, hangTurn: true });
    const spawned = await env.kiwi(["spawn", "--role", "coder", "--json"], { env: asLead });
    const worker = JSON.parse(spawned.stdout.trim().split("\n").at(-1) ?? "{}") as { handle: string };
    const lead = (await env.owner.ownerCh.members()).find((m) => m.name === coord.handle)!;
    await env.until(async () => (await env!.admitSpawned(lead.pk)) > 0, "worker admitted on lead invite");
    await env.until(() => env!.events(worker.handle).some((e) => e.ev === "input"), "worker mid-turn");

    const ended = await env.kiwi(["end", worker.handle, "the coordinator moved the work elsewhere"], { env: asLead });
    const unpushed = process.env["KIWI_PARITY_BIN"] ? [`its commits are only on branch kiwi/${worker.handle} there: that repository has no remote`] : [];
    expect([ended.code, ended.stdout.trim().split("\n")]).toEqual([0, [`@${worker.handle} ends as soon as its turn does: the coordinator moved the work elsewhere`, ...unpushed]]);
    const runner = env.seatHolder(worker.handle);
    expect(runner).not.toBeNull();
    expect(env.liveAgents(worker.handle).length).toBeGreaterThan(0);

    env.killAgent(worker.handle);
    await env.until(() => env!.seatHolder(worker.handle) === null, "worker stops once its turn ends");
    expect(env.liveAgents(worker.handle)).toEqual([]);
    expect((await env.revive()).started).not.toContain(worker.handle);
  });

  test("a session that can't be resumed is dropped at once, from runners.json too, and a fresh one starts", async () => {
    env = await createHeadlessE2e();
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    const first = env.events(coord.handle).find((e) => e.ev === "spawn")!;
    env.setStub({ failResume: true });
    env.killAgent(coord.handle, "SIGKILL");

    await env.until(() => env!.events(coord.handle).some((e) => e.ev === "spawn" && e.isResume && e.pid !== first.pid), "resume tried");
    await env.until(() => env!.readRunners().find((r) => r.as === coord.handle && r.session !== first.sid), "dead session cleared", 10_000);
    const fresh = await env.until(() => env!.events(coord.handle).find((e) => e.ev === "spawn" && !e.isResume && e.pid !== first.pid), "fresh session started", 20_000);
    await env.until(() => env!.readRunners().find((r) => r.as === coord.handle && r.session === fresh.sid), "fresh session kept", 10_000);
    expect(env.events(coord.handle).filter((e) => e.ev === "spawn" && e.isResume)).toHaveLength(1);
  });

  test("when no agent's machine has what a task needs, the coordinator's invite asks the owner in Needs you, and an agent elsewhere joins on it", async () => {
    env = await createHeadlessE2e();
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    const token = env.events(coord.handle).find((e) => e.ev === "spawn")!.token!;
    const alias = Object.keys(env.readConfig().channels)[0]!;
    const asLead = { env: { KIWI_CHANNEL: alias, KIWI_AS: coord.handle, KIWI_SEAT_TOKEN: token } };
    const os = ({ darwin: "macos", win32: "windows" } as Record<string, string>)[process.platform] ?? "linux";

    const askSeq = await env.owner.ownerCh.send("Ship the build for the other OS", { kind: "msg" });
    const added = await env.kiwi(["task", "add", "Ship the build for the other OS", "--ask", String(askSeq)], asLead);
    expect([added.code, added.stderr]).toEqual([0, ""]);
    const id = /\bT(\d+)\b/.exec(added.stdout)![1]!;
    const here = await env.until(async () => {
      const r = await env!.kiwi(["invite", "--needs", os, "--task", `T${id}`], asLead);
      return r.stdout.includes("already has") && r;
    }, "the coordinator's card");
    expect([here.code, here.stdout.trim()]).toEqual([0, `@clever-fox already has ${os}: kiwi task assign T${id} clever-fox (--force invites one more anyway)`]);

    const asked = await env.kiwi(["invite", "--needs", `Quantum-Rig,${os}`, "--task", `T${id}`], asLead);
    expect([asked.code, asked.stderr]).toEqual([0, ""]);
    expect(asked.stdout).toMatch(new RegExp(`^#\\d+ asks owner for a machine with quantum-rig, holding T${id} in Needs you\\. The agent joins as @[a-z]+-[a-z]+\\.$`, "m"));

    const { messages } = await env.owner.ownerCh.history(0);
    const ask = messages.find((m) => m.step && m.holds?.includes(Number(id)));
    expect(ask?.body).toBe(`T${id} needs a machine with quantum-rig, and no agent here has it`);
    const join = ask!.step!.run![0]!;
    expect(join).toContain("--nick 'Quantum-rig agent'");
    const invite = /--invite (\S+)/.exec(join)![1]!;

    const elsewhere = mkdtempSync(join_(tmpdir(), "kiwi-elsewhere-"));
    try {
      const joining = env.kiwi(["join", env.owner.code, "--invite", invite, "--nick", "Quantum-rig agent", "--harness", "claude", "--model", "claude-opus-4-6", "--timeout", "60s"], {
        cwd: elsewhere,
        env: { KIWI_HOME: join_(elsewhere, "home") },
      });
      const lead = (await env.owner.ownerCh.members()).find((m) => m.name === coord.handle)!;
      await env.until(async () => (await env!.admitSpawned(lead.pk)) > 0, "the invited agent admitted on the lead's invite");
      const joined = await joining;
      expect(joined.code).toBe(0);
      const handle = /joins as @(\S+)\.$/m.exec(asked.stdout)![1]!;
      const member = (await env.owner.ownerCh.members()).find((m) => m.name === handle);
      expect(member?.active).toBe(true);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  test("restarting the relay on the same port preserves history and accepts new messages", async () => {
    env = await createHeadlessE2e({ delegate: true });
    expect(env.computer).not.toBeNull();
    const firstSeq = await env.owner.ownerCh.send("before relay restart", { kind: "msg" });

    await env.restartRelay(150);

    const secondSeq = await env.owner.ownerCh.send("after relay restart", { kind: "msg" });
    expect(secondSeq).toBeGreaterThan(firstSeq);
    const { messages } = await env.owner.ownerCh.history(0);
    expect(messages.some((m) => m.seq === firstSeq && m.body === "before relay restart")).toBe(true);
    expect(messages.some((m) => m.seq === secondSeq && m.body === "after relay restart")).toBe(true);
  });
});
