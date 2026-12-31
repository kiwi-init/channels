import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

import type { StoreSnapshot } from "../../../desktop/src/bridge.ts"
import { makeBridge, type Call, type CallArgs, type CallValue, type Handlers } from "../../../desktop/src/calls.ts"
import { useHost as setHost } from "../../../desktop/src/host.ts"
import { handlers } from "../../../desktop/src/ipc/handlers.ts"
import { fakeHost } from "../../../test/fake-host.ts"
import { appCan, askServedBy } from "~/live/app-can"

const snapshot: StoreSnapshot = { relayUrl: "https://relay.example", person: null, channels: [], computers: [], phones: [], pending: [], personalities: [] }

function installedApp() {
  const { host } = fakeHost()
  setHost(host)
  const table: Handlers = handlers(host)
  return makeBridge({
    snapshot,
    channels: { request: () => new Promise(() => {}), onPush: () => () => {}, onRestart: () => () => {} },
    listen: () => () => {},
    call: async <K extends Call>(name: K, ...args: CallArgs<K>): Promise<CallValue<K>> => {
      const fn: Handlers[K] = table[name]
      return fn(...args)
    },
  })
}

async function servedBy(app: ReturnType<typeof installedApp>): Promise<ReadonlySet<string>> {
  const got = await askServedBy(app)
  if (!got.ok) throw new Error("the app didn't answer")
  return got.calls
}

function askedByTheUi(): string[] {
  const ui = join(import.meta.dir, "..")
  return readdirSync(ui, { recursive: true, encoding: "utf8" })
    .filter((f) => /\.tsx?$/.test(f) && !/\.test\./.test(f))
    .flatMap((f) => [...readFileSync(join(ui, f), "utf8").matchAll(/\b(?:useAppCan|appCan)\("([^"]+)"\)/g)].map((m) => m[1] ?? ""))
}

describe("a newer UI asks the installed app what it serves (#1118)", () => {
  test("in a plain browser there's no app, so the UI's own calls all work", async () => {
    expect(await appCan("kiwi.startAgent")).toBe(true)
  })

  test("an app from before capabilities serves none of the newer calls", async () => {
    const old = {} as Parameters<typeof askServedBy>[0]
    expect(await askServedBy(old)).toEqual({ ok: true, calls: new Set() })
  })

  test("an app that answers lists its channel calls", async () => {
    const calls = await askServedBy({ capabilities: async () => ({ contract: "1.11.0", channelCalls: ["send", "makeRoom"] }) })
    expect(calls).toEqual({ ok: true, calls: new Set(["send", "makeRoom", "kiwi.capabilities"]) })
  })

  test("an app whose answer fails gives no list", async () => {
    expect(await askServedBy({ capabilities: async () => Promise.reject(new Error("no such call")) })).toEqual({ ok: false })
  })

  test("this app's own answer covers every call the UI asks about, starting an agent included", async () => {
    const served = await servedBy(installedApp())
    const asked = askedByTheUi()
    expect(asked).toContain("kiwi.startAgent")
    expect(asked.filter((call) => !served.has(call))).toEqual([])
  })

  test("an app from before startAgent still answers no to it, and yes to what it has", async () => {
    const older: Partial<ReturnType<typeof installedApp>> = installedApp()
    delete older.startAgent
    const served = await servedBy(older as ReturnType<typeof installedApp>)
    expect(served.has("kiwi.startAgent")).toBe(false)
    expect(served.has("makeRoom")).toBe(true)
  })

  test("a capability answer that failed once is asked again, and a later success is kept", async () => {
    const g = globalThis as { window?: unknown }
    const had = "window" in g
    const saved = g.window
    let calls = 0
    const kiwi = {
      getSnapshot: () => snapshot,
      capabilities: async () => {
        calls++
        if (calls === 1) throw new Error("transient ipc failure")
        return { contract: "1.12.0", channelCalls: ["makeRoom"] }
      },
    }
    g.window = { kiwi }
    try {
      expect(await appCan("makeRoom")).toBe(false)
      expect(await appCan("makeRoom")).toBe(true)
      expect(await appCan("makeRoom")).toBe(true)
      expect(calls).toBe(2)
    } finally {
      if (had) g.window = saved
      else Reflect.deleteProperty(g, "window")
    }
  })
})
