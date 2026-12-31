import "~/i18n/en/spawn"
import type { JoinRequest, Member } from "@kiwi/core/membership.ts"
import { t } from "~/i18n/i18n"
import { announce } from "~/kit/toasts"
import { drop, keyOf, seats, waits, type RoleSeat } from "~/live/role-seats"
import { event, say } from "~/live/run"
import { startedAs } from "~/live/spawn-roles"
import { openedRun, type Run } from "~/live/store"

const TRIES = 20

export function seatRole(run: Run, r: JoinRequest): void {
  const role = startedAs(r)
  if (!role) return
  const seat: RoleSeat = { code: run.code, pk: r.pk, name: r.name, role, since: run.messages.at(-1)?.seq ?? 0, tries: 0, listed: false, sending: null }
  seats.set(new Map([...seats.get(), [keyOf(run.code, r.pk), seat]]))
}

function missed(seat: RoleSeat, why: string): void {
  if (!waits(seat) || ++seat.tries < TRIES) return
  drop(seat)
  announce(t("v2.spawn.role.not.set", { name: seat.name, role: seat.role, why }), "error")
}

async function send(seat: RoleSeat, run: Run, m: Member): Promise<void> {
  try {
    await event(run, `made ${m.name} ${seat.role}`, { op: "role.set", member: m.name, role: seat.role })
    drop(seat)
  } catch (err) {
    // The role still waits: the next pass sends it again, and the last one says why it didn't go.
    missed(seat, say(err))
  } finally {
    seat.sending = null
  }
}

export async function giveRoles(code: string): Promise<void> {
  for (const seat of [...seats.get().values()].filter((s) => s.code === code)) {
    const run = openedRun(code)
    if (!run?.synced) return
    if (!waits(seat) || seat.sending) continue
    const m = run.roster.find((x) => x.pk === seat.pk && x.active && !x.unverified)
    const chosen = run.state.roleSets.get(m?.name ?? seat.name)
    if ((seat.listed && !m) || (chosen && chosen.seq > seat.since)) {
      drop(seat)
      continue
    }
    if (m) seat.listed = true
    if (!m || run.state.members.get(m.name)?.pk !== seat.pk) {
      missed(seat, t("live.run.not.member", { name: seat.name }))
      continue
    }
    seat.sending = send(seat, run, m)
    await seat.sending
  }
}
