const INITIALS: ReadonlySet<string> = new Set(["gpt", "glm", "oss"])
const VENDORS: ReadonlySet<string> = new Set(["claude"])
const DATED = /[-@](?:20\d{6}|20\d\d-\d\d-\d\d|latest)$/
const LONGEST = 40

const wordOf = (part: string): string => (INITIALS.has(part) ? part.toUpperCase() : /^o\d/.test(part) ? part : `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`)

export function modelWords(id: string): string {
  const bare = id.trim().replace(/\[[^\]]*\]$/, "")
  if (/\s/.test(bare)) return bare.slice(0, LONGEST)
  const last = bare.slice(bare.lastIndexOf("/") + 1).toLowerCase()
  const parts = last
    .replace(/:.*$/, "")
    .replace(DATED, "")
    .replace(/(?<=(?:^|-)\d{1,2})-(?=\d{1,2}(?:-|$))/g, ".")
    .split(/[-_]+/)
    .filter(Boolean)
  const kept = parts.length > 1 && VENDORS.has(parts[0] ?? "") ? parts.slice(1) : parts
  const words = kept
    .map(wordOf)
    .join(" ")
    .replace(/^GPT (?=\d)/, "GPT-")
  return (words || bare).slice(0, LONGEST)
}

export const modelFamily = (id: string): string => /^\p{L}+/u.exec(modelWords(id))?.[0] ?? modelWords(id)
