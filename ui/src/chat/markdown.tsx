import "~/i18n/en/chat-later"
import { Fragment, isValidElement, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode } from "react"
import type { MarkdownStyle } from "react-native-enriched-markdown/lib/module/index.web.js"
import { normalizeMarkdownStyle } from "react-native-enriched-markdown/lib/module/normalizeMarkdownStyle.web.js"
import { ENRM_TEXT_CLASS } from "react-native-enriched-markdown/lib/module/web/globalStyles.js"
import { isParserReady, parseMarkdown, parseMarkdownSync, preloadParser } from "react-native-enriched-markdown/lib/module/web/parseMarkdown.js"
import { MarkdownNode as RenderNode, hasSpoiler } from "~/chat/markdown-node.tsx"
import { buildStyles, tableBodyRowStyle, zeroTrailingMargins } from "react-native-enriched-markdown/lib/module/web/styles.js"
import { indexTaskItems, markInlineImages } from "react-native-enriched-markdown/lib/module/web/utils.js"
import type { ASTNode, RendererCallbacks } from "react-native-enriched-markdown/lib/typescript/src/web/types"
import { compareCells, nextSort, sanitizeMarkdownUrl, type SortDir } from "@kiwi/app/markdown.ts"
import { messageAt, messageHash } from "@kiwi/core/message-link.ts"
import { t } from "~/i18n/i18n"
import { openOutside } from "~/kit/outside"

import { MermaidBlock } from "~/chat/mermaid"
import { keepParsed, parseKey, parsedFor } from "~/chat/parsed"
import { tooltipOf, zonedLinks } from "~/chat/zoned-times"
import { copyText } from "~/kit/toasts"

const TEXT = { fontSize: 15, fontFamily: "var(--sans)", color: "var(--ink)", lineHeight: 22, marginTop: 0, marginBottom: 8 }
const HEAD = { fontFamily: "var(--sans)", fontWeight: "600", color: "var(--ink)", marginTop: 6, marginBottom: 4 }

const STYLE: MarkdownStyle = {
  paragraph: TEXT,
  h1: { ...HEAD, fontSize: 19, lineHeight: 26 },
  h2: { ...HEAD, fontSize: 17, lineHeight: 24 },
  h3: { ...HEAD, fontSize: 15, lineHeight: 22 },
  h4: { ...HEAD, fontSize: 15, lineHeight: 22 },
  h5: { ...HEAD, fontSize: 14, lineHeight: 20, color: "var(--ink-2)" },
  h6: { ...HEAD, fontSize: 14, lineHeight: 20, color: "var(--ink-2)" },
  blockquote: {
    ...TEXT,
    color: "var(--ink-2)",
    borderColor: "var(--line-3)",
    borderWidth: 2,
    gapWidth: 12,
    backgroundColor: "transparent",
    padding: 0,
    admonitions: {
      note: { color: "var(--accent)", backgroundColor: "var(--accent-wash)" },
      tip: { color: "var(--live)", backgroundColor: "var(--wash)" },
      important: { color: "var(--review)", backgroundColor: "var(--wash)" },
      warning: { color: "var(--decide)", backgroundColor: "var(--decide-wash)" },
      caution: { color: "var(--alert)", backgroundColor: "var(--alert-wash)" },
    },
  },
  list: { ...TEXT, bulletColor: "var(--ink-3)", bulletSize: 5, markerColor: "var(--ink-3)", markerFontWeight: "500", gapWidth: 6, marginLeft: 22, itemSpacing: 2 },
  codeBlock: {
    fontSize: 12.5,
    fontFamily: "var(--mono)",
    color: "var(--ink)",
    lineHeight: 19,
    marginTop: 2,
    marginBottom: 8,
    backgroundColor: "var(--raise)",
    borderColor: "transparent",
    borderWidth: 0,
    borderRadius: 10,
    padding: 12,
  },
  link: { color: "var(--accent)", underline: false },
  linkVariants: {
    "^kiwi-mention:": { color: "var(--accent)", underline: false },
    "^kiwi-task:": { color: "var(--ink)", underline: true },
    "^kiwi-msg:": { color: "var(--ink)", underline: true },
    "^kiwi-utc:": { color: "var(--ink)", underline: false },
  },
  strong: { color: "var(--ink)" },
  em: { color: "var(--ink)" },
  strikethrough: { color: "var(--ink-3)" },
  code: { fontFamily: "var(--mono)", fontSize: 13, color: "var(--ink)", backgroundColor: "var(--wash-2)", borderColor: "transparent" },
  image: { maxHeight: 360, borderRadius: 10, marginTop: 2, marginBottom: 8, resizeMode: "contain" },
  thematicBreak: { color: "transparent", height: 1, marginTop: 14, marginBottom: 14 },
  table: {
    fontSize: 14,
    fontFamily: "var(--sans)",
    color: "var(--ink)",
    lineHeight: 20,
    marginTop: 2,
    marginBottom: 8,
    headerBackgroundColor: "transparent",
    headerTextColor: "var(--ink-2)",
    rowEvenBackgroundColor: "transparent",
    rowOddBackgroundColor: "transparent",
    borderColor: "transparent",
    borderWidth: 0,
    borderRadius: 10,
    cellPaddingHorizontal: 12,
    cellPaddingVertical: 6,
  },
  taskList: { checkedColor: "var(--accent)", borderColor: "var(--line-3)", checkmarkColor: "var(--on-ink)", checkedTextColor: "var(--ink-2)" },
}

const FLAGS = { latexMath: false, underline: false, hardSoftBreaks: true }

type Styles = ReturnType<typeof buildStyles>

const scaled = (px: number) => `${px / 16}rem`

function sized(s: CSSProperties): CSSProperties {
  const line = typeof s.lineHeight === "string" ? /^(\d+(?:\.\d+)?)px$/.exec(s.lineHeight)?.[1] : undefined
  return { ...s, ...(typeof s.fontSize === "number" ? { fontSize: scaled(s.fontSize) } : {}), ...(line ? { lineHeight: scaled(Number(line)) } : {}) }
}

const sizedCells = (cells: Styles["tableCell"]): Styles["tableCell"] => ({ left: sized(cells.left), center: sized(cells.center), right: sized(cells.right), default: sized(cells.default) })

export function withTextSize(s: Styles): Styles {
  return {
    ...s,
    paragraph: sized(s.paragraph),
    paragraphInBlockquote: sized(s.paragraphInBlockquote),
    h1: sized(s.h1),
    h2: sized(s.h2),
    h3: sized(s.h3),
    h4: sized(s.h4),
    h5: sized(s.h5),
    h6: sized(s.h6),
    blockquote: sized(s.blockquote),
    list: sized(s.list),
    listNested: sized(s.listNested),
    listTask: sized(s.listTask),
    codeBlock: sized(s.codeBlock),
    codeBlockFont: sized(s.codeBlockFont),
    code: sized(s.code),
    mathInline: sized(s.mathInline),
    mathDisplay: sized(s.mathDisplay),
    table: sized(s.table),
    tableHeaderCell: sizedCells(s.tableHeaderCell),
    tableCell: sizedCells(s.tableCell),
  }
}

const NORMAL = normalizeMarkdownStyle(STYLE)
const LAST = zeroTrailingMargins(NORMAL)
const STYLES = withTextSize(buildStyles(NORMAL))
const LAST_STYLES = withTextSize(buildStyles(LAST))
const CAPABILITIES = { katex: null, enableTaskListItemToggle: false, blockDir: "auto" as const }
const WRAP: CSSProperties = { display: "flex", flexDirection: "column" }

const parsing = new Map<string, Promise<ASTNode>>()

const OWN_LINK = /^kiwi-(?:mention|task|msg|page|do|pr|issue|face):/
const OPENED = /^(?:https?:\/\/|mailto:)/i
const LOCAL_PICTURE = /^(?:data|blob):/i

const utcLink = (url: string): boolean => url.startsWith("kiwi-utc:") && !Number.isNaN(new Date(url.slice("kiwi-utc:".length)).getTime())

const opened = (url: string): boolean => OWN_LINK.test(url) || utcLink(url) || !!messageAt(url) || (OPENED.test(url.trim()) && !!sanitizeMarkdownUrl(url))

function pictureLink(node: ASTNode, inLink: boolean): void {
  const url = node.attributes?.url ?? ""
  const safe = !inLink && /^https?:\/\//i.test(url.trim()) ? sanitizeMarkdownUrl(url) : undefined
  const alt = textOf(node) || "image"
  if (hasSpoiler(node)) {
    node.type = "Link"
    node.attributes = safe ? { url: safe } : {}
    delete node.content
    return
  }
  node.type = safe ? "Link" : "Text"
  node.attributes = safe ? { url: safe } : {}
  if (safe) node.children = [{ type: "Text", content: alt }]
  else {
    node.content = alt
    node.children = []
  }
}

export function safeLinks(node: ASTNode, inLink = false): void {
  const url = node.attributes?.url
  if (node.type === "Image" && !LOCAL_PICTURE.test(url?.trim() ?? "")) pictureLink(node, inLink)
  else if (node.type === "Link" && url !== undefined && !opened(url)) delete node.attributes?.url
  for (const child of node.children ?? []) safeLinks(child, inLink || node.type === "Link")
}

const ITEM = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:\s|$)/
const FENCE = /^\s*(`{3,}|~{3,})/
const DELIMITER = /^(?=.*\|)(?=.*-)[\s|:-]+$/

export function blockGaps(markdown: string): string {
  const lines = markdown.split("\n")
  const out: string[] = []
  let fence = ""
  let inList = false
  let inTable = false
  let gap = true
  for (const [i, line] of lines.entries()) {
    const mark = FENCE.exec(line)?.[1]
    if (fence) {
      if (mark && mark[0] === fence[0] && mark.length >= fence.length) fence = ""
      out.push(line)
      continue
    }
    const blank = !line.trim()
    const indented = /^\s/.test(line)
    const piped = line.includes("|")
    const table = piped && DELIMITER.test(lines[i + 1] ?? "")
    if (!gap && !blank && (table || (inTable && !piped) || (inList && !indented && !ITEM.test(line)))) out.push("")
    inTable = table || (inTable && piped)
    if (mark) fence = mark
    if (ITEM.test(line)) inList = true
    else if (!blank && !indented) inList = false
    gap = blank
    out.push(line)
  }
  return out.join("\n")
}

function kept(key: string, ast: ASTNode, at?: number): ASTNode {
  indexTaskItems(ast)
  markInlineImages(ast)
  zonedLinks(ast, at)
  safeLinks(ast)
  keepParsed(key, ast)
  return ast
}

function parse(markdown: string, at?: number): Promise<ASTNode> {
  const key = parseKey(markdown, at)
  const done = parsedFor(key)
  if (done) return Promise.resolve(done)
  const pending = parsing.get(key)
  if (pending) return pending
  const next = parseMarkdown(blockGaps(markdown), FLAGS)
    .then((ast) => kept(key, ast, at))
    .finally(() => parsing.delete(key))
  parsing.set(key, next)
  return next
}

export function parsedNow(markdown: string, at?: number): ASTNode | undefined {
  const key = parseKey(markdown, at)
  const done = parsedFor(key)
  if (done || !isParserReady()) return done
  try {
    return kept(key, parseMarkdownSync(blockGaps(markdown), FLAGS), at)
  } catch {
    // The async parse in Markdown's effect runs the same text and keeps the last drawn tree if it fails too.
    return undefined
  }
}

export function warmParser(): void {
  void preloadParser()
}

export function warm<T>(texts: readonly T[], source: (text: T) => { markdown: string; at: number }): () => void {
  const queue = [...texts]
  let timer: ReturnType<typeof setTimeout> | undefined
  const step = () => {
    const text = queue.shift()
    if (text === undefined) return
    const { markdown, at } = source(text)
    void parse(markdown, at)
      .catch(() => {
        // A message that doesn't parse shows its plain text when it's rendered; warming skips it.
      })
      .finally(() => {
        timer = setTimeout(step, 0)
      })
  }
  timer = setTimeout(step, 0)
  return () => {
    queue.length = 0
    clearTimeout(timer)
  }
}

type Sort = { column: number; direction: SortDir } | null

const textOf = (node: ASTNode): string => node.content ?? (node.children ?? []).map(textOf).join("")

export function sortedRows(rows: readonly ASTNode[], sort: Sort): number[] {
  const order = rows.map((_, i) => i)
  if (!sort) return order
  const texts = rows.map((row) => textOf(row.children?.[sort.column] ?? { type: "Text" }))
  return order.sort((a, b) => {
    const compared = compareCells(texts[a] ?? "", texts[b] ?? "")
    if (compared === 0) return a - b
    return sort.direction === "asc" ? compared : -compared
  })
}

export function mermaidSource(node: ASTNode): string | undefined {
  if (node.type !== "CodeBlock" || node.attributes?.language?.trim().toLowerCase() !== "mermaid") return undefined
  const text = textOf(node)
  return text.trim() ? text : undefined
}

type Style = typeof NORMAL

function Table({ node, style, styles, callbacks }: { node: ASTNode; style: Style; styles: Styles; callbacks: RendererCallbacks }) {
  const [sort, setSort] = useState<Sort>(null)
  const head = node.children?.find((c) => c.type === "TableHead")?.children?.[0]?.children ?? []
  const body = useMemo(() => node.children?.find((c) => c.type === "TableBody")?.children ?? [], [node])
  const order = useMemo(() => sortedRows(body, sort), [body, sort])
  const inside = (cell: ASTNode) =>
    cell.children?.map((child, i) => <RenderNode key={i} node={child} style={style} styles={styles} callbacks={callbacks} capabilities={CAPABILITIES} parentType={cell.type} index={i} />)
  return (
    <div style={styles.tableWrapper}>
      <table style={styles.table}>
        <thead>
          <tr>
            {head.map((cell, i) => {
              const direction = sort?.column === i ? sort.direction : null
              return (
                <th
                  key={i}
                  scope="col"
                  style={styles.tableHeaderCell[cell.attributes?.align ?? "default"]}
                  aria-sort={direction === "asc" ? "ascending" : direction === "desc" ? "descending" : "none"}
                >
                  <button
                    type="button"
                    className="md-sort"
                    aria-label={t("chat.markdown.sort.by", { name: (!hasSpoiler(cell) && textOf(cell)) || t("chat.markdown.column", { n: i + 1 }) })}
                    onClick={() => setSort((was) => nextSort(was, i))}
                  >
                    {!hasSpoiler(cell) && inside(cell)}
                    <span aria-hidden="true">{direction === "asc" ? "↑" : direction === "desc" ? "↓" : ""}</span>
                  </button>
                  {hasSpoiler(cell) && inside(cell)}
                </th>
              )
            })}
          </tr>
        </thead>
        <tbody>
          {order.map((at, r) => (
            <tr key={at} style={tableBodyRowStyle(style, r)}>
              {body[at]?.children?.map((cell, c) => (
                <td key={c} style={styles.tableCell[cell.attributes?.align ?? "default"]}>
                  {inside(cell)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

const COPYABLE = 16

const scrollsOn = (pre: HTMLElement) => pre.classList.toggle("code-more", pre.scrollWidth - pre.clientWidth - pre.scrollLeft > 2)

let preObserver: ResizeObserver | null = null

function sharedPreObserver(): ResizeObserver | null {
  if (typeof ResizeObserver === "undefined") return null
  return (preObserver ??= new ResizeObserver((seen) => {
    for (const { target } of seen) if (target instanceof HTMLElement) scrollsOn(target)
  }))
}

let openUtc: HTMLAnchorElement | null = null
let utcListening = false

function closeUtc(): void {
  if (openUtc) {
    delete openUtc.dataset.open
    openUtc = null
  }
  if (utcListening && typeof document !== "undefined") {
    document.removeEventListener("pointerdown", onUtcOutside, true)
    document.removeEventListener("keydown", onUtcEscape, true)
    utcListening = false
  }
}

function onUtcOutside(e: PointerEvent): void {
  if (!openUtc) return closeUtc()
  if (e.target instanceof Node && openUtc.contains(e.target)) return
  closeUtc()
}

function onUtcEscape(e: globalThis.KeyboardEvent): void {
  if (e.key === "Escape") closeUtc()
}

function toggleUtc(hit: HTMLAnchorElement): void {
  if (openUtc === hit) return closeUtc()
  closeUtc()
  openUtc = hit
  hit.dataset.open = ""
  if (!utcListening && typeof document !== "undefined") {
    document.addEventListener("pointerdown", onUtcOutside, true)
    document.addEventListener("keydown", onUtcEscape, true)
    utcListening = true
  }
}

const hasDynamic = (node: ASTNode): boolean => node.type === "Spoiler" || node.type === "Table" || mermaidSource(node) !== undefined || !!node.children?.some(hasDynamic)

function decorate(root: HTMLElement): void {
  for (const a of root.querySelectorAll<HTMLAnchorElement>('a[href^="http"], a[href^="mailto:"]')) {
    const href = a.getAttribute("href") ?? ""
    if (!a.title && a.textContent?.trim() !== href) a.title = href
  }
  for (const pre of root.querySelectorAll<HTMLElement>("pre[aria-label]")) {
    const lang = /^Code block(?:: (.+))?$/.exec(pre.getAttribute("aria-label") ?? "")
    if (!lang) continue
    pre.removeAttribute("aria-label")
    pre.setAttribute("aria-description", lang[1] ? t("chat.markdown.code.block.lang", { lang: lang[1] }) : t("chat.markdown.code.block"))
  }
  for (const check of root.querySelectorAll<HTMLInputElement>('input[type="checkbox"][aria-label^="Task: "]')) {
    if (check.dataset.taskLabeled) continue
    check.dataset.taskLabeled = ""
    check.setAttribute("aria-label", t("chat.markdown.task", { text: (check.getAttribute("aria-label") ?? "").slice(6) }))
  }
  for (const code of root.querySelectorAll<HTMLElement>("code")) {
    const text = code.textContent ?? ""
    if (code.closest("pre, a") || text.length < COPYABLE || text.includes("\n")) continue
    code.dataset.copy = ""
    code.setAttribute("role", "button")
    code.tabIndex = 0
    code.title = t("chat.markdown.copy")
    code.setAttribute("aria-label", t("chat.markdown.copy.text", { text }))
  }
  const zones = root.querySelectorAll<HTMLAnchorElement>('a[href^="kiwi-utc:"]')
  if (zones.length === 0) return
  const lang = typeof document === "undefined" ? "en" : document.documentElement.lang || "en"
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  for (const zone of zones) {
    const iso = zone.getAttribute("href")?.slice("kiwi-utc:".length) ?? ""
    const alone = /^\d{2}:\d{2}/.test(zone.textContent ?? "")
    const tip = tooltipOf(iso, alone, (date) => t("chat.markdown.utc.assuming", { date }), timeZone, lang)
    if (!tip) continue
    zone.dataset.local = tip
    if (!zone.hasAttribute("aria-label")) zone.setAttribute("aria-label", tip)
    const boxOf = zone.getBoundingClientRect()
    if (boxOf.left + boxOf.width / 2 > window.innerWidth * 0.75) zone.dataset.flip = ""
    else delete zone.dataset.flip
  }
}

export interface DrawTools {
  press: (url: string) => void
  inline: (node: ASTNode) => ReactNode
  block: (node: ASTNode, key: number) => ReactNode
}

export type Draw = (node: ASTNode, at: number, all: readonly ASTNode[], tools: DrawTools) => ReactNode | undefined

export interface MarkdownProps {
  markdown: string
  at?: number
  onMention: (name: string) => void
  onTask: (id: number) => void
  onMessage: (seq: number) => void
  onImage: (url: string, alt: string) => void
  onShown: (ast: ASTNode) => void
  onPage?: (url: string) => void
  draw?: Draw
}

export default function Markdown({ markdown, at, onMention, onTask, onMessage, onImage, onShown, onPage, draw }: MarkdownProps) {
  const box = useRef<HTMLDivElement>(null)
  const source = useMemo(() => parseKey(markdown, at), [markdown, at])
  const ready = (): ASTNode | undefined => (draw ? parsedNow(markdown, at) : parsedFor(source))
  const [got, setGot] = useState<{ markdown: string; ast: ASTNode } | null>(() => {
    const now = ready()
    return now ? { markdown: source, ast: now } : null
  })
  const ast = got?.markdown === source ? got.ast : (ready() ?? got?.ast ?? null)

  useEffect(() => {
    let live = true
    parse(markdown, at)
      .then((next) => {
        if (live) setGot((was) => (was?.markdown === source ? was : { markdown: source, ast: next }))
      })
      .catch(() => {
        // The plain text stays on screen when the markdown doesn't parse.
      })
    return () => {
      live = false
    }
  }, [markdown, at, source])

  useLayoutEffect(() => {
    if (ast) onShown(ast)
  }, [ast, onShown])

  const observedPres = useRef<Set<HTMLElement>>(new Set())
  const syncPres = useCallback((el: HTMLElement) => {
    const obs = sharedPreObserver()
    if (!obs) return
    const next = new Set(el.querySelectorAll<HTMLElement>("pre"))
    for (const pre of observedPres.current) {
      if (next.has(pre)) continue
      obs.unobserve(pre)
      observedPres.current.delete(pre)
    }
    for (const pre of next) {
      if (observedPres.current.has(pre)) continue
      obs.observe(pre)
      observedPres.current.add(pre)
    }
  }, [])

  useEffect(() => {
    const el = box.current
    if (!el) return
    decorate(el)
    const watch =
      ast && (hasDynamic(ast) || draw) && typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => {
            decorate(el)
            syncPres(el)
          })
        : null
    watch?.observe(el, { childList: true, subtree: true })
    return () => {
      watch?.disconnect()
      if (openUtc && el.contains(openUtc)) closeUtc()
    }
  }, [ast, draw, syncPres])

  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    syncPres(el)
    const tracked = observedPres.current
    return () => {
      const obs = sharedPreObserver()
      for (const pre of tracked) obs?.unobserve(pre)
      tracked.clear()
    }
  }, [ast, syncPres])

  const scrolled = useCallback((e: { target: EventTarget }) => {
    if (e.target instanceof HTMLPreElement) scrollsOn(e.target)
  }, [])

  const copyCode = useCallback((target: EventTarget) => {
    const code = target instanceof Element ? target.closest<HTMLElement>("code[data-copy]") : null
    if (!code || !box.current?.contains(code)) return false
    copyText(code.textContent ?? "")
    return true
  }, [])
  const clicked = useCallback(
    (e: MouseEvent<HTMLDivElement>) => {
      const selection = window.getSelection()
      if (selection && !selection.isCollapsed) return
      const hit = e.target instanceof Element ? e.target.closest<HTMLAnchorElement>('a[href^="kiwi-utc:"]') : null
      if (hit && box.current?.contains(hit)) toggleUtc(hit)
      copyCode(e.target)
    },
    [copyCode]
  )
  const keyed = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      if (e.repeat || (e.key !== "Enter" && e.key !== " ")) return
      if (copyCode(e.target)) e.preventDefault()
    },
    [copyCode]
  )

  const press = useCallback(
    ({ url }: { url: string }) => {
      if (url.startsWith("kiwi-mention:")) return onMention(decodeURIComponent(url.slice("kiwi-mention:".length)))
      if (url.startsWith("kiwi-task:")) return onTask(Number(url.slice("kiwi-task:".length)))
      if (url.startsWith("kiwi-msg:")) return onMessage(Number(url.slice("kiwi-msg:".length)))
      if (/^kiwi-(?:page|do|pr|issue):/.test(url)) return onPage?.(url)
      if (url.startsWith("kiwi-utc:")) return
      const at = messageAt(url)
      if (at) {
        location.hash = messageHash(at.code, at.seq)
        return
      }
      if (!sanitizeMarkdownUrl(url) || (!/^https?:\/\//i.test(url) && !url.startsWith("mailto:"))) return
      openOutside(url)
    },
    [onMention, onTask, onMessage, onPage]
  )
  const callbacks = useMemo(
    () => ({
      onLinkPress: press,
      onImagePress: ({ url, altText }: { url: string; altText: string }) => onImage(url, altText),
      onCodeBlockPress: ({ code }: { code: string }) => {
        copyText(code)
      },
    }),
    [press, onImage]
  )
  const tools = useMemo(
    (): DrawTools => ({
      press: (url) => press({ url }),
      inline: (node) =>
        node.children?.map((child, i) => <RenderNode key={i} node={child} style={NORMAL} styles={STYLES} callbacks={callbacks} capabilities={CAPABILITIES} parentType={node.type} index={i} />),
      block: (node, key) =>
        node.type === "Table" ? (
          <Table key={key} node={node} style={NORMAL} styles={STYLES} callbacks={callbacks} />
        ) : (
          <RenderNode key={key} node={node} style={NORMAL} styles={STYLES} callbacks={callbacks} capabilities={CAPABILITIES} />
        ),
    }),
    [press, callbacks]
  )
  const children = ast?.children ?? []

  return (
    <div className="md" ref={box} onClick={clicked} onKeyDown={keyed} onScrollCapture={scrolled}>
      {ast && (
        <div className={ENRM_TEXT_CLASS} style={WRAP}>
          {children.map((child, i) => {
            const last = i === children.length - 1
            const own = draw?.(child, i, children, tools)
            if (own !== undefined) return <Fragment key={isValidElement(own) && own.key !== null ? `own-${own.key}` : `own-${i}`}>{own}</Fragment>
            const source = mermaidSource(child)
            if (source !== undefined)
              return (
                <MermaidBlock
                  key={`${child.type}-${i}`}
                  source={source}
                  onLink={(url) => press({ url })}
                  code={<RenderNode node={child} style={last ? LAST : NORMAL} styles={last ? LAST_STYLES : STYLES} callbacks={callbacks} capabilities={CAPABILITIES} />}
                />
              )
            return child.type === "Table" ? (
              <Table key={`${child.type}-${i}`} node={child} style={last ? LAST : NORMAL} styles={last ? LAST_STYLES : STYLES} callbacks={callbacks} />
            ) : (
              <RenderNode key={`${child.type}-${i}`} node={child} style={last ? LAST : NORMAL} styles={last ? LAST_STYLES : STYLES} callbacks={callbacks} capabilities={CAPABILITIES} />
            )
          })}
        </div>
      )}
    </div>
  )
}
