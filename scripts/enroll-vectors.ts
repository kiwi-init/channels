import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { askToEnroll, enrollDigits, enrollMailbox, enrollNonce } from "@kiwi/core/enroll.ts";
import { personFingerprint } from "@kiwi/core/fingerprint.ts";
import { generateIdentity, withExchangeKey } from "@kiwi/core/identity.ts";

const out = join(import.meta.dir, "..", "rust", "kiwi-proto", "vectors", "enroll.json");
const id = "vector-ask-id";
const at = 1_700_000_000_000;

async function one(slot: "a" | "b", value: unknown) {
  const asker = await withExchangeKey(await generateIdentity("machine"));
  const app = await withExchangeKey(await generateIdentity("desk"));
  if (!app.xpk) throw new Error("no exchange key");
  const { ask, nonce } = await askToEnroll(asker, { label: "box", os: "Linux", as: "computer" }, at);
  const answer = { device: app.pk, dxpk: app.xpk, nonce: enrollNonce() };
  const sent: string[] = [];
  const keep = Object.assign(
    async (_url: string | URL | Request, init?: RequestInit) => {
      sent.push(String(init?.body));
      return new Response("{}");
    },
    { preconnect: fetch.preconnect },
  );
  const mailbox = await enrollMailbox("http://127.0.0.1:9", app, { id, at, ask, answer: { ...answer, at }, reveal: { nonce, at } }, keep);
  await mailbox.put(slot, value);
  const { box } = JSON.parse(sent[0] ?? "{}") as { box: string };
  return {
    id,
    asker,
    app,
    ask,
    nonce,
    answer,
    digits: await enrollDigits(ask, answer, nonce),
    slot,
    mailbox: mailbox.id,
    box,
    text: JSON.stringify(value),
    fingerprint: await personFingerprint(app.pk),
  };
}

const cases = [await one("b", { kind: "kiwi-enroll-grant", person: { name: "Ada é" } }), await one("a", "hello"), await one("b", null)];
writeFileSync(out, JSON.stringify({ cases }, null, 2) + "\n");
console.log(`wrote ${out}`);
