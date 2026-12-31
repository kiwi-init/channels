import { afterAll, expect, test } from "bun:test"

const g = globalThis as { window?: unknown; fetch: typeof fetch }
const was = { window: g.window, fetch: g.fetch }
let token: string | null = "t"
let answer: () => Promise<Response> = async () => new Response(null, { status: 500 })
let limit: AbortSignal | null | undefined
g.window = { addEventListener: () => {}, removeEventListener: () => {}, kiwi: { getSnapshot: () => ({}), onStore: () => {}, getToken: async () => token } }
g.fetch = Object.assign(
  (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    limit = init?.signal
    return answer()
  },
  { preconnect: was.fetch.preconnect }
)

const { myUsage } = await import("~/live/usage")

afterAll(() => {
  g.window = was.window
  g.fetch = was.fetch
})

test("only an answer that says so means there is no usage (#3874)", async () => {
  answer = async () => Response.json({ used: 3 })
  expect(await myUsage()).toMatchObject({ used: 3 })
  expect(limit).toBeInstanceOf(AbortSignal)
  answer = async () => new Response(null, { status: 404 })
  expect(await myUsage()).toBeNull()
  answer = async () => new Response(null, { status: 401 })
  expect(await myUsage()).toBeNull()
  token = null
  expect(await myUsage()).toBeNull()
})

test("no connection, a busy relay and a broken one are failures", async () => {
  token = "t"
  answer = async () => {
    throw new TypeError("fetch failed")
  }
  await expect(myUsage()).rejects.toThrow("fetch failed")
  answer = async () => new Response(null, { status: 503 })
  await expect(myUsage()).rejects.toThrow("503")
  answer = async () => new Response(null, { status: 429 })
  await expect(myUsage()).rejects.toThrow("429")
})
