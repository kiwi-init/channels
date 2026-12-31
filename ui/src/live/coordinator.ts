import "~/i18n/en/v2"
import "~/i18n/en/spawn"
import { deniedComputer } from "@kiwi/app/forgotten-computers.ts"
import type { AgentStart, AgentStarted, AgentStopped, AgentSwitched } from "@kiwi/core/agent-start.ts"
import type { SpawnHarness } from "@kiwi/core/spawn-harnesses.ts"
import { freeHandle } from "@kiwi/core/handles.ts"
import { peekInvite } from "@kiwi/core/invite.ts"
import { PRESETS } from "@kiwi/core/presets.ts"
import { prefFor, rolesOf } from "@kiwi/core/roles.ts"
import { relayUrl } from "@kiwi/secrets/relay.ts"
import { bridge, secrets } from "@kiwi/secrets/secrets.ts"
import { t } from "~/i18n/i18n"
import { dropStart, forgetStarts, leadPass, liveStart, noteNonce, ownerKey, startingLead, startsOf } from "~/live/lead-pass"
import { cancelStarts } from "~/live/lead-start"
import { forkStarted, noteFork } from "~/live/fork-starts"
import { letIn } from "~/live/manage"
import { giveRoles, seatRole } from "~/live/role-giving"
import { agentAt, forgetAgentAt, noteAgentAt, placeOf, startThere, stopThere } from "~/live/remote-places"
import { forgetRole, noteRole } from "~/live/spawn-roles"
import { owner } from "~/live/run"
import { openedRun, runWhenOpened, type Run } from "~/live/store"
import type { JoinRequest, Member } from "@kiwi/core/membership.ts"

const DEV_START = "/__kiwi/spawn"
const DEV_STOP = "/__kiwi/stop"
const DEV_SWITCH = "/__kiwi/switch"
const OPEN_WAIT_MS = 15_000

export interface CoordinatorPick {
  folder: string
  harness: SpawnHarness
  model?: string
  effort?: string
  on?: string
}

async function startAt(on: string | undefined, start: AgentStart): Promise<AgentStarted> {
  if (on === undefined) {
    forgetAgentAt(start.code, start.handle)
    return startHere(start)
  }
  noteAgentAt(start.code, start.handle, on)
  const { handle } = await startThere(on, start)
  return { handle, dir: start.folder, place: null }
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

export function computerOf(member: Pick<Member, "from" | "device"> | undefined, computers: readonly { machinePk: string; own?: boolean }[]): { on: string | null } | null {
  const pk = member?.from?.pk ?? (member?.device?.as === "computer" ? member.device.pk : undefined)
  const found = computers.find((c) => c.machinePk === pk)
  return found ? { on: found.own ? null : found.machinePk } : null
}

export async function stopAgent(code: string, handle: string): Promise<AgentStopped> {
  const member = openedRun(code)?.roster.find((m) => m.active && m.name === handle)
  const known = computerOf(member, secrets().computers)
  const on = known ? known.on : agentAt(code, handle)
  if (on !== null) return stopThere(on, code, handle)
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
  return !r.computer?.revoked && !r.computer?.forgotten && !(r.computer && deniedComputer(r.computer.person, r.computer.pk))
}

const admitting = new Set<string>()

export async function admitSpawned(run: Run): Promise<number> {
  if (!run.isOwner) return 0
  const roles = giveRoles(run.code)
  const lead = leadKey(run)
  const pass = leadPass(run.requests, ownerKey(run.roster), run.state.lead, startsOf(run.code))
  const deny = pass.deny.filter((r) => !admitting.has(r.id))
  for (const r of deny) {
    admitting.add(r.id)
    try {
      await run.ch.deny(r.id)
    } catch {
      // A start that can't be turned away now stays listed for the owner to answer.
    } finally {
      admitting.delete(r.id)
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
        seatRole(run, r)
        await letIn(run, r, {})
        forgetRole(r)
      }
    } catch {
      // The next pass tries again: a request that can't be checked or let in yet stays listed.
    } finally {
      admitting.delete(r.id)
    }
  }
  if (ours.length || deny.length) await run.refreshRequests().catch(() => {})
  await roles
  return ours.length + deny.length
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
  const place = placeOf(code)
  const folder = place?.folder ?? lastFolder()
  if (!folder) throw new Error(t("v2.spawn.no.folder"))
  const run = owner(code)
  const pref = prefFor(rolesOf(run.state.facts), role) ?? { harness: "claude" as const }
  const handle = freeHandle(run.roster)
  const invite = await run.ch.mintInvite({ handle, nick })
  const nonce = peekInvite(invite)?.nonce
  if (!nonce) throw new Error(t("v2.spawn.failed"))
  noteFork(code, nonce)
  if (role !== "default") noteRole(nonce, role)
  return startAt(place?.on, {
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
    return await startAt(pick.on, {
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
