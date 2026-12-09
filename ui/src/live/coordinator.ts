import type { AgentStart, AgentStarted } from "@kiwi/core/agent-start.ts"
import type { SpawnHarness } from "@kiwi/core/spawn-harnesses.ts"
import { freeHandle } from "@kiwi/core/handles.ts"
import { peekInvite } from "@kiwi/core/invite.ts"
import { PRESETS } from "@kiwi/core/presets.ts"
import { relayUrl } from "@kiwi/secrets/relay.ts"
import { bridge } from "@kiwi/secrets/secrets.ts"
import { t } from "~/i18n/i18n"
import { letIn } from "~/live/manage"
import { owner } from "~/live/run"
import { openedRun, runWhenOpened, type Run } from "~/live/store"
import type { JoinRequest } from "@kiwi/core/membership.ts"

const DEV_START = "/__kiwi/spawn"
const ADMIT_EVERY_MS = 1_500
const ADMIT_FOR_MS = 10 * 60_000
const OPEN_WAIT_MS = 15_000

export interface CoordinatorPick {
  folder: string
  harness: SpawnHarness
  model?: string
}

async function startHere(start: AgentStart): Promise<AgentStarted> {
  const b = bridge()
  if (b && typeof b.startAgent === "function") return b.startAgent(start)
  if (!b && import.meta.env.DEV) {
    const r = await fetch(DEV_START, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(start) })
    const body = (await r.json().catch(() => null)) as (AgentStarted & { error?: string }) | null
    if (!r.ok || !body || body.error) throw new Error(body?.error || t("v2.start.failed"))
    return body
  }
  throw new Error(t(b ? "v2.start.needs.update" : "v2.start.desktop.only"))
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function admitOurs(code: string, handle: string, nonce: string): Promise<void> {
  const until = Date.now() + ADMIT_FOR_MS
  while (Date.now() < until) {
    const run: Run | null = openedRun(code)
    if (run) {
      if (run.roster.some((m) => m.active && m.name === handle)) return
      await run.refreshRequests().catch(() => {})
      const r = run.requests.find((x) => x.invite?.kind === "live" && x.invite.invite.nonce === nonce)
      if (r?.check === "unchecked") await run.ch.checkRequest(r).catch(() => {})
      else if (r?.check === "ready" && r.code) {
        await letIn(run, r, {})
        return
      }
    }
    await sleep(ADMIT_EVERY_MS)
  }
}

export function leadKey(run: Pick<Run, "roster" | "state">): string | null {
  const lead = run.state.lead ? run.roster.find((m) => m.active && m.name === run.state.lead) : undefined
  return lead?.pk ?? null
}

export function spawnedByLead(r: JoinRequest, lead: string | null): boolean {
  if (!lead || r.kind !== "agent" || r.invite?.kind !== "live" || r.invite.invite.by !== lead || r.invite.invite.persona) return false
  return !r.computer?.revoked && !r.computer?.forgotten
}

const admitting = new Set<string>()

export async function admitSpawned(run: Run): Promise<number> {
  if (!run.isOwner) return 0
  const lead = leadKey(run)
  const ours = run.requests.filter((r) => spawnedByLead(r, lead) && !admitting.has(r.id))
  for (const r of ours) {
    admitting.add(r.id)
    try {
      if (r.check === "unchecked") await run.ch.checkRequest(r)
      else if (r.check === "ready" && r.code) await letIn(run, r, {})
    } catch {
      // The next pass tries again: a request that can't be checked or let in yet stays listed.
    } finally {
      admitting.delete(r.id)
    }
  }
  if (ours.length) await run.refreshRequests().catch(() => {})
  return ours.length
}

export async function startCoordinator(code: string, pick: CoordinatorPick): Promise<AgentStarted> {
  await runWhenOpened(code, OPEN_WAIT_MS)
  const run = owner(code)
  const lead = PRESETS.find((p) => p.id === "lead")
  const handle = freeHandle(run.roster)
  const nick = t("v2.agents.coordinator")
  const invite = await run.ch.mintInvite({ handle, nick, ...(lead ? { persona: lead } : {}) })
  const nonce = peekInvite(invite)?.nonce
  if (!nonce) throw new Error(t("v2.start.failed"))
  const started = await startHere({ code, handle, folder: pick.folder, invite, harness: pick.harness, nick, relay: relayUrl(), ...(pick.model ? { model: pick.model } : {}) })
  void admitOurs(code, handle, nonce).catch(() => {})
  return started
}
