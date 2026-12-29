import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { newChannelKey, newRoomId, seal, sealWith, type ChannelAccess } from "../../../packages/core/src/crypto.ts";
import { canonical, generateIdentity, signText, type Identity } from "../../../packages/core/src/identity.ts";
import { sealSnapshot } from "../../../packages/core/src/snapshot.ts";
import { fold, type FoldBase } from "../../../packages/core/src/state.ts";
import type { Message } from "../../../packages/core/src/protocol.ts";

const room = newRoomId();
const key = newChannelKey();
const [owner, finch] = [await generateIdentity("wren"), await generateIdentity("finch")];

async function signedAsGiven(id: Identity, obj: object): Promise<object> {
  const unsigned = { ...obj, pk: id.pk };
  return { ...unsigned, sig: await signText(id, canonical(unsigned)) };
}

const swapped = (o: object, was: string, now: string): object => JSON.parse(JSON.stringify(o).replaceAll(was, now)) as object;
const message = (extra: object): object => ({ v: 1, id: "m1", from: "wren", kind: "msg", body: "hi", ts: 1_700_000_000_000, ...extra });
const event = (ev: object): object => message({ kind: "event", body: "", ev });

const texts: [name: string, sent: string, read: string][] = [
  ["whole", "a😀b", "a😀b"],
  ["first half", "a\ud83d", "a\ufffd"],
  ["second half", "\ude00b", "\ufffdb"],
  ["halves swapped", "\ude00\ud83d", "\ufffd\ufffd"],
  ["half before a whole one", "\ud83d😀", "\ufffd😀"],
  ["beside a private character", "\ue000\ud83d\uf8ff", "\ue000\ufffd\uf8ff"],
  ["a spelled out escape", "\\ud83d", "\\ud83d"],
];
const places: [name: string, make: (text: string) => object, path: string][] = [
  ["body", (t) => message({ body: t }), "/body"],
  ["from", (t) => message({ from: t }), "/from"],
  ["title", (t) => event({ op: "task.add", title: t }), "/ev/title"],
  ["path", (t) => event({ op: "claim", paths: [t], ttl: 60_000 }), "/ev/paths/0"],
  ["unknown field", (t) => message({ later: { [t]: t, "😀": 1, "\ue001": 2, z: 3 } }), "/body"],
];

const messages: object[] = [];
for (const [name, sent, read] of texts)
  for (const [place, make, path] of places) {
    const payload = await signedAsGiven(owner, make(sent));
    const want = path === "/body" && place !== "body" ? "hi" : read;
    messages.push({ name: `${name} in ${place}`, path, want, sigOk: true, ...(await seal(key, room, payload)) });
    if (sent === read || place === "from") continue;
    const other = swapped(payload, JSON.stringify(payload).includes("\\ud83d") ? "\\ud83d" : "\\ude00", "\\udbff");
    messages.push({ name: `another half than ${name} in ${place}`, path, want, sigOk: false, ...(await seal(key, room, other)) });
  }

const letters: object[] = [];
for (const [name, sent, read] of texts) letters.push({ name, want: read, room: "r1", n: 1, ...(await seal(key, `${room}/room/r1/1`, await signedAsGiven(owner, message({ body: sent })))) });

const records: object[] = [];
for (const [name, sent, read] of texts) {
  const record = { room, member: finch.pk, mxpk: finch.xpk, name: "finch", kind: "agent", at: 1 };
  const sealed = async (o: object) => sealWith(key, JSON.stringify(await signedAsGiven(owner, o)), `mc-member\n${room}`);
  records.push({ name: `${name} in about`, want: read, box: await sealed({ ...record, about: sent }) });
  records.push({ name: `${name} in name`, want: null, box: await sealed({ ...record, name: sent }) });
}

const access: ChannelAccess = { roomId: room, ownerPk: owner.pk, ownerXpk: owner.xpk ?? "", epoch: 0, keys: { "0": key } };
const title = "a\ud83d";
const log: Message[] = [{ v: 1, id: "m1", from: "wren", kind: "event", body: "", ts: 1, seq: 1, rts: 1, sigOk: true, ev: { op: "task.add", title }, pk: owner.pk, sig: "s" } as Message];
const roster = [{ name: "wren", pk: owner.pk, at: 1, active: true, owner: true, kind: "human" }] as unknown as Parameters<typeof fold>[1];
const bases: FoldBase[] = [];
fold(log, roster, 2, null, null, null, (b) => void bases.push(b));
const snapshot = bases[0] && (await sealSnapshot(owner, access, bases[0]));
if (!snapshot) throw new Error("no snapshot to record");

const cache = [{ v: 1, id: "m1", from: "wren", kind: "msg", body: "a\ud83d", ts: 1, seq: 1, sigOk: true }].map((m) => JSON.stringify(m)).join("\n");

writeFileSync(
  join(import.meta.dir, "halves.json"),
  JSON.stringify({ room, key, owner: owner.pk, ownerXpk: owner.xpk, member: finch.pk, messages, letters, records, snapshot: { env: snapshot, want: "a\ufffd" }, cache: { text: cache, want: "a\ufffd" } }, null, 1) + "\n",
);
