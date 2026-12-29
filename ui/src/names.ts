import type { Channel, Person } from "~/model"
import { t } from "~/i18n/i18n"
import { modelFamily, modelWords } from "~/model-words"
import { useNicknames } from "~/nav"
import { wordsPlain, type Words } from "~/words"

type Named = { name: string; display?: string | undefined; called?: string | undefined }

export const shown = (person: Named): string => person.called || person.display || person.name

export const nicknamesOf = (members: Iterable<Named>): ReadonlyMap<string, string> => new Map([...members].map((m) => [m.name, shown(m)]))

export interface Namesake {
  name: string
  display?: string | undefined
  model?: string | undefined
  harness?: string | undefined
  from: number
  until: number
}

const grouped = <T>(items: readonly T[], keyOf: (item: T) => string): T[][] => {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const key = keyOf(item)
    const group = groups.get(key)
    if (group) group.push(item)
    else groups.set(key, [item])
  }
  return [...groups.values()]
}

const met = (a: Namesake, b: Namesake): boolean => a !== b && a.from <= b.until && b.from <= a.until

export function toldApart(agents: readonly Namesake[]): ReadonlyMap<string, string> {
  const called = new Map<string, string>()
  for (const same of grouped(agents, (a) => shown(a).trim().toLowerCase())) {
    if (same.length < 2) continue
    const twins = same.filter((a) => same.some((b) => met(a, b))).sort((a, b) => a.from - b.from)
    const full = (a: Namesake) => (a.model ? modelWords(a.model) : a.harness)
    const family = (a: Namesake) => (a.model ? modelFamily(a.model) : a.harness)
    const mixed = new Set(grouped(twins, (a) => family(a) ?? "").flatMap((kin) => (new Set(kin.map(full)).size > 1 ? kin : [])))
    const runs = (a: Namesake) => (mixed.has(a) ? full(a) : family(a))
    for (const alike of grouped(twins, (a) => runs(a) ?? ""))
      alike.forEach((a, i) => {
        const what = runs(a)
        called.set(a.name, what ? `${shown(a)}${alike.length > 1 ? ` ${i + 1}` : ""} (${what})` : `${shown(a)} (${a.name})`)
      })
  }
  return called
}

export const roleWord = (role: string): string => (role === "lead" ? t("names.role.lead") : role === "owner" ? t("names.role.owner") : role)

export const nickname = (channel: Pick<Channel, "nicknames">, handle: string): string => channel.nicknames.get(handle) ?? handle

export const between = (channel: Pick<Channel, "nicknames">, names: readonly [string, string]): string => `${nickname(channel, names[0])} & ${nickname(channel, names[1])}`

export const seatRoot = (channel: Pick<Channel, "people">, name: string): string => channel.people.find((p) => p.name === name)?.seatOf ?? name

export const devicesOf = (people: readonly Person[], person: Pick<Person, "name">): Person[] => {
  const seats = people.filter((p) => p.seatOf === person.name)
  const self = people.find((p) => p.name === person.name)
  return seats.length && self ? [self, ...seats] : []
}

export const onePerPerson = (people: readonly Person[]): Person[] =>
  people
    .filter((p) => !p.seatOf)
    .map((p) => {
      const all = devicesOf(people, p)
      if (!all.length) return p
      return { ...p, you: all.some((d) => d.you), presence: all.find((d) => d.presence === "online")?.presence ?? p.presence }
    })

export const roomPeople = (channel: Pick<Channel, "people" | "you">): Person[] => {
  const mine = seatRoot(channel, channel.you)
  return channel.people.filter((p) => !p.you && !p.left && !p.seatOf && p.name !== mine)
}

export function Shown({ value }: { value: Words }) {
  return wordsPlain(value, useNicknames())
}
