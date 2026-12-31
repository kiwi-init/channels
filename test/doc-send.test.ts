import { spawnOwned } from "./owned.ts";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Event, Message } from "@kiwi/core/protocol.ts";
import { attachToBlock, blocksOf, markPosted, newBlock } from "@kiwi/core/doc/blocks.ts";
import { fold, rosterOf } from "@kiwi/core/state.ts";
import type { ThreadDoc } from "@kiwi/core/doc/thread-doc.ts";
import type { Identity } from "@kiwi/core/identity.ts";
import { fileDocStore } from "@kiwi/core/node/doc-store.ts";
import * as Y from "yjs";
import { docsDir, saveIdentity, updateConfig } from "../src/config.ts";
import { startRelay } from "../src/relay/bun.ts";
import { addressed, readDoc } from "../src/agent/docs.ts";
import { joinAgent, kiwiCmd, pairComputer, setupChannel, type OwnerSetup } from "./owner.ts";

setDefaultTimeout(60_000);

const dataDir = mkdtempSync(join(tmpdir(), "kiwi-doc-send-relay-"));
const agent = mkdtempSync(join(tmpdir(), "kiwi-doc-send-agent-"));
const was = process.env.KIWI_HOME;
process.env.KIWI_HOME = agent;
const stop = new AbortController();
let server: ReturnType<typeof startRelay>;
let owner: OwnerSetup;
let general: ThreadDoc;
let devId: Identity;
const procs: { kill: () => void }[] = [];

const env = () => ({ ...process.env, KIWI_HOME: agent, KIWI_RELAY: server.url.origin, KIWI_NO_HOOKS: "1", KIWI_CHANNEL: "docsend", KIWI_AS: "dev" });

async function cli(...args: string[]): Promise<{ code: number; out: string }> {
  const p = spawnOwned(kiwiCmd(args), { cwd: agent, env: env(), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  procs.push(p);
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out: out + err };
}

const message = async (pred: (m: Message) => boolean): Promise<Message> => {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const m = (await owner.ownerCh.history(0)).messages.find(pred);
    if (m) return m;
    await Bun.sleep(100);
  }
  throw new Error("no such message");
};

beforeAll(async () => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
  owner = await setupChannel(server.url.origin, { ownerName: "jon" });
  await new Promise<void>((done) => void owner.ownerCh.stream(0, () => {}, { signal: stop.signal, onReady: () => done() }));
  general = await owner.ownerCh.threadDoc("main");
  await general.whenSynced();
  const computer = await pairComputer(owner.person);
  const dev = await joinAgent(owner, "dev", computer);
  await joinAgent(owner, "rev", computer);
  devId = dev.id;
  saveIdentity(dev.id, owner.roomId);
  updateConfig((c) => {
    c.channels.docsend = { ...dev.ch.access, relay: server.url.origin, code: owner.code, as: "dev" };
  });
});

afterAll(() => {
  for (const p of procs) p.kill();
  stop.abort();
  server.stop(true);
  if (was === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = was;
  for (const d of [dataDir, agent]) rmSync(d, { recursive: true, force: true });
});

describe("kiwi send and reply write their line into the shared doc (T1353)", () => {
  test("send into #general and a reply to a #general message both carry a block in #general's doc", async () => {
    const sending = await cli("send", "--to", "#general", "CLI-SEND hello");
    expect(sending).toMatchObject({ code: 0 });
    expect(sending.out).toContain("into its shared doc");
    const sent = await message((m) => m.body.includes("CLI-SEND"));
    const replying = await cli("reply", String(sent.seq), "CLI-REPLY ok");
    expect(replying).toMatchObject({ code: 0 });
    expect(replying.out).toMatch(/^sent #\d+/);
    const replied = await message((m) => m.body.includes("CLI-REPLY"));
    expect({ send: sent.block?.th, reply: replied.block?.th }).toEqual({ send: general.th, reply: general.th });
    const deadline = Date.now() + 5_000;
    const inDoc = () =>
      blocksOf(general.doc)
        .filter((b) => b.posted && /CLI-(SEND|REPLY)/.test(b.text))
        .map((b) => b.id);
    while (inDoc().length < 2 && Date.now() < deadline) await Bun.sleep(50);
    expect(inDoc().sort()).toEqual([sent.block!.id, replied.block!.id].sort());
  });
});

describe("the line in the shared doc goes where its message goes", () => {
  const inDoc = (words: string) => blocksOf(general.doc).some((b) => b.text.includes(words));
  const event = (ev: Event) => owner.ownerCh.send("an event", { kind: "event", ev });

  test("an answer to the close of a room's question is in that room, with nothing in #general's doc", async () => {
    await event({ op: "room.create", id: "design", name: "design" });
    const question = await owner.ownerCh.send("which colour?", { kind: "ask", room: "design", to: ["dev"] });
    const closed = await event({ op: "ask.close", ask: question });
    expect(await cli("send", "--re", String(closed), "CLOSED-SEND blue")).toMatchObject({ code: 0 });
    expect(await cli("reply", String(closed), "CLOSED-REPLY blue")).toMatchObject({ code: 0 });
    for (const words of ["CLOSED-SEND", "CLOSED-REPLY"]) {
      const m = await message((x) => x.body.includes(words));
      expect([m.room, m.block]).toEqual(["design", undefined]);
    }
    expect(await cli("send", "--to", "#general", "AFTER-CLOSED hello")).toMatchObject({ code: 0 });
    const deadline = Date.now() + 5_000;
    while (!inDoc("AFTER-CLOSED") && Date.now() < deadline) await Bun.sleep(50);
    expect([inDoc("AFTER-CLOSED"), inDoc("CLOSED-SEND"), inDoc("CLOSED-REPLY")]).toEqual([true, false, false]);
  });

  test("an answer to a request or an early comment of an approved spec is in the spec's room, with nothing in #general's doc", async () => {
    const asked = await owner.ownerCh.send("export the board", { to: ["dev"] });
    const written = await event({ op: "spec.set", ask: asked, text: "# Export the board\n\n## Done when\n- [ ] merged" });
    const comment = await owner.ownerCh.send("as CSV?", { re: [asked], to: ["dev"] });
    await event({ op: "spec.approve", ask: asked, v: written });
    const over = [
      ["request", asked],
      ["comment", comment],
    ] as const;
    for (const [what, seq] of over) {
      const long = Array.from({ length: 12 }, (_, i) => `SPEC-SEND ${what} ${i}`).join("\n");
      const sending = await cli("send", "--re", String(seq), long);
      expect(sending).toMatchObject({ code: 0 });
      expect(sending.out).not.toContain("ran long for #general");
      expect(await cli("reply", String(seq), `SPEC-REPLY ${what}`)).toMatchObject({ code: 0 });
    }
    const { messages } = await owner.ownerCh.history(0);
    const mine = messages.filter((m) => /SPEC-(SEND|REPLY)/.test(m.body));
    const state = fold(messages, rosterOf(await owner.ownerCh.members()), Date.now());
    expect(mine.map((m) => [state.roomOf.get(m.seq), m.room, m.block])).toEqual(mine.map(() => [`spec:${asked}`, undefined, undefined]));
    expect(mine).toHaveLength(4);
  });

  test("a general that is named counts as named: an answer that belongs in another room is refused, and no file goes up", async () => {
    await event({ op: "room.create", id: "attic", name: "attic" });
    const question = await owner.ownerCh.send("which lamp?", { kind: "ask", room: "attic", to: ["dev"] });
    const roomless = await event({ op: "room.rename", id: "attic", name: "loft" });
    const note = join(agent, "note.txt");
    writeFileSync(note, "a note");
    const stored = () => readdirSync(dataDir, { recursive: true }).length;
    const before = stored();
    for (const [i, where] of [["--to", "#general"], ["--to", "#main"], ["--main"]].entries()) {
      const words = `GENERAL-NAMED ${i}`;
      const got = await cli("send", ...where, "--re", `${roomless},${question}`, "--attach", note, words);
      expect(got.code).not.toBe(0);
      expect(got.out).toContain("and a reply stays in its message's room");
      expect((await owner.ownerCh.history(0)).messages.some((m) => m.body.includes(words))).toBe(false);
    }
    expect(stored()).toBe(before);
    expect(await cli("send", "--to", "#general", "--re", String(roomless), "GENERAL-FITS")).toMatchObject({ code: 0 });
    expect((await message((m) => m.body.includes("GENERAL-FITS"))).room).toBeUndefined();
  });

  test("an answer to an event that only names a room is in #general, unless a room is named", async () => {
    await event({ op: "room.create", id: "plans", name: "plans" });
    const question = await owner.ownerCh.send("a spec", { kind: "ask", room: "plans", to: ["dev"] });
    const events: Event[] = [
      { op: "room.rename", id: "plans", name: "drafts" },
      { op: "spec.set", ask: question, text: "one line" },
    ];
    for (const ev of events) {
      const seq = await event(ev);
      const words = (how: string) => `${how} ${ev.op}`;
      expect(await cli("send", "--re", String(seq), words("SENT"))).toMatchObject({ code: 0 });
      expect(await cli("reply", String(seq), words("REPLIED"))).toMatchObject({ code: 0 });
      expect(await cli("send", "--re", String(seq), "--to", "#drafts", words("NAMED"))).toMatchObject({ code: 0 });
      const wire = async (how: string) => {
        const m = await message((x) => x.body.includes(words(how)));
        return [m.room, m.block?.th];
      };
      expect(await wire("SENT")).toEqual([undefined, general.th]);
      expect(await wire("REPLIED")).toEqual([undefined, general.th]);
      expect(await wire("NAMED")).toEqual(["plans", undefined]);
    }
  });
});

describe("a message for a room with its own members stays out of its task's shared doc", () => {
  test("a send and a reply there reach the room, and a reader of the task outside it finds neither in the doc", async () => {
    const room = await owner.ownerCh.makeRoom("hut", [{ name: "dev", pk: devId.pk, xpk: devId.xpk! }]);
    const task = await owner.ownerCh.send("added a task", { kind: "event", ev: { op: "task.add", title: "paint the fence" } });
    const shared = await owner.ownerCh.threadDoc(`task:${task}`);
    await shared.whenSynced();

    expect(await cli("send", "--to", `T${task}`, "FENCE open")).toMatchObject({ code: 0 });
    const sending = await cli("send", "--to", "#hut", "--re", String(task), "HUT first");
    expect(sending).toMatchObject({ code: 0 });
    expect(sending.out).not.toContain("into its shared doc");
    const first = await message((m) => m.body.includes("HUT first"));
    expect(await cli("reply", String(first.seq), "HUT second")).toMatchObject({ code: 0 });
    const second = await message((m) => m.body.includes("HUT second"));
    const now = fold((await owner.ownerCh.history(0)).messages, rosterOf(await owner.ownerCh.members()));
    expect([first, second].map((m) => ({ room: now.roomOf.get(m.seq), place: now.placeOf.get(m.seq), block: m.block }))).toEqual(
      [first, second].map(() => ({ room, place: { kind: "task", task }, block: undefined })),
    );

    const outside = await joinAgent(owner, "guest", await pairComputer(owner.person));
    const at = { key: `task:${task}`, th: shared.th };
    const read = async () => readDoc(outside.ch, second.seq, at);
    const deadline = Date.now() + 8_000;
    let seen = await read();
    while (!seen.includes("FENCE open") && Date.now() < deadline) seen = await read();
    expect(seen).toContain("FENCE open");
    expect(seen).not.toContain("HUT");
  });
});

describe("kiwi send into a doc: what lands in the line and what it's told (T1353)", () => {
  test("who it's for leads the line as @handles; everyone, a role and a name already in it don't", () => {
    expect(addressed("hi", ["all"])).toBe("hi");
    expect(addressed("hi", ["Everyone", "*"])).toBe("hi");
    expect(addressed("hi", ["role:reviewer", "rev"])).toBe("@rev hi");
    expect(addressed("hi @rev", ["rev", "dev"])).toBe("@dev hi @rev");
    expect(addressed("hi", undefined)).toBe("hi");
  });

  test("--to all over the CLI writes no @all into the line; a member's name still leads it", async () => {
    for (const [to, said] of [
      ["all", "TO-ALL hello"],
      ["rev", "TO-NAME hello"],
    ] as const)
      expect(await cli("send", "--to", to, said)).toMatchObject({ code: 0 });
    const bodies = await Promise.all(["TO-ALL", "TO-NAME"].map(async (t) => (await message((m) => m.body.includes(t))).body));
    expect(bodies).toEqual(["TO-ALL hello", "@rev TO-NAME hello"]);
  });

  test("a long send into #general's doc gets the same 'ran long' note as one that isn't", async () => {
    const long = Array.from({ length: 12 }, (_, i) => `LONG line ${i}`).join("\n");
    const viaDoc = await cli("send", "--to", "#general", long);
    expect(viaDoc.out).toContain("into its shared doc");
    expect(viaDoc.out).toContain("ran long for #general");
  });
});

describe("an image pasted in the doc reaches agents through show and save (T2037)", () => {
  test("a line the app posted with only a block ref: kiwi show and save fetch its image and file", async () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const img = await owner.ownerCh.putImage({ name: "image.webp", mime: "image/png", data: png });
    const file = await owner.ownerCh.putFileData("trace.log", "text/plain", Buffer.from("line one\n").toString("base64"));
    const line = newBlock(general.doc, "text", "jon", "@dev PASTED look at this");
    attachToBlock(general.doc, line.id, [{ image: { name: img.name, mime: img.mime, ref: img.ref! } }, { file }]);
    markPosted(general.doc, line.id);
    await general.flush();
    const seq = await owner.ownerCh.send("@dev PASTED look at this\n[image: image.webp]\n[file: trace.log]", { to: ["dev"], block: { th: general.th, id: line.id } });
    const posted = await message((m) => m.seq === seq);
    expect(posted.imgs).toBeUndefined();

    const dir = mkdtempSync(join(tmpdir(), "kiwi-doc-media-"));
    try {
      const shown = await cli("show", String(seq), join(dir, "shown"));
      expect(shown.code).toBe(0);
      expect(existsSync(join(dir, "shown", `#${seq}-image.webp`))).toBe(true);
      expect(shown.out.match(/\[image: image\.webp/g)).toHaveLength(1);
      expect(shown.out.match(/\[file: trace\.log/g)).toHaveLength(1);
      expect(shown.out).toContain(`images saved: ${join(dir, "shown", `#${seq}-image.webp`)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("kiwi send keeps a sealed copy of the thread's doc, so the next send fetches only what's new (#3909)", () => {
  const kept = async (): Promise<string[]> => {
    const saved = await fileDocStore(docsDir(owner.roomId, "dev"), { roomId: owner.roomId, sk: devId.sk }).load(general.th);
    if (!saved) return [];
    expect(saved.unsent).toBeNull();
    const doc = new Y.Doc();
    Y.applyUpdate(doc, saved.state);
    return blocksOf(doc).flatMap((b) => (/KEPT/.test(b.text) ? [b.text] : []));
  };

  // The sealed copy is the TS kiwi's file doc store (@kiwi/core/node/doc-store.ts); the Rust daemon reads the doc whole each send.
  test.skipIf(!!process.env["KIWI_PARITY_BIN"])("after a send the seat's copy holds the line, and a torn copy is fetched again", async () => {
    expect(await cli("send", "--to", "#general", "KEPT one")).toMatchObject({ code: 0 });
    expect(await kept()).toEqual(["KEPT one"]);
    writeFileSync(join(docsDir(owner.roomId, "dev"), `${general.th}.doc`), "torn");
    expect(await cli("send", "--to", "#general", "KEPT two")).toMatchObject({ code: 0 });
    await message((m) => m.body.includes("KEPT two"));
    expect(await kept()).toEqual(["KEPT one", "KEPT two"]);
  });
});
