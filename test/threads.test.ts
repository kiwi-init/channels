// Agents in threads (T1460): what an agent says while doing a task goes
// to that task's thread, among the agents working it (and the lead); --main and --dm say where
// else; listening delivers your task threads and your direct thread, not other tasks' talk.
import { spawnOwned } from "./owned.ts";
import { kiwiCmd } from "./owner.ts";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRelay } from "../src/relay/bun.ts";

setDefaultTimeout(60_000);

const dataDir = mkdtempSync(join(tmpdir(), "kiwi-threads-relay-"));
const made: string[] = [dataDir];
let server: ReturnType<typeof startRelay> | undefined;
let relay = "";

beforeAll(() => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
  relay = server.url.origin;
});
afterAll(() => {
  server?.stop(true);
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

const scratch = (tag: string) => {
  const d = mkdtempSync(join(tmpdir(), `kiwi-threads-${tag}-`));
  made.push(d);
  return d;
};

function spawn(home: string, args: string[]) {
  return spawnOwned(kiwiCmd(args), { cwd: home, env: { ...process.env, KIWI_HOME: home, KIWI_RELAY: relay, KIWI_NO_HOOKS: "1" }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
}

async function ok(home: string, ...args: string[]): Promise<string> {
  const p = spawn(home, args);
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  if ((await p.exited) !== 0) throw new Error(`kiwi ${args.join(" ")}: ${err}`);
  return out;
}

async function said(home: string, ...args: string[]): Promise<{ out: string; err: string; code: number }> {
  const p = spawn(home, args);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}

async function fails(home: string, ...args: string[]): Promise<string> {
  const p = spawn(home, args);
  const err = await new Response(p.stderr).text();
  if ((await p.exited) === 0) throw new Error(`kiwi ${args.join(" ")} should have failed`);
  return err;
}

async function join_(owner: string, joiner: string, code: string, name: string) {
  const p = spawn(joiner, ["join", code, "--as", name]);
  let listed = "";
  for (let i = 0; i < 300 && !new RegExp(`\\d{3}-\\d{3}\\s+${name}\\b`).test(listed); i++) {
    listed = await ok(owner, "--as", "human", "requests");
    await Bun.sleep(50);
  }
  await ok(owner, "--as", "human", "approve", new RegExp(`(\\d{3}-\\d{3})\\s+${name}\\b`).exec(listed)![1]!, "--yes");
  expect(await p.exited).toBe(0);
}

describe("agents in threads", () => {
  test("a task's talk stays in its thread; main and direct threads are where you say", async () => {
    const owner = scratch("owner");
    const dev = scratch("dev");
    const dev2 = scratch("dev2");
    const code = /join code: (\S+)/.exec(await ok(owner, "create", "th", "--as", "lead"))![1]!;
    await join_(owner, dev, code, "dev");
    await join_(owner, dev2, code, "dev2");
    await ok(owner, "--as", "human", "role", "lead", "lead", "--yes");
    // Everyone catches up first, so what follows is all that's new.
    const want = /#(\d+)/.exec(await ok(owner, "--as", "human", "send", "the build is red"))![1]!;
    for (const h of [owner, dev, dev2]) await ok(h, "listen", "--now");
    await ok(owner, "--as", "lead", "listen", "--now");

    const added = await ok(owner, "--as", "lead", "task", "add", "fix the build", "--owner", "dev", "--ask", want);
    const task = /T(\d+)/.exec(added)![0];
    await ok(dev, "task", "start", task);
    // Doing one task: what dev says goes to its thread.
    expect(await ok(dev, "send", "found it: a stale lockfile")).toContain(`in ${task}'s thread`);
    expect(await ok(dev, "send", "--main", "build fixed soon")).not.toContain("thread");
    expect(await ok(dev2, "send", "--dm", "lead", "got a minute?")).toContain("to lead (direct)");

    const direct = await ok(dev, "send", "--dm", "dev2", "only for you: the lockfile was mine");
    expect(direct).toContain(`to dev2 (direct; to say it in ${task}'s thread: --to ${task})`);
    const aside = /#(\d+)/.exec(direct)![1]!;
    expect(JSON.parse(await ok(dev, "query", `select task, dm from messages where seq = ${aside}`))).toEqual({ task: null, dm: "dev2" });
    expect(await ok(dev, "send", "--to", "@dev2", "the lockfile is fixed")).toContain(`in ${task}'s thread, for dev2`);

    const leadHeard = await ok(owner, "--as", "lead", "listen", "--now");
    // The lead hears the task's thread, main, and its direct thread.
    expect(leadHeard).toContain(`[${task}]`);
    expect(leadHeard).toContain("found it: a stale lockfile");
    expect(leadHeard).toContain("[direct]");
    const dev2Heard = await ok(dev2, "listen", "--now");
    // dev2 isn't working the task: its thread's talk isn't for dev2.
    expect(dev2Heard).not.toContain("stale lockfile");
    // dev doesn't get dev2's direct thread with lead.
    expect(await ok(dev, "listen", "--now")).not.toContain("got a minute?");
    // Anyone can still read any place.
    expect(await ok(dev2, "log", "-n", "50")).toContain("stale lockfile");

    // One word says where: #general, a task, a direct thread; never two places.
    expect(await ok(dev, "send", "--to", "#general", "and in main")).not.toContain("thread");
    expect(await ok(dev2, "send", "--to", `${task}`, "watching it")).toContain(`in ${task}'s thread`);
    expect(await ok(dev2, "send", "--to", "@lead", "one more")).toContain("to lead (direct)");
    expect(await fails(dev2, "send", "--to", `@lead,${task}`, "both")).toContain("--to names one place");

    await ok(owner, "--as", "human", "room", "create", "design");
    const roomSent = await ok(dev, "send", "--to", "#design", "mockups are up");
    expect(roomSent).toContain("in #design");
    expect(roomSent).not.toContain("thread");
    const roomLine = (await ok(dev, "log", "-n", "50")).split("\n").find((l) => l.includes("mockups are up"));
    expect(roomLine).toContain("[#design]");
    expect(roomLine).not.toContain(`[${task}]`);
    expect(await ok(dev, "send", "still on the lockfile")).toContain(`in ${task}'s thread`);
    await ok(owner, "--as", "human", "room", "create", "ops");
    const parent = /#(\d+)/.exec(await ok(owner, "--as", "human", "send", "--room", "ops", "deploy at noon?"))![1]!;
    await ok(dev, "listen", "--now");
    const crossed = await fails(dev, "send", "--to", "#design", "--re", parent, "noon works");
    expect(crossed).toContain(`#${parent} is in #ops, and a reply stays in its message's room`);
    expect((await ok(dev, "log", "-n", "80")).includes("noon works")).toBe(false);
    expect(await ok(dev, "send", "--to", "#ops", "--re", parent, "noon works")).toContain("in #ops");

    // dev2, not on the task, asks in its thread: the answer in that conversation reaches dev2.
    const q = /#(\d+)/.exec(await ok(dev2, "send", "--task", task, "which lockfile?"))![1]!;
    await ok(dev, "send", "--re", q, "bun.lock");
    expect(await ok(dev2, "listen", "--now")).toContain("bun.lock");

    // Asking defaults to the task too; doing two tasks, nothing is guessed.
    expect(await ok(dev, "send", "--ask", "--to", "dev2", "can you review?")).toContain(`in ${task}'s thread`);
    const second = /T(\d+)/.exec(await ok(owner, "--as", "lead", "task", "add", "and the tests", "--owner", "dev", "--ask", want))![0];
    expect(await ok(dev, "send", `${second} needs the new runner`)).toContain(`in ${second}'s thread`);
    expect(await ok(dev, "send", "--to", "@dev2", `${second} needs the new runner`)).toContain(`in ${second}'s thread, for dev2`);
    await ok(dev, "task", "start", second);
    expect(await ok(dev, "send", "both under way")).toContain(`you're doing ${task} and ${second}, so say which with --to T7`);
  });

  test("a direct message to a person says beside the answer that everyone in the channel can read it", async () => {
    const owner = scratch("owner5");
    const dev = scratch("dev8");
    const dev2 = scratch("dev9");
    const code = /join code: (\S+)/.exec(await ok(owner, "create", "th5", "--as", "lead"))![1]!;
    await join_(owner, dev, code, "dev");
    await join_(owner, dev2, code, "dev2");
    const notice = "Everyone in the channel can read this.";
    const times = (text: string) => text.split(notice).length - 1;
    const seqOf = (out: string) => /#(\d+)/.exec(out)![1]!;
    const own = seqOf(await ok(dev, "send", "--dm", "human", "a word with you"));
    const theirs = seqOf(await ok(owner, "--as", "human", "send", "--dm", "dev", "one with you"));
    for (const way of [
      ["send", "--dm", "human", "there?"],
      ["send", "--to", "@human", "there?"],
      ["send", "--re", theirs, "yes"],
      ["reply", theirs, "yes"],
      ["reply", own, "and more"],
      ["send", "--re", own, "--to", "human", "and more"],
    ]) {
      const { out, err, code } = await said(dev, ...way);
      expect({ way, code, inOut: times(out), inErr: times(err) }).toEqual({ way, code: 0, inOut: 0, inErr: 1 });
    }
    const alone = await said(dev, "send", "--dm", "human", "--wait", "1s", "there?");
    expect({ code: alone.code, inOut: times(alone.out), inErr: times(alone.err), late: alone.err.split("no answer to").length - 1 }).toEqual({ code: 2, inOut: 0, inErr: 1, late: 1 });
    const unanswered = await said(dev, "send", "--dm", "human", "--wait", "1s", "--json", "anyone?");
    expect({ code: unanswered.code, out: unanswered.out, late: unanswered.err.split("no answer to").length - 1 }).toEqual({ code: 2, out: "", late: 1 });

    const waiting = said(dev, "send", "--dm", "human", "--wait", "30s", "--json", "still there?");
    let asked: string | undefined;
    for (let i = 0; i < 200 && !asked; i++) {
      asked = /#(\d+)[^\n]*still there\?/.exec(await ok(owner, "--as", "human", "log", "-n", "5"))?.[1];
      await Bun.sleep(50);
    }
    await ok(owner, "--as", "human", "reply", asked!, "yes,\nhere");
    const answered = await waiting;
    expect({ code: answered.code, inErr: times(answered.err) }).toEqual({ code: 0, inErr: 1 });
    const answers = answered.out
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line).body);
    expect(answers).toEqual(["yes,\nhere"]);

    const general = seqOf(await ok(owner, "--as", "human", "send", "hello all"));
    const between = seqOf(await ok(dev, "send", "--dm", "dev2", "between us"));
    for (const way of [
      ["send", "--main", "back to work"],
      ["reply", general, "hello"],
      ["send", "--re", general, "--to", "human", "hello you"],
      ["send", "--dm", "dev2", "between us again"],
      ["reply", between, "and again"],
    ]) {
      const { out, err, code } = await said(dev, ...way);
      expect({ way, code, times: times(out + err) }).toEqual({ way, code: 0, times: 0 });
    }
  });

  test("--dm NAME goes to the direct thread with that member, or nothing is sent (#3480)", async () => {
    const owner = scratch("owner3");
    const dev = scratch("dev4");
    const dev2 = scratch("dev5");
    const code = /join code: (\S+)/.exec(await ok(owner, "create", "th3", "--as", "lead"))![1]!;
    await join_(owner, dev, code, "dev");
    await join_(owner, dev2, code, "dev2");
    await ok(owner, "--as", "human", "role", "lead", "lead", "--yes");
    const seqOf = (out: string) => /#(\d+)/.exec(out)![1]!;
    const open = seqOf(await ok(owner, "--as", "human", "send", "the build is red"));
    const task = /T(\d+)/.exec(await ok(owner, "--as", "lead", "task", "add", "fix the build", "--owner", "dev", "--ask", open))![0];
    const other = /T(\d+)/.exec(await ok(owner, "--as", "lead", "task", "add", "and the tests", "--owner", "dev2", "--ask", open))![0];
    await ok(dev, "task", "start", task);
    const inTask = seqOf(await ok(dev, "send", "found it"));
    const aside = seqOf(await ok(dev, "send", "--dm", "dev2", "between us"));
    await ok(dev2, "listen", "--now");

    for (const [at, where] of [
      [inTask, `in ${task}'s thread`],
      [open, "in the main conversation"],
    ] as const) {
      const why = await fails(dev, "send", "--dm", "dev2", "--re", at, "KEEPSAFE");
      expect(why).toContain(`#${at} is ${where}`);
      expect(why).toContain("leave out --dm to answer there, or leave out --re to write to dev2 directly; nothing was sent");
    }
    expect(await fails(dev, "send", "--dm", "lead", "--re", aside, "KEEPSAFE")).toContain(`#${aside} is in your direct thread with dev2`);
    expect(await fails(dev, "send", "--dm", "dev2", "--re", `${aside},${inTask}`, "KEEPSAFE")).toContain(`#${inTask} is in ${task}'s thread`);
    for (const bad of ["oops", "0", "", "-3", "1.5", `${aside},oops`, `${aside},,`, "#"]) {
      expect(await fails(dev, "send", "--dm", "dev2", `--re=${bad}`, "KEEPSAFE")).toContain("--re takes message numbers");
      expect(await fails(dev, "send", "--to", "@dev2", `--re=${bad}`, "KEEPSAFE")).toContain("--re takes message numbers");
      expect(await fails(dev, "send", `--re=${bad}`, "KEEPSAFE")).toContain("--re takes message numbers");
    }
    for (const first of [inTask, "oops", aside])
      expect(await fails(dev, "send", "--dm", "dev2", "--re", first, "--re", aside, "KEEPSAFE")).toMatch(/--re was given more than once|--re <N>' cannot be used multiple times/);
    expect(await fails(dev, "send", "--dm", "lead", "--dm", "dev2", "KEEPSAFE")).toMatch(/--dm was given more than once|cannot be used multiple times/);
    expect(await fails(dev, "send", "--to", "#general", "--to", "@dev2", "KEEPSAFE")).toMatch(/--to was given more than once|cannot be used multiple times/);
    for (const gone of ["99999", `${aside},99999`]) {
      expect(await fails(dev, "send", "--dm", "dev2", "--re", gone, "KEEPSAFE")).toContain("#99999 can't be shown here");
      expect(await fails(dev, "send", "--re", gone, "KEEPSAFE")).toContain("#99999 can't be shown here");
    }
    expect(await fails(dev, "send", "--to", "#0", "KEEPSAFE")).toContain("--re takes message numbers");
    expect(await fails(dev, "send", "--to", "#99999", "KEEPSAFE")).toContain("#99999 can't be shown here");
    expect(await fails(dev, "send", "--dm", "dev2", "--task", task, "KEEPSAFE")).toContain("say one place");
    for (const blank of ["", "  ", "@", ","]) {
      expect(await fails(dev, "send", "--dm", blank, "KEEPSAFE")).toContain("nothing was sent");
      expect(await fails(dev, "send", "--to", blank, "KEEPSAFE")).toContain("nothing was sent");
    }
    expect(await fails(dev, "send", "--task", "", "KEEPSAFE")).toContain("nothing was sent");
    for (const way of ["--dm", "--to"]) expect(await fails(dev, "send", way, "@@dev2", "KEEPSAFE")).toContain("exactly one other member");
    expect(await fails(dev, "ask-human", "--dm", "human", "--task", task, "KEEPSAFE")).toContain("can't go with --dm");
    expect(await fails(dev, "send", "--dm", "human", "--task", task, "--human", "KEEPSAFE")).not.toBe("");
    expect(await fails(dev, "reply", inTask, "KEEPSAFE", "--dm", "dev2")).toContain("--dm");
    expect(await ok(dev, "log", "-n", "80")).not.toContain("KEEPSAFE");
    expect(await ok(dev2, "listen", "--now")).toBe("");

    const answer = await ok(dev2, "send", "--dm", " @dev ", "--re", aside, "still between us");
    expect(answer).toContain("in your direct thread with dev");
    expect(JSON.parse(await ok(dev, "query", `select task from messages where seq = ${seqOf(answer)}`))).toEqual({ task: null });
    expect(await ok(dev, "listen", "--now")).toContain("[direct]");
    const told = await ok(dev2, "send", "--to", "@dev", "--re", inTask, `${other} waits for this`);
    expect(told).toContain(`in ${task}'s thread`);
    expect(told).not.toContain(other);
    expect(await ok(dev, "send", "--re", open, "it's green")).toContain("in the main conversation");
  });

  test("a lead handed the role is told, and status says who leads; clearing it changes no mode", async () => {
    const owner = scratch("owner2");
    const code = /join code: (\S+)/.exec(await ok(owner, "create", "th2", "--as", "lead", "--role", "builder"))![1]!;
    const dev = scratch("dev3");
    await join_(owner, dev, code, "dev");
    await ok(dev, "listen", "--now");
    await ok(owner, "--as", "human", "role", "dev", "lead", "--yes");
    expect(await ok(dev, "listen", "--now")).toContain("set what dev may do");
    expect(await ok(dev, "status")).toContain("you are the lead");
    expect(await ok(owner, "--as", "human", "status")).toContain("lead — builder");
    await ok(owner, "--as", "human", "role", "dev", "none", "--yes");
    const log = await ok(owner, "--as", "human", "log", "--all", "-n", "10");
    expect(log).toContain("set what dev may do: full");
    expect(await ok(dev, "status")).not.toContain("you are the lead");
    expect(log).not.toContain("coordinator-only");
  });
});
