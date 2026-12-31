import { afterAll, beforeEach, expect, test } from "bun:test"
import { inviteInfo, NoAnswer } from "@kiwi/channel/join-ask.ts"
import { newRoomId } from "@kiwi/core/crypto.ts"
import { encodeJoinCode, ownerFingerprint } from "@kiwi/core/join-code.ts"
import { generateIdentity } from "@kiwi/core/identity.ts"
import { inviteOwner } from "~/live/invites"
import { lookUpInvite } from "~/live/join-rare"

const owner = await generateIdentity("maya")
const code = encodeJoinCode({ roomId: newRoomId(), ownerFp: await ownerFingerprint(owner.pk) })
const stalled = () => new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"ownerPk":')) })
let answer: () => Response | Promise<Response> = () => new Response()
const relay = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: () => answer() })
const before = Reflect.get(globalThis, "window")
Reflect.set(globalThis, "window", { kiwi: { relayUrl: `http://127.0.0.1:${relay.port}` } })

const kept = new Map<string, string>()
const storage = Reflect.get(globalThis, "localStorage")
Reflect.set(globalThis, "localStorage", {
  getItem: (key: string) => kept.get(key) ?? null,
  setItem: (key: string, value: string) => void kept.set(key, value),
  removeItem: (key: string) => void kept.delete(key),
})
beforeEach(() => kept.clear())

afterAll(() => {
  Reflect.set(globalThis, "localStorage", storage)
  Reflect.set(globalThis, "window", before)
  relay.stop(true)
})

const failure = (wait: number) =>
  inviteInfo(code, wait).then(
    () => null,
    (err: unknown) => err
  )

test("a relay that never answers ends the lookup", async () => {
  answer = () => new Promise(() => {})
  expect(await failure(100)).toBeInstanceOf(NoAnswer)
})

test("an answer that stops halfway ends it too", async () => {
  answer = () => new Response(stalled())
  expect(await failure(100)).toBeInstanceOf(NoAnswer)
})

test("an answer in time and a refusal stay what they are", async () => {
  answer = () => Response.json({ ownerPk: owner.pk, ownerName: "maya" })
  expect(await inviteInfo(code, 5_000)).toEqual({ ownerName: "maya" })
  answer = () => Response.json({ error: "gone", tag: "ChannelGone" }, { status: 410 })
  expect(await inviteInfo(code, 5_000)).toBeNull()
  answer = () => new Response("not json", { status: 502 })
  const refused = await failure(5_000)
  expect(refused).not.toBeInstanceOf(NoAnswer)
  expect(String(refused)).toContain("502")
})

const named = (ownerName: string | null) => Response.json({ ownerPk: owner.pk, ownerName })

async function lookUpHeld(): Promise<{ found: ReturnType<typeof lookUpInvite>; reply: (r: Response) => void }> {
  const asked = Promise.withResolvers<void>()
  const held = Promise.withResolvers<Response>()
  answer = () => {
    asked.resolve()
    return held.promise
  }
  const found = lookUpInvite(code)
  await asked.promise
  return { found, reply: held.resolve }
}

test("an older lookup that answers last leaves the newer owner name alone", async () => {
  const older = await lookUpHeld()
  const newer = await lookUpHeld()
  newer.reply(named("maya r"))
  await newer.found
  expect(inviteOwner(code)).toBe("maya r")
  older.reply(named("maya"))
  expect(await older.found).toMatchObject({ owner: "maya", state: "ok" })
  expect(inviteOwner(code)).toBe("maya r")
})

test("an older answer still counts when the newer lookup failed, and a later one replaces it", async () => {
  const older = await lookUpHeld()
  const newer = await lookUpHeld()
  newer.reply(Response.json({ error: "busy" }, { status: 503 }))
  expect(await newer.found.catch(() => "refused")).toBe("refused")
  older.reply(named("maya"))
  await older.found
  expect(inviteOwner(code)).toBe("maya")
  answer = () => named("maya r")
  await lookUpInvite(code)
  expect(inviteOwner(code)).toBe("maya r")
})

test("a newer answer without a name does not keep an older one's name out", async () => {
  const older = await lookUpHeld()
  const newer = await lookUpHeld()
  newer.reply(named(null))
  expect(await newer.found).toMatchObject({ owner: null, state: "ok" })
  older.reply(named("maya"))
  await older.found
  expect(inviteOwner(code)).toBe("maya")
})
