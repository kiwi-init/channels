import { afterAll, expect, test } from "bun:test"
import { inviteInfo, NoAnswer } from "@kiwi/channel/join.ts"
import { encodeJoinCode, newRoomId, ownerFingerprint } from "@kiwi/core/crypto.ts"
import { generateIdentity } from "@kiwi/core/identity.ts"

const owner = await generateIdentity("maya")
const code = encodeJoinCode({ roomId: newRoomId(), ownerFp: await ownerFingerprint(owner.pk) })
const stalled = () => new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"ownerPk":')) })
let answer: () => Response | Promise<Response> = () => new Response()
const relay = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: () => answer() })
const before = Reflect.get(globalThis, "window")
Reflect.set(globalThis, "window", { kiwi: { relayUrl: `http://127.0.0.1:${relay.port}` } })

afterAll(() => {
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
