import { store } from "~/live/value"
import type { BlockFiles, Image, ImageSpot, Message, Where } from "~/model"
import { wrote } from "~/words"

export interface Line {
  id: string
  author: string
  at: number
  text: string
  media?: BlockFiles
}

export interface DocFeed {
  lines: readonly Line[]
  hidden: ReadonlySet<string>
  media: ReadonlyMap<string, BlockFiles>
  typed: ReadonlySet<string>
}

export const EMPTY_FEED: DocFeed = { lines: [], hidden: new Set(), media: new Map(), typed: new Set() }

export const keptFeed = (lines: readonly Line[]): DocFeed => ({ lines, hidden: new Set(lines.map((l) => l.id)), media: new Map(), typed: new Set() })

function mirrors(own: NonNullable<Message["images"]>, imgs: BlockFiles["imgs"]): boolean {
  const left = imgs.map((i) => i.name)
  return own.every((i) => {
    const at = left.indexOf(i.alt)
    if (at >= 0) left.splice(at, 1)
    return at >= 0
  })
}

export function twinsOf(own: readonly (Image | ImageSpot)[], imgs: BlockFiles["imgs"]): (string | undefined)[] {
  const stored = new Set(imgs.map((i) => i.ref.id))
  const ids = new Set(own.map((o) => o.id))
  const looseOwn = own.filter((o) => o.id === undefined || !stored.has(o.id))
  const looseImgs = imgs.filter((i) => !ids.has(i.ref.id))
  return own.map((o) => {
    if (o.id !== undefined && stored.has(o.id)) return o.id
    const [img, ...others] = looseImgs.filter((i) => i.name === o.alt && i.ref.size === o.bytes)
    const isOnlyOne = !others.length && looseOwn.filter((l) => l.alt === o.alt && l.bytes === o.bytes).length === 1
    return isOnlyOne ? img?.ref.id : undefined
  })
}

const alreadyRead = (own: readonly (Image | ImageSpot)[], twins: readonly (string | undefined)[]): Map<string, Image> =>
  new Map(own.flatMap((o, i): [string, Image][] => (twins[i] !== undefined && !("spot" in o) ? [[twins[i], o]] : [])))

const pointed = (own: readonly (Image | ImageSpot)[], twins: readonly (string | undefined)[]): (Image | ImageSpot)[] =>
  own.map((o, i) => (twins[i] !== undefined && "spot" in o && o.state === "waiting" ? { ...o, twin: twins[i] } : o))

export function withDocMedia(m: Message, media: BlockFiles | undefined, typed = false): Message {
  const own = m.images ?? []
  const fromBlock = !own.length || (typed && !!media && mirrors(own, media.imgs))
  const imgs = fromBlock ? (media?.imgs ?? []) : []
  const files = m.files?.length ? m.files : (media?.files ?? [])
  const twins = own.length && media ? twinsOf(own, media.imgs) : []
  const isPointed = !fromBlock && twins.some((twin, i) => twin !== undefined && "spot" in own[i]!)
  const base = isPointed ? { ...m, images: pointed(own, twins) } : m
  if (!imgs.length && !files.length) return base
  const row: Message = { ...base, docMedia: { imgs, files } }
  if (own.length && fromBlock) {
    delete row.images
    row.docRead = alreadyRead(own, twins)
  }
  return row
}

export function withoutMediaNames(text: string, media: BlockFiles): string {
  const names = [...media.imgs.map((i) => `[image: ${i.name}]`), ...media.files.map((f) => `[file: ${f.name}]`)]
  return names
    .reduce((t, n) => t.split(n).join(""), text)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

export const docFeeds = store<ReadonlyMap<string, DocFeed>>(new Map())

export function forgetChannelFeeds(code: string): void {
  const prefix = `${code}\n`
  const now = docFeeds.get()
  let changed = false
  const next = new Map<string, DocFeed>()
  for (const [key, feed] of now) {
    if (key.startsWith(prefix)) changed = true
    else next.set(key, feed)
  }
  if (changed) docFeeds.set(next)
}

export function withLines(list: readonly Message[], lines: readonly Line[], where: Where): Message[] {
  if (!lines.length) return [...list]
  const sorted = [...lines].sort((a, b) => a.at - b.at)
  const out: Message[] = []
  let k = 0
  let last = 0
  let n = 0
  const row = (l: Line): Message => ({ seq: last + ++n / 1000, from: l.author, at: l.at, text: wrote(l.text), block: l.id, where, fromDoc: true, ...(l.media ? { docMedia: l.media } : {}) })
  for (const m of list) {
    while (k < sorted.length && sorted[k]!.at < m.at) out.push(row(sorted[k++]!))
    out.push(m)
    last = m.seq
    n = 0
  }
  while (k < sorted.length) out.push(row(sorted[k++]!))
  return out
}
