import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Channel } from "@kiwi/core/client.ts";
import { generateIdentity, type Identity } from "@kiwi/core/identity.ts";
import { saveConfig, saveIdentity } from "../src/config.ts";
import { daemonSock, stopDaemon } from "../src/daemon.ts";
import { startRelay } from "../src/relay/bun.ts";
import { changeBase } from "./home-state.ts";
import { ownHome } from "./kiwi-home.ts";
import { spawnOwned } from "./owned.ts";
import { joinAgent, joinDevice, joinPerson, kiwiCmd, pairComputer, setupChannel, type OwnerSetup } from "./owner.ts";

setDefaultTimeout(150_000);

const RUST = !!process.env["KIWI_PARITY_BIN"];
const AGENT = { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "11111111-2222-4333-8444-555555555555" };
const HARNESS = /^(CLAUDE|CODEX_|GEMINI_|CURSOR_|OPENCODE|GROK_|AI_AGENT|(KIWI|CHANNELS)_(AS|CHANNEL|SEAT_TOKEN|HARNESS|LOOP)$)/;
const plain = Object.fromEntries(Object.entries(process.env).filter(([k]) => !HARNESS.test(k)));
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const QUERY = RUST ? ["msg", "query"] : ["query"];
const ANSWERING = RUST ? ["internal", "answering"] : ["answering"];
const WORD = "marmalade";
const AFTER = 900;
const WAITS = "A direct conversation has something new.";

interface Ran {
  code: number;
  out: string;
  err: string;
}
interface Lines {
  first: number;
  picture: number;
  answer: number;
  question: number;
  edit: number;
  made: number;
}

describe("the lines of a direct conversation, from outside and from inside (#3641)", () => {
  const scratch = mkdtempSync(join(tmpdir(), "kiwi-direct-lines-"));
  const before = { KIWI_HOME: process.env["KIWI_HOME"], CHANNELS_HOME: process.env["CHANNELS_HOME"] };
  let server: ReturnType<typeof startRelay>;
  let s: OwnerSetup;
  let me = "";
  let room = "";
  let old = 0;
  let open = 0;
  let at: Lines;
  let phone = "";

  const homeOf = async (name: string, id: Identity): Promise<void> => {
    const home = join(scratch, name);
    mkdirSync(home);
    process.env["KIWI_HOME"] = process.env["CHANNELS_HOME"] = home;
    saveConfig({ channels: { test: { ...(await Channel.resume(s.relay, s.code, id)), relay: s.relay, code: s.code, as: id.name } } });
    saveIdentity(id, s.roomId);
  };
  const run = async (home: string, as: string, args: string[], extra: Record<string, string> = {}): Promise<Ran> => {
    const cwd = join(scratch, home);
    const env = ownHome({ ...plain, HOME: cwd, KIWI_HOME: cwd, KIWI_NO_HOOKS: "1", KIWI_RELAY: s.relay, ...extra });
    const p = spawnOwned(kiwiCmd(["-c", "test", "--as", as, ...args]), { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code: await p.exited, out: out.trim(), err: err.trim() };
  };
  const everyWay = (): string[][] => [
    ["log", "-n", "50"],
    ["log", "--all", "-n", "50"],
    ["log", "--all", "--json", "-n", "50"],
    ["log", "--room", room],
    ...Object.values(at).flatMap((seq) => [
      ["show", String(seq)],
      ["show", String(seq), "--json"],
      ["show", String(seq), "--raw"],
    ]),
    ["show", String(open)],
    [...QUERY, "select * from messages"],
    [...QUERY, "select * from facts"],
    ["status"],
    ["--json", "status"],
    ["since", "24h"],
    ["task"],
    ["listen", "--now", "--all"],
    ["react", String(at.first), "👍"],
    [...ANSWERING, String(at.first)],
  ];
  const readsNothing = async (home: string, as: string, extra: Record<string, string> = {}): Promise<Ran[]> => {
    const all: Ran[] = [];
    for (const args of everyWay()) {
      const r = await run(home, as, args, extra);
      expect([args, r.out.includes(WORD), r.err.includes(WORD)]).toEqual([args, false, false]);
      all.push(r);
    }
    return all;
  };
  const head = async (): Promise<number> => (await s.ownerCh.history(0)).head;

  beforeAll(async () => {
    server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir: join(scratch, "relay"), devNoRateLimits: true });
    s = await setupChannel(server.url.origin);
    me = s.owner.name;
    const bot = await joinAgent(s, "bot", await pairComputer(s.person));
    const person = await generateIdentity("tia-person");
    const tia = await joinPerson(s, "tia", person);
    const second = await joinDevice(s, person, "tia");
    phone = second.id.name;
    const bea = await joinPerson(s, "bea", await generateIdentity("bea-person"));
    await homeOf("mine", s.owner);
    await homeOf("hers", tia.id);
    await homeOf("phone", second.id);
    await homeOf("bot", bot.id);
    await homeOf("bea", bea.id);
    const started = [
      ["hers", "tia"],
      ["bot", "bot"],
      ["bea", "bea"],
    ] as const;
    await Promise.all(started.map(([home, as]) => run(home, as, ["listen", "--now"])));
    old = await s.ownerCh.send("from before the room", { to: ["tia"], dm: true });
    room = await s.ownerCh.makeDm({ name: "tia", pk: tia.id.pk, xpk: tia.id.xpk! });
    const made = await head();
    const first = await s.ownerCh.send(`${WORD} one`, { room });
    const picture = await s.ownerCh.send(`${WORD} two`, { room, imgs: [{ name: `${WORD}.png`, mime: "image/png", data: PIXEL }] });
    await tia.ch.history(0);
    const answer = await tia.ch.send(`${WORD} back`, { room, re: [first] });
    const question = await s.ownerCh.send(`${WORD}?`, { room, to: ["tia"], kind: "ask" });
    const edit = await s.ownerCh.send("edited a message", { kind: "event", ev: { op: "msg.edit", seq: first, body: `${WORD} better` } });
    await tia.ch.send("reaction", { kind: "event", ev: { op: "react", seq: first, emoji: "👍" } });
    open = await s.ownerCh.send("an open line", { re: [old] });
    at = { first, picture, answer, question, edit, made };
  });
  afterAll(() => {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    server.stop(true);
    rmSync(scratch, { recursive: true, force: true });
  });

  test("an agent and a third person read none of it by any command, and change nothing there", async () => {
    const now = await head();
    await Promise.all(["bot", "bea"].map((who) => readsNothing(who, who)));
    expect(await head()).toBe(now);
    const hidden = `#${at.first} is in a direct conversation you aren't part of, so it isn't shown here`;
    for (const how of [[], ["--json"], ["--raw"]]) {
      const r = await run("bot", "bot", ["show", String(at.first), ...how]);
      const said = `${r.out}${r.err}`;
      expect([r.code, said.includes(hidden), said.includes(me), said.includes("tia")]).toEqual([1, true, false, false]);
    }
    expect((await run("bea", "bea", ["show", String(at.edit)])).err).toContain(`#${at.edit} is in a direct conversation`);
    expect((await run("bea", "bea", ["log", "--room", room])).err).toContain("is in a direct conversation you aren't part of");
    for (const way of [
      ["react", String(at.first), "👍"],
      [...ANSWERING, String(at.first)],
    ]) {
      const r = await run("bot", "bot", way);
      expect([r.code === 0, r.err.includes(`${hidden}: nothing was sent`)]).toEqual([false, true]);
    }
  });

  test("the log says nothing of the conversation, fills its number of lines, and keeps what was sent before", async () => {
    const all = await run("bot", "bot", ["log", "--all", "-n", "50"]);
    expect(all.out).not.toContain("direct conversation");
    expect(all.out).not.toContain("👍");
    for (const word of ["from before the room", "an open line"]) expect(all.out).toContain(word);
    const two = await run("bot", "bot", ["log", "-n", "2"]);
    expect(two.out.split("\n").map((line) => Number(/#(\d+)/.exec(line)?.[1]))).toEqual([old, open]);
    expect((await run("bea", "bea", ["show", String(old)])).out).toContain("from before the room");
  });

  test("both people read every line, on every device", async () => {
    const seats = [
      ["mine", me],
      ["hers", "tia"],
      ["phone", phone],
    ] as const;
    await Promise.all(
      seats.map(async ([home, as]) => {
        const log = await run(home, as, ["log", "-n", "50"]);
        for (const seq of [at.first, at.picture, at.answer, at.question]) {
          expect([as, seq, new RegExp(`^#${seq} .*${WORD}`, "m").test(log.out)]).toEqual([as, seq, true]);
          const shown = await run(home, as, ["show", String(seq)]);
          expect([as, seq, shown.code, shown.out.includes(WORD)]).toEqual([as, seq, 0, true]);
        }
        expect((await run(home, as, ["log", "--room", room, "-n", "50"])).out).toContain(`${WORD} back`);
        expect((await run(home, as, [...QUERY, "select body from messages"])).out).toContain(WORD);
      }),
    );
  });

  test.skipIf(!RUST)("an agent's session with a person's seat reads none of it, says once that something waits, and leaves it unread", async () => {
    await readsNothing("hers", "tia", AGENT);
    expect((await run("hers", "tia", ["show", String(at.first)], AGENT)).err).toContain("which an agent's session doesn't show: read it in a plain terminal or in the app");
    const again = await run("hers", "tia", ["listen", "--now", "--all"], AGENT);
    expect([again.out.includes(WAITS), again.out.includes(WORD)]).toEqual([false, false]);
    const byHand = await run("hers", "tia", ["listen", "--now"]);
    for (const words of [`${WORD} better`, `${WORD} two`, `${WORD}?`]) expect(byHand.out).toContain(words);
    const next = await s.ownerCh.send(`${WORD} once more`, { room });
    const told = await run("hers", "tia", ["listen", "--timeout", "5s"], AGENT);
    expect([told.out.includes(WAITS), told.out.includes(WORD)]).toEqual([true, false]);
    expect((await run("hers", "tia", ["listen", "--now"])).out).toContain(`#${next} `);
  });

  test("once the lines are old, the outside still reads none of them and both people all", async () => {
    const unread = await s.ownerCh.send(`${WORD} before the many`, { room });
    const many = Array.from({ length: AFTER }, (_, i) => i);
    while (many.length) await Promise.all(many.splice(0, 50).map((i) => s.ownerCh.send(`line ${i}`)));
    await Promise.all(["bot", "bea"].map((who) => readsNothing(who, who)));
    if (RUST) {
      const until = async (words: string, extra: Record<string, string>): Promise<string> => {
        let heard = "";
        for (let i = 0; i < 20 && !heard.includes(words); i++) {
          heard += (await run("hers", "tia", ["listen", "--now"], extra)).out;
          await Bun.sleep(100);
        }
        return heard;
      };
      expect(await until(WAITS, AGENT)).not.toContain(WORD);
      expect(await until(`${WORD} before the many`, {})).toContain(`#${unread} `);
    }
    const whole = ["log", "--all", "-n", String(2 * AFTER)];
    const outside = await run("bot", "bot", whole);
    expect([outside.out.includes(WORD), outside.out.includes("from before the room"), outside.out.includes("an open line"), outside.out.includes("line 0")]).toEqual([false, true, true, true]);
    for (const [home, as] of [
      ["mine", me],
      ["hers", "tia"],
      ["phone", phone],
    ] as const) {
      const log = await run(home, as, whole);
      for (const seq of [at.first, at.picture, at.answer, at.question]) {
        expect([as, seq, new RegExp(`^#${seq} .*${WORD}`, "m").test(log.out)]).toEqual([as, seq, true]);
        expect((await run(home, as, ["show", String(seq)])).out).toContain(WORD);
      }
    }
  }, 300_000);

  test("lines whose place is lost stay hidden from the outside, and every command says so", async () => {
    const late = await s.ownerCh.send("a late answer", { re: [old] });
    await s.ownerCh.send("edited a message", { kind: "event", ev: { op: "msg.edit", seq: at.first, body: `${WORD} at last` } });
    const home = join(scratch, "bot");
    await stopDaemon(daemonSock(home)).catch(() => {});
    const lost = new Set([old, at.first]);
    const kept = <T>(rows: [number, T][]) => rows.filter(([seq]) => !lost.has(seq));
    changeBase(home, s.roomId, (b) => ({ ...b, placeOf: kept(b.placeOf), roomOf: kept(b.roomOf), threadOf: kept(b.threadOf) }));
    const heard = await run("bot", "bot", ["listen", "--now", "--all"]);
    expect([heard.out.includes(WORD), heard.out.includes("edited")]).toEqual([false, false]);

    const why = "Kiwi no longer knows which conversation they belong to. It may be a direct one you aren't part of.";
    const whole = ["log", "--all", "-n", String(2 * AFTER)];
    const all = await run("bot", "bot", whole);
    expect([all.out.includes(WORD), all.out.includes("an open line"), all.out.includes("a late answer"), all.out.includes("line 0")]).toEqual([false, false, false, true]);
    expect(all.err).toContain(`5 lines are left out: ${why}`);
    const json = await run("bot", "bot", [...whole, "--json"]);
    expect(json.err).toContain(`5 lines are left out: ${why}`);
    for (const line of json.out.split("\n")) expect(line).toStartWith("{");
    expect((await run("bot", "bot", ["log", "-n", "1"])).err).toContain("1 line is left out: Kiwi no longer knows which conversation it belongs to.");
    const rows = await run("bot", "bot", [...QUERY, "select seq from messages"]);
    expect([rows.out.includes(`"seq":${late}}`), rows.err.includes(`2 lines are left out: ${why}`)]).toEqual([false, true]);
    for (const seq of [open, late]) {
      const shown = await run("bot", "bot", ["show", String(seq)]);
      expect([shown.code, shown.out]).toEqual([1, ""]);
      expect(shown.err).toContain(`Kiwi no longer knows which conversation #${seq} belongs to. It may be a direct one you aren't part of, so it isn't shown here`);
    }
    expect((await run("bea", "bea", ["log", "-n", "1"])).err).toBe("");
  });
});
