import { useLayoutEffect, type RefObject } from "react"

const RIGID = "pre, table, img, svg, hr, video, iframe, .md-mermaid, .katex"
const BLOCK = "p, li, h1, h2, h3, h4, h5, h6, dd, dt, blockquote, div"
const SLACK = 1

interface Measured {
  width: number | null
  natural: number
  grow: number
}

interface Fitted extends Measured {
  room: number
  tall: number
}

interface Hugged {
  bubble: HTMLElement
  last: Fitted | null
}

const px = (v: string): number => Number.parseFloat(v) || 0

function edge(el: Element): number {
  const s = getComputedStyle(el)
  return px(s.paddingRight) + px(s.borderRightWidth)
}

function measure(bubble: HTMLElement): Measured {
  const box = bubble.getBoundingClientRect()
  if (bubble.querySelector(RIGID)) return { width: null, natural: box.width, grow: Infinity }
  const blocks = new Map<Element, { after: number; lines: Set<number>; text: number }>()
  const places = new Map<Element, { after: number; block: { lines: Set<number>; text: number } }>()
  const walk = document.createTreeWalker(bubble, NodeFilter.SHOW_TEXT)
  const range = document.createRange()
  let need = 0
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const from = n.parentElement
    if (!from || !n.nodeValue?.trim()) continue
    let place = places.get(from)
    if (!place) {
      const found = from.closest(BLOCK)
      const el = found && bubble.contains(found) ? found : bubble
      let block = blocks.get(el)
      if (!block) {
        block = { after: box.right - el.getBoundingClientRect().right + edge(el), lines: new Set(), text: 0 }
        blocks.set(el, block)
      }
      let after = block.after
      for (let up: Element | null = from; up && up !== el; up = up.parentElement) after += edge(up)
      place = { after, block }
      places.set(from, place)
    }
    range.selectNodeContents(n)
    for (const r of range.getClientRects()) {
      need = Math.max(need, r.right - box.left + place.after)
      place.block.lines.add(Math.round(r.top))
      place.block.text += r.width
    }
  }
  let grow = Infinity
  for (const { lines, text } of blocks.values()) if (lines.size > 1) grow = Math.min(grow, text / (lines.size - 1))
  return { width: need > 0 && need + SLACK < box.width ? Math.ceil(need) + SLACK : null, natural: box.width, grow }
}

const roomCache = new WeakMap<Element, { width: number; look: string; room: number }>()

function holds(last: Fitted, room: number, tall: number): boolean {
  if (last.tall !== tall) return false
  if (room === last.room) return true
  if (last.width !== null) return last.width <= room && (room < last.room || room < last.grow)
  return last.natural < last.room - SLACK && last.natural <= room
}

const rows = new Map<Element, Hugged>()
const faces = new WeakSet<FontFace>()
let known = 0
let refitting = false

function refitAll(): void {
  if (refitting) return
  refitting = true
  queueMicrotask(() => {
    refitting = false
    settleAfter(fit(rows.keys(), true))
  })
}

function refitAsFontsArrive(): void {
  if (!("fonts" in document) || document.fonts.size === known) return
  known = document.fonts.size
  document.fonts.forEach((face) => {
    if (face.status === "loaded" || faces.has(face)) return
    faces.add(face)
    face.loaded.then(refitAll, () => {
      // a font that never arrives changes no line
    })
  })
}

function fit(due: Iterable<Element>, all = false): HTMLElement[] {
  const seen = [...due].flatMap((row) => {
    const hugged = rows.get(row)
    if (!hugged?.bubble.isConnected || !(row instanceof HTMLElement)) return []
    const parent = row.parentElement
    return [{ row, hugged, parent, parentWidth: parent?.clientWidth ?? 0, tall: row.offsetHeight, was: row.getBoundingClientRect().height }]
  })
  if (seen.length === 0) return []
  const look = typeof document === "undefined" ? "" : lettering(document.documentElement)
  const rooms = new Map<Element | null, number>()
  const missing: { parent: Element | null; parentWidth: number; bubble: HTMLElement; width: string; maxWidth: string }[] = []
  const pending = new Set<Element | null>()
  for (const { parent, parentWidth, hugged } of seen) {
    if (rooms.has(parent) || pending.has(parent)) continue
    const cached = !all && parent ? roomCache.get(parent) : undefined
    if (cached && cached.width === parentWidth && cached.look === look) {
      rooms.set(parent, cached.room)
      continue
    }
    pending.add(parent)
    missing.push({ parent, parentWidth, bubble: hugged.bubble, width: hugged.bubble.style.width, maxWidth: hugged.bubble.style.maxWidth })
  }
  if (missing.length > 0) {
    for (const item of missing) {
      item.bubble.style.width = "100000px"
      item.bubble.style.maxWidth = "100%"
    }
    const widths = missing.map((item) => item.bubble.getBoundingClientRect().width)
    for (const [i, item] of missing.entries()) {
      item.bubble.style.width = item.width
      item.bubble.style.maxWidth = item.maxWidth
      const room = widths[i] ?? 0
      rooms.set(item.parent, room)
      if (item.parent) roomCache.set(item.parent, { width: item.parentWidth, look, room })
    }
  }
  const stale = seen.flatMap(({ row, hugged, parent, tall, was }) => {
    const room = rooms.get(parent) ?? 0
    if (!all && hugged.last && holds(hugged.last, room, tall)) {
      hugged.last.room = room
      return []
    }
    return [{ row, hugged, room, was }]
  })
  if (stale.length === 0) {
    refitAsFontsArrive()
    return []
  }
  for (const { hugged } of stale) hugged.bubble.style.width = ""
  const loose = stale.map(({ row, hugged, room }) => ({ row, hugged, room, tall: row.offsetHeight, ...measure(hugged.bubble) }))
  for (const { hugged, width } of loose) if (width !== null) hugged.bubble.style.width = `${width}px`
  const checked = loose.map((item) => ({ ...item, kept: item.width !== null && item.row.offsetHeight === item.tall }))
  for (const { hugged, room, tall, width, natural, grow, kept } of checked) {
    if (width !== null && !kept) hugged.bubble.style.width = ""
    hugged.last = { room, tall, width: kept ? width : null, natural, grow }
  }
  const changed = stale.flatMap(({ row, was }) => (row.getBoundingClientRect().height === was ? [] : [row]))
  refitAsFontsArrive()
  return changed
}

const feeds = new Set<(rows: readonly HTMLElement[]) => void>()

export function onRefit(settle: (rows: readonly HTMLElement[]) => void): () => void {
  feeds.add(settle)
  return () => void feeds.delete(settle)
}

function settleAfter(changed: readonly HTMLElement[]): void {
  if (changed.length === 0) return
  if (watch) {
    for (const row of changed) watch.unobserve(row)
    requestAnimationFrame(() => {
      for (const row of changed) if (rows.has(row)) watch.observe(row)
    })
  }
  for (const settle of feeds) settle(changed)
}

const watch: ResizeObserver | null = typeof ResizeObserver === "undefined" ? null : new ResizeObserver((entries) => settleAfter(fit(entries.map((e) => e.target))))

const lettering = ({ lang, dataset, style }: HTMLElement): string => [lang, dataset.font, style.getPropertyValue("--text-scale")].join()

function refitOnNewLettering(root: HTMLElement): void {
  let was = lettering(root)
  new MutationObserver(() => {
    const now = lettering(root)
    if (now === was) return
    was = now
    settleAfter(fit(rows.keys(), true))
  }).observe(root, { attributes: true, attributeFilter: ["lang", "data-font", "style"] })
}

if (watch && typeof MutationObserver !== "undefined") refitOnNewLettering(document.documentElement)

export function useHug(ref: RefObject<HTMLElement | null>, on: boolean, content: unknown): void {
  useLayoutEffect(() => {
    const bubble = ref.current
    const row = on ? bubble?.closest("article") : null
    if (!bubble || !row) return
    rows.set(row, { bubble, last: null })
    if (watch) watch.observe(row)
    else settleAfter(fit([row]))
    return () => {
      watch?.unobserve(row)
      rows.delete(row)
      bubble.style.width = ""
    }
  }, [ref, on, content])
}
