import type { AgentStart, AgentStarted, AgentStopped, AgentSwitched } from "@kiwi/core/agent-start.ts"
import type { SpawnHarness } from "@kiwi/core/spawn-harnesses.ts"
import { freeHandle } from "@kiwi/core/handles.ts"
import { peekInvite } from "@kiwi/core/invite.ts"
import { PRESETS } from "@kiwi/core/presets.ts"
import { prefFor, rolesOf } from "@kiwi/core/roles.ts"
import { relayUrl } from "@kiwi/secrets/relay.ts"
import { bridge } from "@kiwi/secrets/secrets.ts"
import { t } from "~/i18n/i18n"
import { cancelStarts, dropStart, forgetStarts, leadPass, liveStart, noteNonce, ownerKey, startingLead, startsOf } from "~/live/lead-start"
import { forkStarted, noteFork } from "~/live/fork-starts"
import { letIn, setRole } from "~/live/manage"
import { forgetRole, noteRole, startedAs } from "~/live/spawn-roles"
import { owner } from "~/live/run"
import { runWhenOpened, type Run } from "~/live/store"
import type { JoinRequest } from "@kiwi/core/membership.ts"

const DEV_START = "/__kiwi/spawn"
const DEV_STOP = "/__kiwi/stop"
const DEV_SWITCH = "/__kiwi/switch"
const OPEN_WAIT_MS = 15_000

export interface CoordinatorPick {
  folder: string
  harness: SpawnHarness
  model?: string
  effort?: string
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

export async function stopAgent(code: string, handle: string): Promise<AgentStopped> {
  const b = bridge()
  if (b && typeof b.stopAgent === "function") return b.stopAgent({ code, handle })
  if (!b && import.meta.env.DEV) {
    const r = await fetch(DEV_STOP, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, handle }) })
    const body = (await r.json().catch(() => null)) as { stopped?: AgentStopped; error?: string } | null
    if (!r.ok || !body?.stopped) throw new Error(body?.error || t("v2.stop.failed"))
    return body.stopped
  }
  throw new Error(t(b ? "v2.start.needs.update" : "v2.start.desktop.only"))
}

export async function switchAgent(code: string, handle: string, harness: SpawnHarness): Promise<AgentSwitched> {
  const b = bridge()
  if (b && typeof b.switchAgent === "function") return b.switchAgent({ code, handle, harness })
  if (!b && import.meta.env.DEV) {
    const r = await fetch(DEV_SWITCH, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, handle, harness }) })
    const body = (await r.json().catch(() => null)) as { switched?: AgentSwitched; error?: string } | null
    if (!r.ok || !body?.switched) throw new Error(body?.error || t("v2.switch.failed"))
    return body.switched
  }
  throw new Error(t(b ? "v2.start.needs.update" : "v2.start.desktop.only"))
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
  const pass = leadPass(run.requests, ownerKey(run.roster), run.state.lead, startsOf(run.code))
  for (const r of pass.deny) {
    try {
      await run.ch.deny(r.id)
    } catch {
      // A start that can't be turned away now stays listed for the owner to answer.
    }
  }
  if (run.state.lead) forgetStarts(run.code)
  const owned = ownerKey(run.roster)
  const ours = [...run.requests.filter((r) => spawnedByLead(r, lead) || forkStarted(r, run.code, owned)), ...(pass.admit ? [pass.admit] : [])].filter((r) => !admitting.has(r.id))
  for (const r of ours) {
    admitting.add(r.id)
    try {
      if (r.check === "unchecked") await run.ch.checkRequest(r)
      else if (r.check === "ready" && r.code) {
        await letIn(run, r, {})
        const role = startedAs(r)
        if (role) await setRole(run.code, r.name, role)
        forgetRole(r)
      }
    } catch {
      // The next pass tries again: a request that can't be checked or let in yet stays listed.
    } finally {
      admitting.delete(r.id)
    }
  }
  if (ours.length || pass.deny.length) await run.refreshRequests().catch(() => {})
  return ours.length + pass.deny.length
}

export async function cancelOn(run: Pick<Run, "roster" | "requests" | "refreshRequests"> & { ch: Pick<Run["ch"], "deny"> }, code: string): Promise<void> {
  const starts = startsOf(code)
  const owned = ownerKey(run.roster)
  cancelStarts(code)
  for (const r of run.requests.filter((x) => startingLead(x, owned, starts)))
    await run.ch.deny(r.id).catch(() => {
      // The start is already cancelled here, so its request is never let in; a deny that fails only leaves it waiting to expire.
    })
  await run.refreshRequests().catch(() => {
    // The list catches up on the next refresh.
  })
}

export const cancelStart = (code: string): Promise<void> => cancelOn(owner(code), code)

export async function startFork(code: string, pick: CoordinatorPick, commit: string, nick: string): Promise<AgentStarted> {
  const run = owner(code)
  const handle = freeHandle(run.roster)
  const invite = await run.ch.mintInvite({ handle, nick })
  const nonce = peekInvite(invite)?.nonce
  if (!nonce) throw new Error(t("v2.start.failed"))
  noteFork(code, nonce)
  const started = await startHere({
    code,
    handle,
    folder: pick.folder,
    invite,
    harness: pick.harness,
    nick,
    relay: relayUrl(),
    commit,
    ...(pick.model ? { model: pick.model } : {}),
    ...(pick.effort ? { effort: pick.effort } : {}),
  })
  if (!started.branch) throw new Error(t("v2.start.needs.update"))
  return started
}

const FOLDER_KEY = "kiwi:v2:folder"

function lastFolder(): string {
  try {
    return localStorage.getItem(FOLDER_KEY)?.trim() ?? ""
  } catch {
    // Storage off: there is no folder to start in, and the caller says so.
    return ""
  }
}

export async function startRole(code: string, role: string, nick: string): Promise<AgentStarted> {
  const folder = lastFolder()
  if (!folder) throw new Error(t("v2.spawn.no.folder"))
  const run = owner(code)
  const pref = prefFor(rolesOf(run.state.facts), role) ?? { harness: "claude" as const }
  const handle = freeHandle(run.roster)
  const invite = await run.ch.mintInvite({ handle, nick })
  const nonce = peekInvite(invite)?.nonce
  if (!nonce) throw new Error(t("v2.spawn.failed"))
  noteFork(code, nonce)
  if (role !== "default") noteRole(nonce, role)
  return startHere({
    code,
    handle,
    folder,
    invite,
    harness: pref.harness,
    nick,
    relay: relayUrl(),
    ...(pref.model ? { model: pref.model } : {}),
    ...(pref.effort ? { effort: pref.effort } : {}),
  })
}

export async function startCoordinator(code: string, pick: CoordinatorPick, id: string): Promise<AgentStarted | null> {
  try {
    await runWhenOpened(code, OPEN_WAIT_MS)
    if (!liveStart(code, id)) return null
    const run = owner(code)
    const lead = PRESETS.find((p) => p.id === "lead")
    const handle = freeHandle(run.roster)
    const nick = t("v2.agents.coordinator")
    const invite = await run.ch.mintInvite({ handle, nick, ...(lead ? { persona: lead } : {}) })
    const nonce = peekInvite(invite)?.nonce
    if (!nonce) throw new Error(t("v2.start.failed"))
    noteNonce(code, id, nonce)
    if (!liveStart(code, id)) return null
    return await startHere({
      code,
      handle,
      folder: pick.folder,
      invite,
      harness: pick.harness,
      nick,
      relay: relayUrl(),
      ...(pick.model ? { model: pick.model } : {}),
      ...(pick.effort ? { effort: pick.effort } : {}),
    })
  } catch (err) {
    dropStart(code, id)
    throw err
  }
}
