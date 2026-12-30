import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { attachmentsHint, deliveredMessage, formatMessage, formatStatus } from "@kiwi/core/format.ts";
import { generateIdentity, sign, verify, type Identity } from "@kiwi/core/identity.ts";
import type { Message } from "@kiwi/core/protocol.ts";
import { fold, type Roster } from "@kiwi/core/state.ts";
import { briefText } from "../src/brief.ts";
import { daemonListeners, daemonListening, daemonSock } from "../src/daemon.ts";
import { hooksFixture } from "./hooks-fixture.ts";

setDefaultTimeout(120_000);

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const hintFor = (seq: number) => new RegExp(`\\n  to open [^\\n]*\`kiwi show ${seq}\` saves`, "g");

describe("the line a message is delivered with (#2768)", () => {
  const ids: Record<string, Identity> = {};
  let roster: Roster;
  let seq = 0;
  async function msg(extra: Partial<Message>): Promise<Message> {
    seq++;
    const p = await sign(ids.jon!, { v: 1 as const, id: crypto.randomUUID(), from: "jon", kind: "msg" as const, body: "look at this", ts: seq });
    return { ...p, ...extra, seq, rts: seq, sigOk: await verify(p) };
  }
  beforeAll(async () => {
    ids.jon = await generateIdentity("jon");
    roster = [{ name: "jon", pk: ids.jon.pk, owner: true, at: 0, active: true, kind: "human" }];
  });

  test("the bare renderer shows an image only by its name, with no way to open it: what an agent woke to before", async () => {
    const m = await msg({ imgs: [{ name: "shot.png", mime: "image/png", data: PNG.toString("base64") }] });
    const line = formatMessage(m, undefined, fold([m], roster), "ana");
    expect(line).toContain("[image: shot.png");
    expect(line).not.toContain("kiwi show");
  });

  test("a delivered image or file names the command with its message's number, once; a message without one gets nothing", async () => {
    const image = await msg({ imgs: [{ name: "shot.png", mime: "image/png", data: PNG.toString("base64") }] });
    const file = await msg({ files: [{ name: "notes.txt", mime: "text/plain", size: 12, pieces: [{ id: "f".repeat(64), key: "k", size: 12 }] }] });
    const both = await msg({
      imgs: [{ name: "a.png", mime: "image/png", data: PNG.toString("base64") }],
      files: [{ name: "b.csv", mime: "text/csv", size: 3, pieces: [{ id: "e".repeat(64), key: "k", size: 3 }] }],
    });
    const plain = await msg({});
    const state = fold([image, file, both, plain], roster);
    const out = (m: Message) => deliveredMessage(m, "kiwi", undefined, state, "ana");
    expect(out(image).match(hintFor(image.seq))).toHaveLength(1);
    expect(out(image)).toContain(`to open its image: \`kiwi show ${image.seq}\` saves it and prints where`);
    expect(out(file)).toContain(`to open its file: \`kiwi show ${file.seq}\` saves it and prints where`);
    expect(out(both)).toContain(`to open its images and files: \`kiwi show ${both.seq}\` saves them`);
    expect(out(plain)).toBe(formatMessage(plain, undefined, state, "ana"));
    expect(deliveredMessage(image, "kiwi -c pics --as eye", undefined, state, "ana")).toContain(`\`kiwi -c pics --as eye show ${image.seq}\``);
  });

  test("a deleted message's attachments are gone, so it says nothing about opening them", async () => {
    const image = await msg({ imgs: [{ name: "shot.png", mime: "image/png", data: PNG.toString("base64") }] });
    seq++;
    const p = await sign(ids.jon!, { v: 1 as const, id: crypto.randomUUID(), from: "jon", kind: "event" as const, body: "", ts: seq, ev: { op: "msg.delete" as const, seq: image.seq } });
    const gone = { ...p, seq, rts: seq, sigOk: await verify(p) };
    const state = fold([image, gone], roster);
    expect(state.deleted.has(image.seq)).toBe(true);
    expect(attachmentsHint(image, "kiwi", state)).toBeNull();
    expect(deliveredMessage(image, "kiwi", undefined, state, "ana")).not.toContain("kiwi show");
  });

  test("the brief an agent starts with and kiwi status say how attachments open", () => {
    expect(briefText({ alias: "c", agent: "ana", mc: "kiwi", listen: "" })).toContain("`kiwi show N` saves them and prints where");
    const state = fold([], roster);
    expect(formatStatus({ alias: "c", check: "none", me: "jon", state, online: new Map(), unread: 0 })).toContain("kiwi show N saves #N's attachments");
  });
});

describe("every delivery path carries it, for a room message, a task thread message and a direct one (#2768)", () => {
  const fixture = hooksFixture({ prefix: "kiwi-open-hint", sessionId: "open-hint", channel: "openhint", transport: { kind: "direct" } });
  const { agent, owner, ok, spawn, until, env: S, input: INPUT } = fixture;
  const sent: { room: number; thread: number; direct: number } = { room: 0, thread: 0, direct: 0 };

  const listening = () =>
    daemonListeners(daemonSock(agent))
      .then((ls) => ls.some((l) => l.kind === "hook" && l.agent === fixture.me))
      .catch(() => false);

  async function sendAll(tag: string): Promise<void> {
    const png = join(owner, `${tag}.png`);
    const txt = join(owner, `${tag}.txt`);
    writeFileSync(png, PNG);
    writeFileSync(txt, `${tag} notes`);
    const seqOf = (out: string) => Number(/sent #(\d+)/.exec(out)?.[1]);
    sent.room = seqOf(await ok(owner, ["send", "--to", "#general", "--image", png, `${tag} in the room`]));
    sent.thread = seqOf(await ok(owner, ["send", "--to", task, "--attach", txt, `${tag} in the thread`]));
    sent.direct = seqOf(await ok(owner, ["send", "--to", fixture.me, "--image", png, "--attach", txt, `${tag} directly`]));
  }

  function expectHints(text: string): void {
    for (const seq of [sent.room, sent.thread, sent.direct]) {
      expect(seq).toBeGreaterThan(0);
      expect(text.match(new RegExp(`\`[^\`]*show ${seq}\` saves`, "g"))).toHaveLength(1);
    }
  }

  let task = "";
  beforeAll(async () => {
    await fixture.start();
    await until(async () => (await daemonListening(daemonSock(agent)).catch(() => [])).some((s) => s.agent === fixture.me), "the daemon holding the seat");
    const person = { CLAUDECODE: "" };
    const ask = /sent #(\d+)/.exec(await ok(owner, ["--as", "human", "send", "--to", fixture.me, "please look at the pictures I send"], person))?.[1] ?? "";
    task = /added (T\d+)/.exec(await ok(owner, ["--as", "human", "task", "add", "look at the pictures", "--ask", ask, "--owner", fixture.me], person))?.[1] ?? "";
    await ok(agent, ["hook", "prompt"], S, INPUT);
  });
  afterAll(() => fixture.dispose());

  test("the queue: the hook that hands unread messages over", async () => {
    await sendAll("queue");
    expectHints(await ok(agent, ["hook", "prompt"], S, INPUT));
  });

  test("the hook listener that wakes the session", async () => {
    const listener = spawn(agent, ["hook", "listen"], S, INPUT);
    await until(listening, "the listener's slot");
    await sendAll("woken");
    expect(await listener.exited).toBe(2);
    const woke = await new Response(listener.stderr).text();
    expect(woke).toContain(` show ${sent.room}\` saves`);
    expectHints(`${woke}\n${await ok(agent, ["hook", "prompt"], S, INPUT)}`);
  });

  test("a message deleted before a hook reads it reaches the agent without its words or its file", async () => {
    const txt = join(owner, "mistake.txt");
    writeFileSync(txt, "notes");
    const mistake = async () => {
      const seq = /sent #(\d+)/.exec(await ok(owner, ["send", "--to", fixture.me, "--attach", txt, "said by mistake"]))?.[1] ?? "";
      await ok(owner, ["edit", seq, "said by mistake, twice"]);
      await ok(owner, ["delete", seq]);
      return seq;
    };
    const expectGone = (text: string, seq: string) => {
      expect(text).toContain(`#${seq} `);
      expect(text).toContain("[deleted]");
      for (const gone of ["said by mistake", "mistake.txt"]) expect(text).not.toContain(gone);
    };
    const queued = await mistake();
    expectGone(await ok(agent, ["hook", "prompt"], S, INPUT), queued);
    const heard = await mistake();
    const listener = spawn(agent, ["hook", "listen"], S, INPUT);
    expect(await listener.exited).toBe(2);
    expectGone(await new Response(listener.stderr).text(), heard);
  });

  test("typed: kiwi listen --now", async () => {
    await sendAll("typed");
    expectHints(await ok(agent, ["listen", "--now"], S, INPUT));
  });
});
