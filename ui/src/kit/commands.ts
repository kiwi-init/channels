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

let closer: (() => void) | null = null

export function onCloseFront(close: () => void): () => void {
  closer = close
  return () => {
    if (closer === close) closer = null
  }
}

export const closeFront = (): void => closer?.()

export async function closeAsked(request: number, taken: (request: number) => Promise<boolean>): Promise<void> {
  if (!closer) return
  const mine = await taken(request).catch(() => {
    // The app closes the window itself when nobody takes its request.
    return false
  })
  if (mine) closeFront()
}

export const channelOf = (command: UiCommand): number | null => {
  const n = /^channel-([1-9])$/.exec(command)?.[1]
  return n ? Number(n) : null
}
