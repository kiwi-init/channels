import "~/i18n/en/chat-later"
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from "react"
import { sanitizeMarkdownUrl } from "@kiwi/app/markdown.ts"
import { t } from "~/i18n/i18n"
import { copyText } from "~/kit/toasts"

type Mermaid = (typeof import("mermaid"))["default"]
export type Drawn = { kind: "svg"; svg: string } | { kind: "error"; message: string } | null

let mermaid: Promise<Mermaid> | undefined

export function loadMermaid(importer: () => Promise<{ default: Mermaid }> = () => import("mermaid")): Promise<Mermaid> {
  if (mermaid) return mermaid
  const pending = importer().then(
    (m) => m.default,
    (err) => {
      if (mermaid === pending) mermaid = undefined
      throw err
    }
  )
  mermaid = pending
  return pending
}

const CSS = [
  "* { filter: none !important; }",
  ".node rect, .node polygon, .node path, rect.actor, rect.note, .labelBox { stroke-width: 1px; }",
  ".node rect, rect.actor, rect.note { rx: 8px; ry: 8px; }",
  ".flowchart-link, .messageLine0, .messageLine1, .actor-line { stroke-width: 1px; }",
].join("\n")

let queue: Promise<unknown> = Promise.resolve()
let next = 0

const MIN_SCALE = 0.7

function resolver(): { color: (token: string) => string; font: string; done: () => void } {
  const probe = document.createElement("span")
  probe.style.display = "none"
  probe.style.fontFamily = "var(--sans)"
  document.body.append(probe)
  const ctx = document.createElement("canvas").getContext("2d")
  const resolved = new Map<string, string>()
  return {
    color: (token) => {
      const hit = resolved.get(token)
      if (hit !== undefined) return hit
      probe.style.color = `var(--${token})`
      const computed = getComputedStyle(probe).color
      let value = computed
      if (ctx) {
        ctx.fillStyle = "#000"
        ctx.fillStyle = computed
        value = String(ctx.fillStyle)
      }
      resolved.set(token, value)
      return value
    },
    font: getComputedStyle(probe).fontFamily || "system-ui, sans-serif",
    done: () => probe.remove(),
  }
}

interface MermaidTheme {
  variables: Record<string, string>
  font: string
}

const MAX_THEMES = 8
const themes = new Map<string, MermaidTheme>()

function cacheTheme(scheme: string, value: MermaidTheme): void {
  themes.delete(scheme)
  themes.set(scheme, value)
  const oldest = themes.keys().next()
  if (themes.size > MAX_THEMES && !oldest.done) themes.delete(oldest.value)
}

function resolveTheme(): MermaidTheme {
  const { color: c, font, done } = resolver()
  try {
    const variables = {
      background: c("raise"),
      mainBkg: c("bg"),
      primaryColor: c("bg"),
      primaryTextColor: c("ink"),
      primaryBorderColor: c("ink-3"),
      secondaryColor: c("accent-wash"),
      secondaryTextColor: c("ink"),
      secondaryBorderColor: c("accent"),
      tertiaryColor: c("raise"),
      tertiaryTextColor: c("ink"),
      tertiaryBorderColor: c("line-3"),
      nodeBorder: c("ink-3"),
      nodeTextColor: c("ink"),
      textColor: c("ink-2"),
      lineColor: c("ink-3"),
      edgeLabelBackground: c("raise"),
      clusterBkg: c("raise-2"),
      clusterBorder: c("line-3"),
      titleColor: c("ink"),
      actorBkg: c("bg"),
      actorBorder: c("ink-3"),
      actorTextColor: c("ink"),
      actorLineColor: c("ink-3"),
      signalColor: c("ink-2"),
      signalTextColor: c("ink"),
      labelBoxBkgColor: c("bg"),
      labelBoxBorderColor: c("ink-3"),
      labelTextColor: c("ink"),
      loopTextColor: c("ink-2"),
      noteBkgColor: c("accent-wash"),
      noteBorderColor: c("accent"),
      noteTextColor: c("ink"),
      activationBkgColor: c("bg"),
      activationBorderColor: c("ink-3"),
      sequenceNumberColor: c("on-ink"),
      fontFamily: font,
      fontSize: "13px",
    }
    return { variables, font }
  } finally {
    done()
  }
}

export function themeFor(scheme: string, readLive: () => string = readScheme, build: () => MermaidTheme = resolveTheme): MermaidTheme {
  const hit = themes.get(scheme)
  if (hit) {
    themes.delete(scheme)
    themes.set(scheme, hit)
    return hit
  }
  const live = readLive()
  if (live && live !== scheme) {
    const liveHit = themes.get(live)
    if (liveHit) return liveHit
    const built = build()
    cacheTheme(live, built)
    return built
  }
  const built = build()
  if (live) cacheTheme(live, built)
  return built
}

export function errorLine(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e)
  return (
    text
      .split("\n")
      .find((l) => l.trim())
      ?.trim()
      .replace(/:\s*$/, "") || t("chat.mermaid.invalid")
  )
}

const ADDRESS = /\s(?:xlink:href|href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi
const OPENED = /^(?:https?:\/\/|mailto:)/i

const unescaped = (value: string): string =>
  value
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&")
    .trim()

const keeping = (attrs: string, kept: (address: string) => boolean): string =>
  attrs.replace(ADDRESS, (all: string, double?: string, single?: string, bare?: string) => (kept(unescaped(double ?? single ?? bare ?? "")) ? all : ""))

export function linksApart(svg: string): string {
  return svg.replace(/<a\b([^>]*?)(\/?)>/gi, (_, attrs: string, close: string) => {
    const opened = keeping(attrs.replace(/\s(?:target|rel)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, ""), (url) => OPENED.test(url) && !!sanitizeMarkdownUrl(url))
    return `<a${opened} target="_blank" rel="noopener noreferrer"${close}>`
  })
}

export function picturesOff(svg: string): string {
  return svg.replace(/<(image|img)\b([^>]*?)(\/?)>/gi, (_, tag: string, attrs: string, close: string) => `<${tag}${keeping(attrs, (url) => /^data:/i.test(url))}${close}>`)
}

function draw(source: string, scheme: string): Promise<Drawn> {
  const run = queue.then(async (): Promise<Drawn> => {
    let initialized = false
    try {
      const m = await loadMermaid()
      const live = readScheme()
      const exact = themes.has(scheme) || !live || live === scheme
      const { variables, font } = themeFor(scheme)
      m.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        theme: "base",
        themeVariables: variables,
        fontFamily: font,
        look: "classic",
        layout: "dagre",
        themeCSS: CSS,
        state: { layout: "dagre" },
        flowchart: { useMaxWidth: false, curve: "basis", padding: 8, nodeSpacing: 24, rankSpacing: 28, diagramPadding: 4 },
        sequence: {
          useMaxWidth: false,
          actorMargin: 24,
          width: 112,
          height: 36,
          boxMargin: 6,
          boxTextMargin: 4,
          noteMargin: 6,
          messageMargin: 26,
          diagramMarginX: 4,
          diagramMarginY: 4,
          mirrorActors: false,
          actorFontFamily: font,
          actorFontSize: 13,
          messageFontFamily: font,
          messageFontSize: 13,
          messageFontWeight: 400,
          noteFontFamily: font,
          noteFontSize: 13,
        },
      })
      initialized = true
      await m.parse(source)
      const { svg } = await m.render(`kiwi-mermaid-${next++}`, source)
      if (!exact) drawings.delete(`${scheme}\u0000${source}`)
      return { kind: "svg", svg: picturesOff(linksApart(svg)) }
    } catch (e) {
      // Load/theme/init failures rethrow so drawCached evicts the entry and allows retry; parse/render errors cache as diagram errors.
      if (!initialized) throw e
      return { kind: "error", message: errorLine(e) }
    }
  })
  queue = run.catch(() => undefined)
  return run
}

const MAX_SOURCE = 20_000
const MAX_DRAWN = 100
const drawings = new Map<string, Promise<Drawn>>()

export function drawCached(source: string, scheme: string, render: (source: string, scheme: string) => Promise<Drawn> = draw): Promise<Drawn> {
  const key = `${scheme}\u0000${source}`
  const held = drawings.get(key)
  if (held) {
    drawings.delete(key)
    drawings.set(key, held)
    return held
  }
  const fresh: Promise<Drawn> =
    source.length > MAX_SOURCE
      ? Promise.resolve<Drawn>({ kind: "error", message: t("chat.mermaid.too.long", { count: MAX_SOURCE }) })
      : render(source, scheme).catch((e) => {
          if (drawings.get(key) === fresh) drawings.delete(key)
          return { kind: "error" as const, message: errorLine(e) }
        })
  drawings.set(key, fresh)
  const oldest = drawings.keys().next()
  if (drawings.size > MAX_DRAWN && !oldest.done) drawings.delete(oldest.value)
  return fresh
}

let currentScheme = ""
const schemeListeners = new Set<() => void>()
let stopScheme: (() => void) | null = null

function readScheme(): string {
  if (typeof document === "undefined") return ""
  const root = document.documentElement
  const dark = typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches
  return `${root.lang}:${root.dataset.theme ?? ""}:${root.dataset.font ?? ""}:${dark}:${root.style.cssText}`
}

function subscribeScheme(listener: () => void): () => void {
  schemeListeners.add(listener)
  if (!stopScheme && typeof document !== "undefined") {
    currentScheme = readScheme()
    const update = () => {
      const next = readScheme()
      if (next === currentScheme) return
      currentScheme = next
      for (const notify of schemeListeners) notify()
    }
    const media = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null
    media?.addEventListener("change", update)
    const watch = typeof MutationObserver === "undefined" ? null : new MutationObserver(update)
    watch?.observe(document.documentElement, { attributes: true, attributeFilter: ["lang", "data-theme", "data-font", "style"] })
    stopScheme = () => {
      media?.removeEventListener("change", update)
      watch?.disconnect()
      stopScheme = null
    }
  }
  return () => {
    schemeListeners.delete(listener)
    if (schemeListeners.size === 0) stopScheme?.()
  }
}

function getScheme(): string {
  if (!stopScheme) currentScheme = readScheme()
  return currentScheme
}

const useScheme = (): string => useSyncExternalStore(subscribeScheme, getScheme, () => "")

const mermaidFitters = new WeakMap<Element, () => void>()
let mermaidObserver: ResizeObserver | null = null

function sharedMermaidObserver(): ResizeObserver | null {
  if (typeof ResizeObserver === "undefined") return null
  return (mermaidObserver ??= new ResizeObserver((entries) => {
    for (const { target } of entries) mermaidFitters.get(target)?.()
  }))
}

const linkOf = (a: Element): string | null => a.getAttribute("href") ?? a.getAttribute("xlink:href")

export function MermaidBlock({ source, code, onLink }: { source: string; code: ReactNode; onLink: (url: string) => void }) {
  const scheme = useScheme()
  const [drawn, setDrawn] = useState<Drawn>(null)
  const [showCode, setShowCode] = useState(false)
  const box = useRef<HTMLElement>(null)
  const near = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined")
  const [more, setMore] = useState(false)
  const [wide, setWide] = useState(false)
  useEffect(() => {
    const el = near.current
    if (visible || !el) return
    const watch = new IntersectionObserver(
      (seen) => {
        if (!seen.some((e) => e.isIntersecting)) return
        setVisible(true)
        watch.disconnect()
      },
      { rootMargin: "600px 0px" }
    )
    watch.observe(el)
    return () => watch.disconnect()
  }, [visible])
  const measure = () => {
    const el = box.current
    if (!el) return
    setMore(el.scrollWidth - el.clientWidth - el.scrollLeft > 2)
    setWide(el.scrollWidth - el.clientWidth > 2)
  }
  useLayoutEffect(() => {
    const el = box.current
    const svg = el?.querySelector("svg")
    if (!el || !svg) return
    let natural = svg.viewBox.baseVal.width || svg.getBoundingClientRect().width
    const fit = () => {
      if (natural <= 0) natural = svg.viewBox.baseVal.width || svg.getBoundingClientRect().width
      if (natural <= 0 || !Number.isFinite(natural)) return measure()
      const room = el.clientWidth - 24
      const scale = room > 0 ? Math.max(MIN_SCALE, Math.min(1, room / natural)) : 1
      svg.style.width = `${natural * scale}px`
      svg.style.height = "auto"
      measure()
    }
    fit()
    const obs = sharedMermaidObserver()
    if (obs) {
      mermaidFitters.set(el, fit)
      obs.observe(el)
    }
    return () => {
      mermaidFitters.delete(el)
      obs?.unobserve(el)
    }
  }, [drawn, showCode])
  useEffect(() => {
    if (!scheme || !visible) return
    let live = true
    void drawCached(source, scheme).then((d) => live && setDrawn(d))
    return () => {
      live = false
    }
  }, [source, scheme, visible])

  const clicked = (e: MouseEvent<HTMLElement>) => {
    const a = e.target instanceof Element ? e.target.closest("a") : null
    if (!a) return
    e.preventDefault()
    const url = linkOf(a)
    if (url) onLink(url)
  }

  if (drawn?.kind === "error") {
    return (
      <div className="md-mermaid">
        {code}
        <p className="md-mermaid-error">{t("chat.mermaid.error", { message: drawn.message })}</p>
      </div>
    )
  }
  if (!drawn || showCode) {
    return (
      <div ref={near} className="md-mermaid">
        {code}
        {drawn && (
          <div className="md-mermaid-tools is-code">
            <button type="button" onClick={() => setShowCode(false)}>
              {t("chat.mermaid.diagram")}
            </button>
          </div>
        )}
      </div>
    )
  }
  return (
    <div className="md-mermaid">
      <figure ref={box} tabIndex={wide ? 0 : undefined} onScroll={measure} onClick={clicked} className={more ? "md-mermaid-drawn code-more" : "md-mermaid-drawn"}>
        <div role="img" aria-label={t("chat.mermaid.label")} dangerouslySetInnerHTML={{ __html: drawn.svg }} />
      </figure>
      <div className="md-mermaid-tools">
        <button type="button" onClick={() => setShowCode(true)}>
          {t("chat.mermaid.code")}
        </button>
        <button type="button" aria-label={t("chat.mermaid.copy.source")} onClick={() => copyText(source)}>
          {t("chat.mermaid.copy")}
        </button>
      </div>
    </div>
  )
}
