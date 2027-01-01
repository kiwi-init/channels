import type { UiCommand } from "../../../desktop/src/ui-command.ts"

type Listener = (command: UiCommand) => void

const TWICE_MS = 250
const listeners = new Set<Listener>()
let keyed: { command: UiCommand; at: number } | null = null

export function keyRan(command: UiCommand, now: number = Date.now()): void {
  keyed = { command, at: now }
}

export function runCommand(command: UiCommand, now: number = Date.now()): void {
  if (keyed && keyed.command === command && now - keyed.at < TWICE_MS) return
  for (const l of [...listeners]) l(command)
}

export function onCommand(l: Listener): () => void {
  listeners.add(l)
  return () => void listeners.delete(l)
}

export interface Front {
  readonly what: unknown
  readonly shows?: string | undefined
  close(): void
}

let front: (() => Front) | null = null

export function onCloseFront(now: () => Front): () => void {
  front = now
  return () => {
    if (front === now) front = null
  }
}

export const closeFront = (): void => front?.().close()

export async function closeAsked(request: number, taken: (request: number) => Promise<boolean>): Promise<void> {
  const asked = front?.()
  if (!asked) return
  const mine = await taken(request).catch(() => {
    // The app closes the window itself when nobody takes its request.
    return false
  })
  const now = mine ? front?.() : undefined
  if (now && now.what === asked.what && now.shows === asked.shows) asked.close()
}

export const channelOf = (command: UiCommand): number | null => {
  const n = /^channel-([1-9])$/.exec(command)?.[1]
  return n ? Number(n) : null
}
