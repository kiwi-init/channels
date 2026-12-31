import type { ChannelTab } from "~/nav"

export const repoHold = (code: string): string => `repo:${code}`
export const quietHold = (code: string): string => `quiet:${code}`

const shownOn = (code: string): ReadonlyMap<string, ChannelTab> =>
  new Map([
    [repoHold(code), "github"],
    [quietHold(code), "tasks"],
  ])

export const isChannelHold = (code: string, id: string): boolean => shownOn(code).has(id)

export function awayFrom(code: string, section: ChannelTab, id: string): boolean {
  const at = shownOn(code).get(id)
  return at !== undefined && at !== section
}
