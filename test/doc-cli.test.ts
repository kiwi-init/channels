import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Channel } from "@kiwi/core/client.ts";
import * as Y from "yjs";
import { appendToBlock, blocksOf, markBack, markPosted, markSent, newBlock, newDocId } from "@kiwi/core/doc/blocks.ts";
import { startRelay } from "../src/relay/bun.ts";
import { docKeepsMessage, docOnlyText, docPlaceOf, readDoc, writeBlock } from "../src/agent/docs.ts";
import type { Place } from "@kiwi/core/state.ts";
import { setupChannel, type OwnerSetup } from "./owner.ts";

setDefaultTimeout(30_000);

describe("where a send goes: the doc of its place, when one is open (T570)", () => {
  const th = newDocId();
  const state: Parameters<typeof docPlaceOf>[0] & Parameters<typeof docKeepsMessage>[0] = {
    docs: new Map([
      ["task:7", th],
      ["main", "m".repeat(22)],
    ]),
    roomOf: new Map([
      [23, "hut00001"],
      [24, "design"],
    ]),
    rooms: new Map([
      ["general", { id: "general", name: "general", createdBy: null, at: 0 }],
      ["design", { id: "design", name: "design", createdBy: "jow", at: 0 }],
      ["hut00001", { id: "hut00001", name: "hut", createdBy: "jow", at: 0, members: [{ name: "jow", pk: "pk-jow" }] }],
      [
        "pair0001",
        {
          id: "pair0001",
          name: "",
          createdBy: "jow",
          at: 0,
          dm: true,
          members: [
            { name: "jow", pk: "pk-jow" },
            { name: "lead", pk: "pk-lead" },
          ],
        },
      ],
    ]),
    members: new Map(),
  };
  test("a task thread and #general with a doc open take the block; a DM, another room or a thread without one don't", () => {
    expect(docPlaceOf(state, { task: 7 })).toEqual({ key: "task:7", th });
    expect(docPlaceOf(state, {})).toEqual({ key: "main", th: "m".repeat(22) });
    expect(docPlaceOf(state, { room: "General" })).toEqual({ key: "main", th: "m".repeat(22) });
    expect(docPlaceOf(state, { task: 8 })).toBeNull();
    expect(docPlaceOf(state, { dm: true })).toBeNull();
    expect(docPlaceOf(state, { room: "design" })).toBeNull();
    expect(docPlaceOf({ docs: new Map(), rooms: new Map(), members: new Map() }, {})).toBeNull();
  });

  const main: Place = { kind: "main" };
  const inTask = (task: number): Place => ({ kind: "task", task });
  const generalDoc = { key: "main", th: "m".repeat(22) };

  test("a reply goes into the doc of the thread its message is in, wherever the sender stands (T1256)", () => {
    const parent = { lands: "general", place: main };
    expect(docPlaceOf(state, { parent })).toEqual(generalDoc);
    expect(docPlaceOf(state, { task: 7, parent })).toEqual(generalDoc);
    expect(docPlaceOf(state, { parent: { ...parent, place: inTask(7) } })).toEqual({ key: "task:7", th });
    expect(docPlaceOf(state, { parent: { ...parent, place: inTask(8) } })).toBeNull();
    expect(docPlaceOf(state, { parent: { ...parent, place: { kind: "dm", with: ["jow", "lead"] } } })).toBeNull();
    expect(docPlaceOf(state, { parent: { ...parent, lands: "design" } })).toBeNull();
    expect(docPlaceOf(state, { room: "design", parent: { ...parent, place: inTask(7) } })).toEqual({ key: "task:7", th });
  });

  test("a reply to something without a room goes into the doc of #general, or into none when a room is named", () => {
    const parent = { lands: undefined, place: main };
    expect(docPlaceOf(state, { parent })).toEqual(generalDoc);
    expect(docPlaceOf(state, { room: "design", parent })).toBeNull();
  });

  test("a task's doc takes only what the whole channel is sent: a room with its own members, one nobody knows or a parent nobody knows leaves the doc out", () => {
    const under = (lands: string | undefined) => ({ parent: { lands, place: inTask(7) } });
    expect(docPlaceOf(state, under("design"))).toEqual({ key: "task:7", th });
    expect(docPlaceOf(state, { task: 7, room: "#general" })).toEqual({ key: "task:7", th });
    for (const where of [under("hut00001"), under("nowhere"), { task: 7, room: "hut" }, { task: 7, room: "#Hut" }, { ...under(undefined), room: "hut00001" }, { task: 7, room: "nowhere" }])
      expect(docPlaceOf(state, where)).toBeNull();
  });

  test("an edit is written into the doc only when the doc may hold the message", () => {
    const at = { key: "task:7", th };
    expect([20, 23, 24].map((seq) => docKeepsMessage(state, at, { seq }))).toEqual([true, false, true]);
    expect(docKeepsMessage(state, at, { seq: 11, room: "hut00001" })).toBe(false);
    expect(docKeepsMessage(state, { key: "room:hut00001", th }, { seq: 23 })).toBe(true);
    const direct = { seq: 30, room: "pair0001" };
    expect(["dm:jow~lead", "dm:jow~maya", "main", "task:7", "room:hut00001"].map((key) => docKeepsMessage(state, { key, th }, direct))).toEqual([true, false, false, false, false]);
    expect(docKeepsMessage(state, { key: "dm:jow~lead", th }, { seq: 23 })).toBe(false);
  });
});

describe("kiwi log's doc part: lines written only in the doc (T1353)", () => {
  test("a finished line shows; a half-typed draft, a line given back and an empty block don't", () => {
    const doc = new Y.Doc();
    markPosted(doc, newBlock(doc, "text", "jow", "ship it").id);
    markSent(doc, newBlock(doc, "text", "rodrigo", "@olivia sent with Enter").id);
    newBlock(doc, "text", "olivia", "from an older app");
    newBlock(doc, "text", "olivia", "and a second line");
    const back = newBlock(doc, "text", "lead", "given back").id;
    markBack(doc, back);
    newBlock(doc, "text", "lead", "after it");
    markSent(doc, newBlock(doc, "text", "rodrigo", "   ").id);
    newBlock(doc, "text", "jow", "actually don't ship, the rel");
    expect(docOnlyText(doc)).toBe("rodrigo: @olivia sent with Enter\n\nolivia: from an older app");
  });

  test("a draft with an empty line after it from its author's other window stays a draft (T2106)", () => {
    const doc = new Y.Doc();
    newBlock(doc, "text", "jow", "Salve mis");
    const other = newBlock(doc, "text", "jow", "");
    expect(docOnlyText(doc)).toBe("");
    appendToBlock(doc, other.id, "written in the other window");
    expect(docOnlyText(doc)).toBe("jow: Salve mis");
  });
});

describe("the CLI writes and reads a thread's doc over the live socket (T570)", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "kiwi-doc-cli-"));
  let server: ReturnType<typeof startRelay>;
  let s: OwnerSetup;
  const stop = new AbortController();

  beforeAll(async () => {
    server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
    s = await setupChannel(server.url.origin, { ownerName: "lead" });
    await new Promise<void>((done) => void s.ownerCh.stream(0, () => {}, { signal: stop.signal, onReady: () => done() }));
  });
  afterAll(() => {
    stop.abort();
    server.stop(true);
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("a one-shot client writes its answer as its own agent block, and reads the thread as text", async () => {
    const open = await s.ownerCh.threadDoc("task:7");
    await open.whenSynced();
    newBlock(open.doc, "text", "jow", "@lead how far is the relay?");
    await open.flush();

    const cli = new Channel(s.access, s.relay, s.owner);
    const at = { key: "task:7", th: open.th };
    const id = await writeBlock(cli, 0, at, "lead", "Merged.\nNext: the CLI.", true);
    const deadline = Date.now() + 5_000;
    while (!blocksOf(open.doc).some((b) => b.id === id) && Date.now() < deadline) await Bun.sleep(20);
    expect(blocksOf(open.doc).find((b) => b.id === id)).toMatchObject({ kind: "agent", author: "lead", text: "Merged.\nNext: the CLI." });

    const text = await readDoc(new Channel(s.access, s.relay, s.owner), 0, at);
    expect(text).toBe("jow: @lead how far is the relay?\n\nlead (agent): Merged.\nNext: the CLI.");
    expect(await writeBlock(new Channel(s.access, s.relay, s.owner), 0, at, "jow", "thanks", false)).toMatch(/^[A-Za-z0-9_-]{22}$/);
    await Bun.sleep(100);
    expect(blocksOf(open.doc).at(-1)).toMatchObject({ kind: "text", author: "jow", text: "thanks" });
  });

  test("an image and a file for a doc are stored sealed, and come back by their reference alone (T580)", async () => {
    const cli = new Channel(s.access, s.relay, s.owner);
    const png = Buffer.from("not really a png but bytes all the same").toString("base64");
    const img = await cli.putImage({ name: "shot.png", mime: "image/png", data: png });
    expect(img.data).toBeUndefined();
    expect(img.ref?.id).toMatch(/^[0-9a-f]{64}$/);
    expect(await new Channel(s.access, s.relay, s.owner).image({ name: img.name, mime: img.mime, ref: img.ref! })).toBe(png);
    const log = Buffer.from("line one\nline two\n").toString("base64");
    const file = await cli.putFileData("trace.log", "text/plain", log);
    expect(file.pieces).toHaveLength(1);
    expect(await new Channel(s.access, s.relay, s.owner).fileData(file)).toBe(log);
    await expect(cli.putImage({ name: "big.png", mime: "image/png", data: Buffer.alloc(300 * 1024).toString("base64") })).rejects.toThrow(/at most 256 KB/);
  });

  test("a relay that never answers fails within the wait instead of hanging", async () => {
    const quiet = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("no", { status: 503 }) });
    try {
      const cli = new Channel(s.access, quiet.url.origin, s.owner);
      const started = Date.now();
      await expect(readDoc(cli, 0, { key: "task:7", th: newDocId() }, 500)).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      quiet.stop(true);
    }
  });
});
