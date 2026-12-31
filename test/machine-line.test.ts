import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signRequest } from "@kiwi/core/auth.ts";
import { certUntil, nextLink, readDeviceList, rootLink, type DeviceLink, type DeviceLinkBody } from "@kiwi/core/devices.ts";
import { generateIdentity, withExchangeKey, type Identity } from "@kiwi/core/identity.ts";
import { readAsk } from "@kiwi/core/machine-ask.ts";
import { LineEnd, RowSets } from "@kiwi/core/machine-line.ts";
import { newSecret } from "@kiwi/core/mailbox.ts";
import { WS_PROTOCOL } from "@kiwi/core/protocol.ts";
import { askOnLine, closeLines, doingOnLine, sessionOnLine } from "../desktop/src/machine-line.ts";
import { leadReach, leadSend, leadTurns } from "../desktop/src/lead-turns.ts";
import { signedInAgain, store } from "../desktop/src/store.ts";
import { startRelay } from "../src/relay/bun.ts";
import { LineMeter, machineScope } from "../src/relay/machine.ts";

setDefaultTimeout(30_000);

type Raw = Record<string, unknown>;

const dataDir = mkdtempSync(join(tmpdir(), "kiwi-machine-line-"));
let server: ReturnType<typeof startRelay>;
let relay: string;
let person: Identity;
let desk: Identity;
let phone: Identity;
let sibling: Identity;
let box: Identity;
let links: DeviceLink[];
let daemon: Computer | null = null;

const key = async (name: string) => withExchangeKey(await generateIdentity(name));
const listed = (d: Identity, as: "desktop" | "phone" | "computer", approve = false): DeviceLinkBody => ({
  op: "add",
  device: d.pk,
  dxpk: d.xpk!,
  label: d.name!,
  os: "",
  as,
  approve,
  until: certUntil(Date.now()),
});

async function grow(from: DeviceLink[], signer: Identity, body: DeviceLinkBody): Promise<DeviceLink[]> {
  const read = await readDeviceList(from);
  if (!read.ok) throw new Error(read.why);
  return [...from, await nextLink(read.list, signer, body)];
}

async function register(as: DeviceLink[]): Promise<number> {
  const path = `/v1/machine/${box.pk}`;
  const body = JSON.stringify({ links: as });
  const auth = await signRequest(box, machineScope(box.pk), "PUT", path, body);
  return (await fetch(relay + path, { method: "PUT", headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" }, body })).status;
}

async function socket(signer: Identity, sub: string): Promise<{ ws: WebSocket; opened: Promise<boolean> }> {
  const path = `/v1/machine/${box.pk}/${sub}`;
  const ws = new WebSocket(relay.replace("http", "ws") + path, [WS_PROTOCOL, await signRequest(signer, machineScope(box.pk), "GET", path)]);
  const opened = new Promise<boolean>((r) => {
    ws.onopen = () => r(true);
    ws.onerror = () => r(false);
  });
  return { ws, opened };
}

type Answering = (ask: Raw) => Raw | null;

class Computer {
  readonly ends = new Map<string, LineEnd>();
  readonly gone: string[] = [];
  readonly asked: Raw[] = [];
  readonly raw: string[] = [];
  answer: Answering = () => ({ ok: true });
  private work: Promise<void> = Promise.resolve();

  private constructor(private readonly ws: WebSocket) {
    ws.onmessage = (e) => (this.work = this.work.then(() => this.take(String(e.data))));
  }

  static async start(): Promise<Computer> {
    const { ws, opened } = await socket(box, "ws");
    const c = new Computer(ws);
    expect(await opened).toBe(true);
    return c;
  }

  stop(): void {
    this.ws.close();
  }

  async say(line: string, message: Raw): Promise<void> {
    for (const b of await this.ends.get(line)!.seal(message)) this.ws.send(JSON.stringify({ line, box: b }));
  }

  private async take(data: string): Promise<void> {
    this.raw.push(data);
    const f = JSON.parse(data) as { line?: string; box: string; gone?: true };
    if (!f.line) return;
    if (f.gone) return void this.gone.push(f.line);
    const end = this.ends.get(f.line);
    if (!end) {
      const read = await readAsk(box, f.box, { person: person.pk, list: await list(), claim: () => true });
      if (!read.ok) throw new Error(read.why);
      expect([read.ask.verb, read.ask.args]).toEqual(["line", {}]);
      this.ends.set(f.line, await LineEnd.open(read.ask.reply, "machine"));
      return this.say(f.line, { n: 0, ok: true });
    }
    const got = await end.read(f.box);
    if (got.state !== "message") return;
    const ask = got.message as Raw;
    this.asked.push(ask);
    const said = this.answer(ask);
    if (said) await this.say(f.line, { ...said, n: ask["n"] });
  }
}

const list = async () => {
  const read = await readDeviceList(links);
  return read.ok ? read.list : null;
};
const asker = (signer: Identity = desk) => ({ signer, person: person.pk, relay });
const to = () => ({ pk: box.pk, xpk: box.xpk! });
const why = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => "answered",
    (e: Error) => e.message,
  );

beforeAll(() => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
  relay = server.url.origin;
});

beforeEach(async () => {
  closeLines();
  daemon?.stop();
  [person, desk, phone, sibling, box] = (await Promise.all(["person", "desk", "phone", "sibling", "box"].map(key))) as [Identity, Identity, Identity, Identity, Identity];
  links = [await rootLink(person, { pk: desk.pk, xpk: desk.xpk!, label: "desk", os: "", as: "desktop" })];
  for (const body of [listed(phone, "phone"), listed(sibling, "computer"), listed(box, "computer")]) links = await grow(links, desk, body);
  expect(await register(links)).toBe(204);
  daemon = await Computer.start();
});

afterAll(() => {
  closeLines();
  daemon?.stop();
  server.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
});

test("the relay opens a line for the person's approving apps, and for no phone, other computer or stranger", async () => {
  for (const [who, may] of [
    [desk, true],
    [person, true],
    [phone, false],
    [sibling, false],
    [box, false],
    [await key("stranger"), false],
  ] as const) {
    const { ws, opened } = await socket(who, "line");
    expect([who.name, await opened]).toEqual([who.name, may]);
    ws.close();
  }
});

test("a session read over a line is whole each time, though only what changed is sent, and the relay sees none of it", async () => {
  const row = (id: string, text: string) => ({ id, at: 1, kind: "text", text });
  const answers = [
    { rows: [row("a", "kumquat"), row("b", "two")], skip: 0, keep: 0 },
    { rows: [row("c", "three")], skip: 1, keep: 1 },
  ];
  daemon!.answer = () => ({ ok: true, hosted: true, working: true, more: false, seen: "s", ...answers.shift() });
  const ask = { room: "r", agent: "fox-in-the-den", limit: 2 };
  const texts = async (seen?: string) => {
    const got = await sessionOnLine(asker(), to(), { ...ask, ...(seen ? { seen } : {}) });
    return got.hosted && "rows" in got ? got.rows.map((r) => ("text" in r ? r.text : "")) : null;
  };
  expect(await texts()).toEqual(["kumquat", "two"]);
  expect(await texts("s")).toEqual(["two", "three"]);
  expect(daemon!.asked[1]).toMatchObject({ verb: "session", seen: "s", working: true });
  expect(daemon!.ends.size).toBe(1);
  expect(daemon!.raw.join("")).not.toContain(ask.agent);
});

test("a removed app's line closes at once and doesn't open again", async () => {
  daemon!.answer = (a) => (a["verb"] === "hold" ? null : { ok: true });
  links = await grow(links, desk, listed(await key("laptop"), "desktop", true));
  const read = await readDeviceList(links);
  if (!read.ok) throw new Error(read.why);
  await register(links);
  await askOnLine(asker(), to(), "doing", {});
  const held = why(askOnLine(asker(), to(), "hold", {}));
  links = [...links, await nextLink(read.list, person, { op: "revoke", device: desk.pk })];
  expect(await register(links)).toBe(204);
  expect(await held).toContain("closed");
  expect(await (await socket(desk, "line")).opened).toBe(false);
});

test("a line closes when the computer goes away, and says whether the ask had been sent", async () => {
  daemon!.answer = () => null;
  const held = askOnLine(asker(), to(), "turn-submit", {}).catch((e: unknown) => e);
  while (!daemon!.asked.length) await Bun.sleep(5);
  daemon!.stop();
  expect(await held).toMatchObject({ sent: true });
  expect(await askOnLine(asker(), to(), "turn-submit", {}).catch((e: unknown) => e)).toMatchObject({ sent: false });
});

test("an orchestrator there gets the app's words with a proof made for that computer, and a lost answer never sends them another way", async () => {
  const { relayUrl, person: wasPerson, channels, computers } = store;
  const me = await key("jow");
  Object.assign(store, {
    relayUrl: relay,
    person: { name: "person", pk: person.pk, sk: person.sk, xpk: person.xpk!, xsk: person.xsk! },
    channels: [{ label: "c", idName: "jow", pk: me.pk, sk: me.sk, roomId: "r" }],
    computers: [{ machinePk: box.pk, machineXpk: box.xpk!, label: "box", os: "" }],
  });
  signedInAgain();
  try {
    const ask = { room: "r", agent: "atlas", agentPk: "atlas-pk", on: box.pk };
    const send = { ...ask, id: "0123456789abcdef", body: "ship it" };
    daemon!.answer = (a) => (a["verb"] === "turn-reach" ? { ok: true, takes: true, images: true, midTurn: "joins" } : a["verb"] === "turns" ? { ok: false, code: "not_lead", error: "not now" } : null);
    expect(await leadReach(ask)).toEqual({ takes: true, images: true, midTurn: "joins" });
    expect(await leadTurns(ask)).toEqual({ refused: "not_lead", why: "not now" });
    const lost = why(leadSend(send));
    while (daemon!.asked.at(-1)?.["verb"] !== "turn-submit") await Bun.sleep(5);
    expect(daemon!.asked.at(-1)).toMatchObject({ payload: { body: "ship it", pk: me.pk }, proof: { machine: box.pk, by: person.pk, agent: "atlas" }, person: { pk: person.pk } });
    daemon!.stop();
    expect(await lost).toContain("closed");
    expect(await why(leadSend(send))).not.toBe("answered");
    expect(await leadSend({ ...send, id: "fedcba9876543210" })).toMatchObject({ refused: null });
    expect(await leadReach(ask)).toMatchObject({ takes: false, code: null });
  } finally {
    Object.assign(store, { relayUrl, channels, computers, person: wasPerson });
  }
});

test("a frame that isn't the next one ends the line", async () => {
  daemon!.answer = () => null;
  const held = why(askOnLine(asker(), to(), "doing", {}));
  while (!daemon!.asked.length) await Bun.sleep(5);
  const [line, end] = [...daemon!.ends][0]!;
  await end.seal({ skipped: true });
  await daemon!.say(line, { n: 1, ok: true });
  expect(await held).toBe("that computer's answer couldn't be read");
  while (!daemon!.gone.length) await Bun.sleep(5);
  expect(daemon!.gone).toEqual([line]);
});

test("what agents there do now comes from the last answer, without waiting for the next", async () => {
  daemon!.answer = (a) => (a["seen"] ? null : { ok: true, seen: "x", agents: [{ agent: "fox", working: true, step: null }] });
  const fox = [{ agent: "fox", working: true, step: null }];
  expect(await doingOnLine(asker(), to(), "r")).toEqual(fox);
  while (daemon!.asked.length < 2) await Bun.sleep(20);
  expect(await doingOnLine(asker(), to(), "r")).toEqual(fox);
});

test("long messages cross in pieces, and a reader without the rows an answer builds on refuses it", async () => {
  const secret = newSecret();
  const [app, there] = await Promise.all([LineEnd.open(secret, "app"), LineEnd.open(secret, "machine")]);
  const long = { text: "é🦀".repeat(50_000) };
  const boxes = await app.seal(long);
  expect(boxes.length).toBeGreaterThan(1);
  const got = [];
  for (const b of boxes) got.push(await there.read(b));
  expect(got.at(-1)).toEqual({ state: "message", message: long });
  expect(await app.read(boxes[0]!)).toEqual({ state: "broken" });
  expect(new RowSets().whole("k", { rows: [1], skip: 0, keep: 2 })).toBeNull();
});

test("one line carries only so much a minute", () => {
  const meter = new LineMeter();
  const frame = "x".repeat(250_000);
  let took = 0;
  while (meter.takes(frame, 100_000)) took += 1;
  expect(took).toBeGreaterThan(300);
  expect(took).toBeLessThan(500);
  expect(meter.takes(frame, 160_000)).toBe(true);
  expect(meter.takes("x".repeat(300_000), 160_000)).toBe(false);
});
