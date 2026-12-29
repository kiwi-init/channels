import { useEffect, useRef, useState, type RefObject } from "react"
import { createPortal } from "react-dom"
import type { SessionRow, StepDoes } from "@kiwi/core/agent-session.ts"

import { cx } from "~/kit/bits"
import { Icon } from "~/kit/icons"
import { useElapsedNow } from "~/kit/time"
import { useActions } from "~/nav"
import { tally } from "~/v2/lead-state"
import { stepWords, type NowLine } from "~/v2/now-line"
import { lastRows } from "~/v2/session-rows"
import { Spin } from "~/v2/spin"

export const STEP_ICONS: Record<StepDoes, Parameters<typeof Icon>[0]["name"]> = {
  run: "agent",
  read: "spec",
  edit: "edit",
  search: "search",
  web: "search",
  fetch: "route",
  agent: "people",
  plan: "tray",
  think: "info",
  tool: "gear",
}

const WAIT_MS = 300
const LOOK_MS = 1_500
const ASKED = 16
const EDGE = 8
const CUT = 44

export function usePeek(row: RefObject<HTMLElement | null>) {
  const [box, setBox] = useState<DOMRect | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const close = () => {
    clearTimeout(timer.current)
    setBox(null)
  }
  useEffect(() => () => clearTimeout(timer.current), [])
  const open = !!box
  useEffect(() => {
    if (!open) return
    const shut = () => setBox(null)
    addEventListener("scroll", shut, true)
    addEventListener("resize", shut)
    addEventListener("blur", shut)
    addEventListener("keydown", shut)
    return () => {
      removeEventListener("scroll", shut, true)
      removeEventListener("resize", shut)
      removeEventListener("blur", shut)
      removeEventListener("keydown", shut)
    }
  }, [open])
  return {
    box,
    on: {
      onPointerEnter: (e: { pointerType: string }) => {
        if (e.pointerType !== "mouse") return
        clearTimeout(timer.current)
        timer.current = setTimeout(() => setBox(row.current?.getBoundingClientRect() ?? null), WAIT_MS)
      },
      onPointerLeave: close,
      onPointerDown: close,
    },
  }
}

function useLastRows(code: string, agent: string, hosted: boolean): SessionRow[] | null {
  const ask = useActions().agentSession
  const [rows, setRows] = useState<SessionRow[] | null>(hosted ? null : [])
  useEffect(() => {
    if (!hosted) return
    let live = true
    let timer: ReturnType<typeof setTimeout> | undefined
    let seen: string | undefined
    let asks = 0
    const look = async () => {
      clearTimeout(timer)
      if (!live || document.hidden) return
      const mine = ++asks
      try {
        const got = await ask(code, { agent, limit: ASKED, ...(seen ? { seen } : {}) })
        if (!live || mine !== asks) return
        if (got?.hosted && "rows" in got) {
          seen = got.seen ?? undefined
          setRows(got.rows)
        } else if (!got?.hosted) setRows((was) => was ?? [])
      } catch {
        // The daemon is restarting or busy: the card keeps what it has, and the next look asks again.
        if (!live || mine !== asks) return
        setRows((was) => was ?? [])
      }
      if (!document.hidden) timer = setTimeout(look, LOOK_MS)
    }
    const back = () => {
      if (document.hidden) clearTimeout(timer)
      else void look()
    }
    void look()
    document.addEventListener("visibilitychange", back)
    return () => {
      live = false
      clearTimeout(timer)
      document.removeEventListener("visibilitychange", back)
    }
  }, [ask, code, agent, hosted])
  return rows
}

export function AgentPeek({ code, agent, hosted, line, facts, box }: { code: string; agent: string; hosted: boolean; line: NowLine; facts: string[]; box: DOMRect }) {
  const read = useLastRows(code, agent, hosted)
  const rows = read ? lastRows(read) : []
  const last = rows.at(-1)
  const running = line.busy && last?.kind === "tool" && last.state === "running"
  const since = running ? last.at : line.at
  const now = useElapsedNow(since, line.busy, null)
  if (!read) return null
  const told = !running && ((line.busy && rows.length > 0) || line.text.length > CUT)
  if (!rows.length && !told && !facts.length) return null
  const below = box.top < innerHeight / 2
  return createPortal(
    <div
      className="v2-popover v2-peek"
      aria-hidden="true"
      style={{ right: innerWidth - box.left + EDGE, ...(below ? { top: Math.max(EDGE, box.top) } : { top: "auto", bottom: Math.max(EDGE, innerHeight - box.bottom) }) }}
    >
      {rows.map((r) =>
        r.kind === "tool" ? (
          <p key={r.id} className={cx("v2-peek-step", running && r === last && "is-now")}>
            {running && r === last ? <Spin /> : <Icon name={STEP_ICONS[r.does]} size={12} />}
            <span className="v2-peek-words">{stepWords(r, running && r === last ? "now" : "did")}</span>
            {running && r === last && <span className="v2-step-end num">{tally(now - r.at)}</span>}
          </p>
        ) : (
          <p key={r.id} className="v2-peek-said">
            {r.text}
          </p>
        )
      )}
      {told && (
        <p className="v2-peek-step is-now">
          {line.busy && <Spin />}
          <span className="v2-peek-words">{line.text}</span>
          {line.busy && line.at && <span className="v2-step-end num">{tally(now - line.at)}</span>}
        </p>
      )}
      {facts.length > 0 && <p className="v2-peek-facts">{facts.join(" · ")}</p>}
    </div>,
    document.body
  )
}
