import { isRoleName } from "@kiwi/core/roles.ts"

// A custom role starts as a sentence ("someone who checks auth and payments for security holes"):
// its name and the folders it takes are read from those words, and the sentence is kept as its brief.

const NAMED: [RegExp, string][] = [
  [/secur|vuln|exploit|\bcve/, "security"],
  [/migrat|schema/, "migrations"],
  [/translat|i18n|locali[sz]|locale/, "translator"],
  [/\bdocs?\b|documentation|readme|changelog/, "docs"],
  [/release|shipping|version bump/, "release"],
  [/perf|slow|latency|speed up|faster/, "perf"],
  [/flaky|\be2e\b|\bqa\b/, "qa"],
  [/android|\bios\b|mobile/, "mobile"],
  [/accessib|a11y|screen reader/, "a11y"],
  [/infra|deploy|\bci\b|pipeline|docker/, "infra"],
]

const FILLER = new Set(
  "someone somebody who that which the a an and or for of to in on at with from by this these our your all any every new make makes keep keeps check checks look looks write writes review reviews person agent role should can will be is are it its their them they when what work works do does handle handles take takes care about only also".split(
    " "
  )
)

export const roleSlug = (text: string): string =>
  text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .slice(0, 32)
    .replace(/-+$/, "")

const wordsOf = (text: string): string[] =>
  text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2 && !FILLER.has(w))

// One or two words, as typed, read as the name itself; anything longer is a description to name.
export const isSentence = (text: string): boolean => (text.match(/[\p{L}\p{N}]+/gu)?.length ?? 0) > 2 || /[.,;:!?]/.test(text)

export function nameFrom(text: string): string {
  const said = text.trim()
  if (!said) return ""
  if (!isSentence(said)) return roleSlug(said)
  const lower = said.toLowerCase()
  for (const [re, name] of NAMED) if (re.test(lower)) return name
  return roleSlug(wordsOf(said)[0] ?? "")
}

export function freeName(name: string, taken: readonly string[]): string {
  if (!isRoleName(name)) return ""
  if (!taken.includes(name)) return name
  for (let i = 2; ; i++) {
    const next = `${name.slice(0, 29)}-${i}`
    if (!taken.includes(next)) return next
  }
}

const PATH = /(?:^|[\s`(])((?:[\w.@+-]+\/)+[\w.@+-]*)/g

// Folders named outright ("db/migrations/") and folders work already happened in whose last part
// matches a word of the sentence ("auth" finds src/auth). At most four.
export function areasFrom(text: string, known: readonly string[]): string[] {
  const out: string[] = []
  for (const m of text.matchAll(PATH)) {
    const p = m[1]!.replace(/^\.\//, "").replace(/[/.,:;)]+$/, "")
    if (p && !p.split("/").includes("..")) out.push(p)
  }
  const words = wordsOf(text)
  for (const area of known) {
    const last = area.split("/").pop()!.toLowerCase()
    if (last.length < 2) continue
    const stem = last.replace(/s$/, "")
    if (words.some((w) => w === last || w.replace(/s$/, "") === stem || (stem.length >= 4 && w.startsWith(stem)) || (w.length >= 4 && stem.startsWith(w)))) out.push(area)
  }
  return [...new Set(out)].slice(0, 4)
}

export interface Suggested {
  name: string
  area: string
  tasks: number
}

const SUGGEST_MIN = 3

// A folder that recent tasks keep landing in, and that no role takes yet, is offered as a role of its own.
export function suggestedRoles(tasks: readonly { areas?: readonly string[]; updatedAt: number }[], owned: readonly string[], taken: readonly string[], since: number): Suggested[] {
  const count = new Map<string, number>()
  for (const t of tasks) {
    if (t.updatedAt < since) continue
    for (const a of new Set(t.areas ?? [])) count.set(a, (count.get(a) ?? 0) + 1)
  }
  const inside = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
  const out: Suggested[] = []
  for (const [area, n] of [...count].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
    if (n < SUGGEST_MIN || owned.some((o) => inside(area, o)) || out.some((s) => inside(area, s.area))) continue
    const name = freeName(roleSlug(area.split("/").pop() ?? ""), [...taken, ...out.map((s) => s.name)])
    if (name) out.push({ name, area, tasks: n })
    if (out.length === 2) break
  }
  return out
}
