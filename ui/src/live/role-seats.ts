import { useSyncExternalStore } from "react"

import { store } from "~/live/value"

export interface RoleSeat {
  code: string
  pk: string
  name: string
  role: string
  since: number
  tries: number
  listed: boolean
  sending: Promise<void> | null
}

export const seats = store<ReadonlyMap<string, RoleSeat>>(new Map())

export const keyOf = (code: string, pk: string): string => `${code}:${pk}`

export const waits = (seat: RoleSeat): boolean => seats.get().get(keyOf(seat.code, seat.pk)) === seat

const keepIf = (keep: (seat: RoleSeat) => boolean): void => seats.set(new Map([...seats.get()].filter(([, seat]) => keep(seat))))

export const drop = (seat: RoleSeat): void => keepIf((s) => s !== seat)

export async function retireRole(code: string, pk: string): Promise<void> {
  const seat = seats.get().get(keyOf(code, pk))
  if (!seat) return
  drop(seat)
  await seat.sending
}

export const forgetRoles = (code: string): void => keepIf((seat) => seat.code !== code)

export const useRolesWait = (code: string): boolean => [...useSyncExternalStore(seats.subscribe, seats.get, seats.get).values()].some((seat) => seat.code === code)
