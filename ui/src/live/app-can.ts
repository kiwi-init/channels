import { useEffect, useState } from "react"

import { bridge, type KiwiBridge } from "@kiwi/secrets/secrets.ts"

const ownCalls = (b: object): string[] =>
  Object.entries(b)
    .filter(([, call]) => typeof call === "function")
    .map(([name]) => `kiwi.${name}`)

type Served = { ok: true; calls: ReadonlySet<string> | null } | { ok: false }

async function askServedBy(b: Pick<KiwiBridge, "capabilities">): Promise<Served> {
  if (typeof b.capabilities !== "function") return { ok: true, calls: new Set<string>() }
  try {
    const { channelCalls } = await b.capabilities()
    return { ok: true, calls: new Set([...channelCalls, ...ownCalls(b)]) }
  } catch {
    // An app that can't say what it serves is treated as serving none of the newer calls until it answers.
    return { ok: false }
  }
}

export async function callsServedBy(b: Pick<KiwiBridge, "capabilities"> | null): Promise<ReadonlySet<string> | null> {
  if (!b) return null
  const got = await askServedBy(b)
  return got.ok ? got.calls : new Set<string>()
}

let served: Promise<ReadonlySet<string> | null> | null = null

function servedCalls(): Promise<ReadonlySet<string> | null> {
  if (served) return served
  const b = bridge()
  if (!b) return Promise.resolve(null)
  const asked = askServedBy(b).then((got): ReadonlySet<string> | null => {
    if (got.ok) return got.calls
    if (served === asked) served = null
    return new Set<string>()
  })
  served = asked
  return asked
}

export async function appCan(call: string): Promise<boolean> {
  const calls = await servedCalls()
  return calls === null || calls.has(call)
}

export function useAppCan(call: string): boolean {
  const [can, setCan] = useState(() => bridge() === null)
  useEffect(() => {
    let live = true
    void appCan(call).then((yes) => live && setCan(yes))
    return () => {
      live = false
    }
  }, [call])
  return can
}
