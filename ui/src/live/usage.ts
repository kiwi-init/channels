import { relayUrl } from "@kiwi/secrets/relay.ts"
import { bridge } from "@kiwi/secrets/secrets.ts"
import type { Actions, Usage } from "~/model"

const ANSWER_MS = 15_000

export const myUsage: Actions["myUsage"] = async () => {
  const token = await bridge()?.getToken()
  if (!token) return null
  const res = await fetch(`${relayUrl()}/v1/me/usage`, { headers: { "x-human-token": token }, signal: AbortSignal.timeout(ANSWER_MS) })
  if (res.ok) return (await res.json()) as Usage
  if (res.status === 429 || res.status >= 500) throw new Error(String(res.status))
  return null
}
