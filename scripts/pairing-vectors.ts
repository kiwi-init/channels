import { connect } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { addBranch, certUntil, nextLink, readDeviceList, rootLink, type DeviceLink, type DeviceLinkBody } from "@kiwi/core/devices.ts";
import { heldIn, standingsIn } from "@kiwi/core/device-standings.ts";
import { generateIdentity, sign, withExchangeKey, type Identity } from "@kiwi/core/identity.ts";
import { certifyMachine } from "@kiwi/core/person.ts";
import { ownHome } from "../test/kiwi-home.ts";

const out = join(import.meta.dir, "..", "rust", "kiwi-daemon", "vectors", "pairing.json");
const relay = "http://127.0.0.1:9";
const kiwiHome = mkdtempSync(join(tmpdir(), "kiwi-pairing-vectors-"));
Object.assign(process.env, ownHome({ KIWI_HOME: kiwiHome }));
process.env.KIWI_RELAY = relay;

const { daemonSock, daemonUnpair, startDaemon } = await import("../src/daemon.ts");
const { saveMachine, takeDeviceList } = await import("../src/machine.ts");

const at = Date.now();
const id = async (name: string): Promise<Identity> => withExchangeKey(await generateIdentity(name));
const person = await id("Ada Lovelace");
const mallory = await id("Mallory");
const desk = await id("desk");
const phone = await id("phone");
const other = await id("other-box");
const machine = await id("machine");
const named = (who: Identity) => ({ pk: who.pk, xpk: who.xpk ?? "", name: who.name });
const seed = { identity: machine, label: "fixture-box", relay };

async function grow(links: DeviceLink[], signer: Identity, body: DeviceLinkBody, when = at): Promise<DeviceLink[]> {
  const read = await readDeviceList(links);
  if (!read.ok) throw new Error(read.why);
  return [...links, await nextLink(read.list, signer, body, when)];
}
const addBody = (who: Identity, as: "desktop" | "phone" | "computer", approve = false, until = certUntil(at)): DeviceLinkBody => ({
  op: "add",
  device: who.pk,
  dxpk: who.xpk ?? "",
  label: who.name,
  os: "Linux",
  as,
  approve,
  until,
});

const root = [await rootLink(person, { pk: desk.pk, xpk: desk.xpk ?? "", label: "desk", os: "macOS", as: "desktop" }, at)];
const links = await grow(root, desk, addBody(machine, "computer"));
const renewed = await grow(links, desk, { op: "renew", device: machine.pk, until: certUntil(at) + 1 });
const revoked = await grow(links, desk, { op: "revoke", device: machine.pk });
const malloryRoot = [await rootLink(mallory, { pk: phone.pk, xpk: phone.xpk ?? "", label: "phone", os: "iOS", as: "phone" }, at)];
const malloryLinks = await grow(malloryRoot, phone, addBody(machine, "computer"));
const withPhone = await grow(links, person, addBody(phone, "phone", true));
const approvedPhone = await grow(await grow(root, desk, addBody(phone, "phone")), person, { op: "approve", device: phone.pk });

const rootRead = await readDeviceList(root);
if (!rootRead.ok) throw new Error(rootRead.why);
const DAY = 86_400_000;
const head = (seq: number, prev: string | null) => ({ kind: "kiwi-device-link", v: 1, person: person.pk, seq, prev, at });
const second = (signer: Identity, over: Record<string, unknown>) => sign(signer, { ...head(2, rootRead.list.head), ...addBody(other, "computer"), ...over });
const first = (signer: Identity, body: DeviceLinkBody) => sign(signer, { ...head(1, null), ...body });
const withOtherPhone = await grow(withPhone, desk, addBody(other, "phone"));

const tamper = (list: DeviceLink[], i: number, k: string, v: unknown): unknown[] => list.map((l, j) => (j === i ? { ...l, [k]: v } : l));
const lists: unknown[][] = [
  links,
  renewed,
  revoked,
  withPhone,
  approvedPhone,
  [],
  tamper(links, 1, "label", "renamed"),
  tamper(links, 1, "extra", 1),
  tamper(links, 0, "seq", 2),
  tamper(links, 1, "prev", null),
  [links[1]],
  await grow(root, desk, addBody(other, "computer", false, certUntil(at) + 2 * 86_400_000)),
  await grow(root, desk, addBody(desk, "desktop")),
  await grow(links, machine, addBody(other, "computer")),
  await grow(links, desk, addBody(phone, "phone", true)),
  await grow(links, desk, { op: "approve", device: machine.pk }),
  await grow(links, desk, { op: "renew", device: other.pk, until: certUntil(at) }),
  await grow(links, desk, { op: "revoke", device: other.pk }),
  [await rootLink(person, { pk: other.pk, xpk: other.xpk ?? "", label: "box", os: "Linux", as: "desktop" }, at), ...links.slice(1)],
  [{ ...links[0], as: "computer" }],
  ["a link"],
  [null],
  [[1]],
  [root[0], await second(desk, { person: mallory.pk })],
  [await first(desk, addBody(desk, "desktop", true))],
  [await first(person, addBody(machine, "computer"))],
  await grow(withOtherPhone, phone, { op: "approve", device: other.pk }),
  await grow(links, desk, { op: "renew", device: machine.pk, until: certUntil(at) + 2 * DAY }),
  await grow(links, desk, { op: "renew", device: machine.pk, until: certUntil(at) }),
  await grow(links, desk, addBody(other, "computer"), certUntil(at) + 1),
  await grow(revoked, desk, addBody(machine, "computer")),
  await grow(links, mallory, addBody(other, "computer")),
  tamper(links, 1, "seq", 1.5),
  tamper(links, 1, "pk", "short"),
  tamper(links, 1, "prev", 5),
  tamper(links, 1, "device", person.pk),
  tamper(links, 1, "dxpk", "x"),
  tamper(links, 1, "label", "x".repeat(65)),
  tamper(links, 1, "os", 5),
  tamper(links, 1, "as", "tablet"),
  tamper(links, 1, "approve", "no"),
  tamper(links, 1, "until", "soon"),
  tamper(links, 1, "op", "steal"),
  tamper(links, 1, "op", "toString"),
  tamper(links, 1, "v", 2),
  tamper(links, 1, "kind", "kiwi-machine-cert"),
  Array.from({ length: 1025 }, () => 0),
];
const reads = await Promise.all(lists.map(async (l) => ({ links: l, read: await readDeviceList(l) })));

const cert = await certifyMachine(person, { pk: machine.pk, xpk: machine.xpk ?? "", label: "fixture-box" }, at);
const otherCert = await certifyMachine(person, { pk: other.pk, xpk: other.xpk ?? "", label: "other" }, at);
const malloryCert = await certifyMachine(mallory, { pk: machine.pk, xpk: machine.xpk ?? "", label: "takeover" }, at);
const certs = [cert, otherCert, { ...cert, label: "renamed" }, { ...cert, extra: 1 }, { ...cert, v: 2 }];

const daemon = await startDaemon(kiwiHome);
const sock = daemonSock(kiwiHome);
const fileNow = (): unknown => JSON.parse(readFileSync(join(kiwiHome, "machine.json"), "utf8"));

const token = readFileSync(join(kiwiHome, "daemon.token"), "utf8").trim();
function ask(verb: string, params: Record<string, unknown>): Promise<{ ok: true } | { ok: false; error: string }> {
  return new Promise((resolve, reject) => {
    const c = connect(sock);
    let buf = "";
    c.on("connect", () => c.write(JSON.stringify({ ...params, id: 1, verb, token }) + "\n"));
    c.on("data", (d) => {
      buf += d.toString();
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const r: unknown = JSON.parse(buf.slice(0, nl));
      c.end();
      if (r && typeof r === "object" && "ok" in r && r.ok === true) resolve({ ok: true });
      else resolve({ ok: false, error: r && typeof r === "object" && "error" in r && typeof r.error === "string" ? r.error : "no error text" });
    });
    c.on("error", reject);
  });
}

const adopts: unknown[] = [];
async function adopt(start: object, params: Record<string, unknown>): Promise<unknown> {
  saveMachine({ ...seed, ...start });
  const before = fileNow();
  const r = await ask("adopt", params);
  const entry = { start: before, params, result: r, after: fileNow() };
  adopts.push(entry);
  return fileNow();
}

const byCert = await adopt({}, { cert, person: named(person) });
const byList = await adopt({}, { links, person: named(person) });
const byRenewed = await adopt({}, { links: renewed, person: named(person) });
await adopt({ cert, person: named(person) }, { links, person: named(person) });
await adopt({ device: { person: named(person), links } }, { cert, person: named(person) });
await adopt({}, { cert });
await adopt({}, { cert, person: { pk: person.pk, name: person.name } });
for (const c of certs.slice(1)) await adopt({}, { cert: c, person: named(person) });
await adopt({}, { cert, person: named(mallory) });
await adopt({}, { cert: malloryCert, person: named(person) });
await adopt({ cert, person: named(person) }, { cert: malloryCert, person: named(mallory) });
await adopt({ device: { person: named(person), links } }, { links: malloryLinks, person: named(mallory) });
await adopt({ device: { person: named(person), links } }, { cert: malloryCert, person: named(mallory) });
await adopt({}, { links: root, person: named(person) });
await adopt({}, { links: revoked, person: named(person) });
await adopt({}, { links, person: named(mallory) });
await adopt({}, { links: tamper(links, 1, "label", "renamed"), person: named(person) });
await adopt({ device: { person: named(person), links: renewed } }, { links, person: named(person) });
await adopt({ device: { person: named(person), links } }, { links, person: named(person) });
await adopt({ label: "kept-label", extra: { kept: true } }, { cert, person: named(person) });
await adopt({ label: "kept-label", extra: { kept: true }, cert: malloryCert }, { links, person: named(person) });
await adopt({ relay: "http://127.0.0.1:8" }, { links, person: named(person) });
await adopt({ relay: "http://127.0.0.1:8" }, { links: root, person: named(person) });
await adopt({ relay: "http://127.0.0.1:8", cert, person: named(person) }, { links, person: named(person) });
await adopt({}, { links: "not a list", cert, person: named(person) });
await adopt({}, { person: named(person) });

const unpairs: unknown[] = [];
for (const start of [byCert, byList, byRenewed, seed, { ...seed, removedBy: person.pk }]) {
  writeFileSync(join(kiwiHome, "machine.json"), JSON.stringify(start, null, 2) + "\n");
  await daemonUnpair(sock);
  unpairs.push({ start, stored: fileNow() });
}

const lost = await id("lost");
const withLost = await grow(links, desk, addBody(lost, "desktop", true));
const lostRemoved = await grow(withLost, desk, { op: "revoke", device: lost.pk });
const lostBranch = await grow(await grow(withLost, lost, { op: "revoke", device: desk.pk }), lost, { op: "renew", device: machine.pk, until: certUntil(at) + 1 });
const lostEqual = await grow(withLost, lost, { op: "revoke", device: desk.pk });
const lostRemovesMachine = await grow(await grow(withLost, lost, { op: "renew", device: desk.pk, until: certUntil(at) + 1 }), lost, { op: "revoke", device: machine.pk });
const ownerNext = await grow(lostRemoved, desk, { op: "renew", device: desk.pk, until: certUntil(at) + 1 });
const branchForged = [...lostBranch.slice(0, -1), { ...lostBranch[lostBranch.length - 1]!, at: at + 1 }];

const takes: unknown[] = [];
async function take(start: object, given: unknown): Promise<object> {
  saveMachine({ ...seed, ...start });
  const before = fileNow();
  const result = await takeDeviceList(given);
  const after = fileNow();
  takes.push({ start: before, links: given, result, after });
  return after && typeof after === "object" ? after : {};
}
const holding = (l: DeviceLink[]) => ({ device: { person: named(person), links: l } });
const byOldCert = { cert, person: named(person) };
await take({}, links);
await take(holding(links), renewed);
await take(holding(renewed), links);
await take(holding(links), links);
await take(holding(links), root);
await take(holding(links), "not a list");
await take(holding(links), malloryLinks);
await take(holding(links), tamper(renewed, 2, "at", at + 1));
await take(holding(links), revoked);
await take(byOldCert, links);
await take(byOldCert, root);
await take(byOldCert, malloryLinks);
await take({ cert: malloryCert, person: named(person) }, links);
await take({ cert: otherCert, person: named(person) }, links);
await take(await take({ ...byOldCert, ...holding(links) }, revoked), links);
await take(holding([]), links);
await take(holding(lostRemoved), withLost);
await take(holding(lostRemoved), lostEqual);
await take(holding(lostRemoved), lostRemovesMachine);
await take(holding(lostRemoved), branchForged);
const split = await take(holding(lostRemoved), lostBranch);
await take(split, lostBranch);
await take(split, lostRemovesMachine);
const past = await take(split, ownerNext);
await take(past, lostBranch);
await take(past, lostRemovesMachine);

const spare = await id("spare");
const withSpare = await grow(withLost, desk, addBody(spare, "desktop", true));
const deskRenews = await grow(withSpare, desk, { op: "renew", device: desk.pk, until: certUntil(at) + 1 });
const lostRenews = await grow(withSpare, lost, { op: "renew", device: lost.pk, until: certUntil(at) + 1 });
const deskRemovesMachine = await grow(withSpare, desk, { op: "revoke", device: machine.pk });
const deskRemovesLost = await grow(withSpare, desk, { op: "revoke", device: lost.pk });
const spareRemovesLost = await grow(withSpare, spare, { op: "revoke", device: lost.pk });
const lostCutsMachine = await grow(withSpare, lost, { op: "revoke", device: machine.pk });
const helper = await id("helper");
const lostAddsHelper = await grow(lostRenews, lost, addBody(helper, "desktop", true));
const helperCutsMachine = await grow(await grow(withSpare, lost, addBody(helper, "desktop", true)), helper, { op: "revoke", device: machine.pk });
const lostAddedThenRemoved = await grow(lostAddsHelper, desk, { op: "revoke", device: lost.pk });

await take(holding(lostRenews), deskRemovesMachine);
await take(await take(holding(deskRenews), lostRenews), deskRemovesMachine);
await take(await take(holding(deskRenews), lostRenews), lostCutsMachine);
const heardLost = await take(await take(holding(lostRenews), deskRenews), deskRemovesLost);
await take(heardLost, deskRemovesLost);
await take(heardLost, lostAddsHelper);
await take(heardLost, lostAddedThenRemoved);
await take(heardLost, lostCutsMachine);
await take(heardLost, helperCutsMachine);
await take(await take(holding(deskRenews), lostRenews), helperCutsMachine);
await take(await take(holding(deskRemovesLost), lostCutsMachine), spareRemovesLost);
await take(await take(holding(deskRemovesLost), lostCutsMachine), deskRemovesMachine);
await take(await take(byOldCert, revoked), links);
await take(heardLost, await grow(lostRenews, lost, { op: "renew", device: lost.pk, until: certUntil(at) + 2 }));
const lostCutsDesk = await grow(withSpare, lost, { op: "revoke", device: desk.pk });
await take(await take(holding(deskRemovesLost), lostCutsDesk), await grow(deskRemovesLost, desk, { op: "renew", device: desk.pk, until: certUntil(at) + 1 }));

const extras = await Promise.all(Array.from({ length: 17 }, (_, i) => id(`extra ${i}`)));
let crowded = withSpare;
for (const x of extras) crowded = await grow(crowded, lost, addBody(x, "desktop", true));
const crowdedKept = await grow(crowded, desk, { op: "renew", device: desk.pk, until: certUntil(at) + 1 });
const cuts = (signer: Identity, targets: Identity[]) => Promise.all(targets.map((x) => grow(crowded, signer, { op: "revoke", device: x.pk })));
const lostFull = { device: { person: named(person), links: crowdedKept, branches: await cuts(lost, extras.slice(0, 4)) } };
await take(lostFull, (await cuts(lost, extras.slice(4, 5)))[0]!);
await take(lostFull, await grow(crowded, desk, { op: "revoke", device: lost.pk }));
await take(lostFull, (await cuts(person, extras.slice(4, 5)))[0]!);
const allFull = { device: { person: named(person), links: crowdedKept, branches: (await Promise.all(extras.slice(0, 16).map((x, i) => cuts(x, [extras[i + 1]!])))).flat() } };
await take(allFull, await grow(crowded, desk, { op: "revoke", device: lost.pk }));
await take(allFull, await grow(crowded, extras[16]!, { op: "revoke", device: extras[0]!.pk }));
const grown = await grow(lostFull.device.branches[0]!, lost, { op: "renew", device: machine.pk, until: certUntil(at) + 1 });
await take(await take(lostFull, grown), await grow(grown, lost, { op: "revoke", device: extras[5]!.pk }));

await adopt({ cert, person: named(person), removedBy: person.pk }, { links, person: named(person) });
await adopt(heardLost, { links: deskRemovesLost, person: named(person) });
await adopt(heardLost, { links: lostAddsHelper, person: named(person) });
await adopt({ device: { person: named(person), links: withSpare, branches: [deskRemovesMachine] } }, { links: lostRenews, person: named(person) });

const helperRemovesLost = await grow(lostAddsHelper, helper, { op: "revoke", device: lost.pk });
const lostLeaves = await grow(lostAddsHelper, lost, { op: "revoke", device: lost.pk });
await take(heardLost, helperRemovesLost);
await take(heardLost, lostLeaves);
await take(await take(holding(lostAddsHelper), deskRenews), deskRemovesLost);
await take(await take(holding(lostLeaves), deskRenews), deskRemovesLost);
const withoutBox = await grow(await grow(root, desk, addBody(lost, "desktop", true)), desk, addBody(spare, "desktop", true));
const lostAddsMachine = await grow(withoutBox, lost, addBody(machine, "computer"));
const boxHeld = await take(holding(lostAddsMachine), await grow(withoutBox, desk, { op: "revoke", device: lost.pk }));
await take(boxHeld, await grow(lostAddsMachine, lost, { op: "revoke", device: lost.pk }));
await take(boxHeld, await grow(lostAddsMachine, desk, { op: "revoke", device: lost.pk }));

let state = 207;
const pick = (n: number): number => {
  state = (state * 48_271) % 2_147_483_647;
  return state % n;
};
const bare = (tag: string, op: string, pk: string, device: string, approve: boolean) => ({ op, pk, device, person: "p", sig: tag, ...(op === "add" ? { approve } : {}) }) as unknown as DeviceLink;
function wander(from: DeviceLink[], steps: number, tag: string): DeviceLink[] {
  const list = [...from];
  for (let i = 0; i < steps; i++) {
    const here = new Map<string, boolean>();
    const gone = new Set<string>();
    for (const l of list) {
      if (l.op === "add") here.set(l.device, l.approve);
      if (l.op === "approve") here.set(l.device, true);
      if (l.op === "revoke") gone.add(l.device);
    }
    const signers = ["p", ...[...here].flatMap(([pk, approves]) => (approves && !gone.has(pk) ? [pk, pk, pk] : []))];
    const signer = signers[pick(signers.length)]!;
    const fresh = [..."abcdefgh"].filter((x) => !here.has(x));
    const listed = [...here.keys()].filter((x) => !gone.has(x));
    const op = !listed.length || (fresh.length && pick(5) < 2) ? "add" : (["revoke", "revoke", "approve", "renew"] as const)[pick(4)]!;
    if (op === "add" && !fresh.length) continue;
    const on = op === "add" ? fresh[pick(fresh.length)]! : listed[pick(listed.length)]!;
    list.push(bare(`${tag}.${list.length}`, op, signer, on, pick(3) > 0));
  }
  return list;
}
const judged = Array.from({ length: 80 }, (_, n) => {
  const start = wander([bare(`${n}`, "add", "p", "a", true)], 2 + pick(3), `${n}`);
  const kept = wander(start, 1 + pick(5), `${n}k`);
  const given = Array.from({ length: 1 + pick(7) }, (_, b) => wander(kept.slice(0, 1 + pick(kept.length)), 1 + pick(4), `${n}b${b}`));
  let branches: DeviceLink[][] = [];
  const steps = given.map((g) => {
    const next = addBranch(kept, branches, g, "a");
    branches = next ?? branches;
    return next && next.map((b) => given.indexOf(b));
  });
  const held = heldIn(kept, given);
  return { kept, given, steps, standings: Object.fromEntries(standingsIn([kept, ...given])), devices: Object.fromEntries(held.devices), approvals: Object.fromEntries(held.approvals) };
});

await daemon.stop();
rmSync(kiwiHome, { recursive: true, force: true });

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify({ at, relay, reads, adopts, unpairs, takes, judged }) + "\n");
console.log(`wrote ${out}: ${reads.length} lists, ${adopts.length} adopts, ${unpairs.length} unpairs, ${takes.length} takes, ${judged.length} judged`);
