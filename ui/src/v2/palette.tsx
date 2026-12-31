import "~/i18n/en/v2"
import "~/i18n/en/shell-view"
import type { OnScreen } from "@kiwi/channel/task-actions.ts"
import "~/i18n/en/shell-later"

import { type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from "react"
import { harnessName } from "@kiwi/app/harness.ts"

import { stateIn } from "~/agent-state"
import { draftedWith } from "~/chat/drafted"
import { t } from "~/i18n/i18n"
import { Avatar, cx } from "~/kit/bits"
import { haptic } from "~/kit/haptic"
import { Icon } from "~/kit/icons"
import { ago } from "~/kit/time"
import { Title } from "~/kit/title"
import { composing } from "~/chat/send-keys"
import { memberOf, type Channel, type HomeAct, type HomeChannel, type Person } from "~/model"
import { useApp, useGo, useOpenToType, useGoToType } from "~/nav"
import { nickname, seatRoot, shown } from "~/names"
import { versionsHere } from "~/palette/versions-here"
import { agentGo } from "~/v2/lead-place"
import { shownAgents } from "~/v2/agents"
import { lineOf } from "~/v2/lead-state"
import { projectCards, stateOf, threadsOf, type ThreadState } from "~/v2/parts"
import { earlierOf, humansOf, presenceWord } from "~/v2/people"
import { ranked } from "~/v2/palette-rank"
import { useAnswering } from "~/live/answering"
import { scrimDismiss, useEscape } from "~/v2/dismiss"
import { useDisplayed } from "~/tasks/displayed"
import { useSettled, type Live } from "~/tasks/settled"
import { heldKey, holdInPalette, undoHeld, useHeld, type Held } from "~/v2/held"
import { approving, useSpecSaving } from "~/v2/spec-holds"
import { useTrap } from "~/v2/trap"
import { wordsPlain } from "~/words"

const PALETTE_ROWS = 7

const LEAVE_MS = 200

const STATE_WORDS: Record<ThreadState, () => string> = {
  needs: () => t("v2.state.needs"),
  working: () => t("v2.state.working"),
  review: () => t("v2.state.review"),
  todo: () => t("v2.state.todo"),
  done: () => t("v2.state.done"),
}

interface PaletteAct {
  label: string
  primary?: boolean
  hold: (press: Live["press"]) => () => void
}

interface PaletteItem {
  key: string
  group: "needs" | "threads" | "people" | "projects" | "actions"
  title: ReactNode
  text: string
  note?: string
  dot?: string
  icon?: Parameters<typeof Icon>[0]["name"]
  lead?: ReactNode
  acts?: PaletteAct[]
  decides?: { on: OnScreen | undefined }
  run: () => void
}

type Answers = Pick<ReturnType<typeof useApp>["app"]["actions"], "answerQuestion" | "answerPermission" | "approveTask" | "approveSpec">

type SpecSaving = ReturnType<typeof useSpecSaving>

function actsOf(code: string, id: string, act: HomeAct, a: Answers, saving: SpecSaving): PaletteAct[] {
  switch (act.kind) {
    case "options":
      return act.options.map((o, i) => ({ label: o.shown, primary: i === 0, hold: () => () => a.answerQuestion(code, id, o.answer) }))
    case "allow":
      return [
        { label: t("v2.palette.allow"), primary: true, hold: () => () => a.answerPermission(code, id, true) },
        { label: t("v2.palette.deny"), hold: () => () => a.answerPermission(code, id, false) },
      ]
    case "approve-task":
      return [{ label: t("v2.palette.approve"), primary: true, hold: (press) => () => void press((on) => a.approveTask(code, act.task, true, on)) }]
    case "approve-spec":
      if (saving(code, act.spec)) return []
      return [{ label: t("v2.palette.approve"), primary: true, hold: () => approving(a, code, act.spec) }]
    case "open":
      return []
  }
}

export function needsItems(home: readonly HomeChannel[], here: string | null, answers: Answers, open: (code: string) => void, saving: SpecSaving = () => false): PaletteItem[] {
  const mine = home.filter((h) => !h.loading && h.asks.length > 0).sort((a, b) => Number(b.code === here) - Number(a.code === here))
  return mine.flatMap((h) =>
    h.asks.map((ask): PaletteItem => ({
      key: heldKey(h.code, ask.id),
      group: "needs",
      title: (
        <>
          <span className="v2-palette-what">{ask.what}</span> {ask.text}
        </>
      ),
      text: `${ask.what} ${ask.text}`,
      ...(h.code === here ? {} : { note: h.title }),
      dot: "needs",
      acts: actsOf(h.code, ask.id, ask.act, answers, saving),
      ...(ask.act.kind === "approve-task" ? { decides: { on: ask.act.on } } : {}),
      run: () => open(h.code),
    }))
  )
}

function agentNote(channel: Channel, person: Person): string {
  const state = stateIn(channel, person)
  return state.kind === "listening" && person.harness ? harnessName(person.harness) : lineOf(state).word
}

function usePaletteItems(channel: Channel | null, close: () => void): PaletteItem[] {
  const { app, nav } = useApp()
  const go = useGo()
  const open = useOpenToType()
  const goToType = useGoToType()
  const items: PaletteItem[] = needsItems(
    app.home,
    channel?.code ?? null,
    app.actions,
    (code) => {
      close()
      if (code !== channel?.code) go({ to: "channel", code })
      go({ to: "tab", tab: "needs" })
    },
    useSpecSaving()
  )
  if (channel) {
    for (const task of threadsOf(channel).open) {
      const state = stateOf(task)
      items.push({
        key: `t${task.id}`,
        group: "threads",
        title: <Title value={task.title} />,
        text: wordsPlain(task.title, channel.nicknames),
        note: STATE_WORDS[state](),
        dot: state,
        run: () => {
          close()
          open(channel.code, { kind: "task", task: task.id })
        },
      })
    }
  }
  if (channel) {
    const agents = shownAgents(channel)
    const listed = new Set(agents.map((p) => seatRoot(channel, p.name)))
    for (const person of [...humansOf(channel), ...agents]) {
      listed.add(seatRoot(channel, person.name))
      items.push({
        key: `w${person.name}`,
        group: "people",
        title: shown(person),
        text: `${shown(person)} ${person.name}`,
        note: person.you ? t("shell.sidebar.you") : person.kind === "agent" ? agentNote(channel, person) : presenceWord(person),
        lead: <Avatar person={person} size="sm" />,
        run: () => {
          close()
          goToType(channel.code, agentGo(channel, person.name))
        },
      })
    }
    for (const direct of earlierOf(channel, listed, draftedWith(channel.code)))
      items.push({
        key: `d${direct.with}`,
        group: "people",
        title: nickname(channel, direct.with),
        text: nickname(channel, direct.with),
        note: t("shell.sidebar.left"),
        lead: <Avatar person={memberOf(channel, direct.with)} size="sm" />,
        run: () => {
          close()
          open(channel.code, { kind: "dm", with: direct.with })
        },
      })
  }
  for (const card of projectCards(app.channels, app.home, app.channel)) {
    items.push({
      key: `p${card.code}`,
      group: "projects",
      title: card.title,
      text: card.title,
      note: ago(card.last),
      dot: card.code === channel?.code ? "current" : card.needsYou > 0 ? "needs" : undefined,
      run: () => {
        close()
        open(card.code)
      },
    })
  }
  const versions = channel ? versionsHere(channel, nav) : null
  if (channel && versions)
    items.push({
      key: "versions",
      group: "actions",
      title: versions.here ? t("palette.finder.versions.here") : t("palette.finder.versions.of", { name: versions.name }),
      text: versions.here ? t("palette.finder.versions.here") : t("palette.finder.versions.of", { name: versions.name }),
      icon: "spec",
      run: () => {
        close()
        go({ to: "modal", modal: { kind: "versions", thread: versions.thread, name: versions.name } })
      },
    })
  if (channel && (channel.youOwn || channel.youTrusted))
    items.push({
      key: "add-agent",
      group: "actions",
      title: t("shell.sidebar.add.agent"),
      text: t("shell.sidebar.add.agent"),
      icon: "agent",
      run: () => {
        close()
        go({ to: "modal", modal: { kind: "add-agent" } })
      },
    })
  if (channel && (channel.repos.length || channel.prs?.length || channel.issues?.length))
    items.push({
      key: "github",
      group: "actions",
      title: t("shell.channel.github"),
      text: t("shell.channel.github"),
      icon: "github",
      run: () => {
        close()
        go({ to: "tab", tab: "github" })
      },
    })
  if (channel?.youOwn)
    items.push({
      key: "invite",
      group: "actions",
      title: t("v2.invite.people"),
      text: t("v2.invite.people"),
      icon: "people",
      run: () => {
        close()
        go({ to: "modal", modal: { kind: "invite" } })
      },
    })
  items.push(
    {
      key: "new",
      group: "actions",
      title: t("v2.new.channel"),
      text: t("v2.new.channel"),
      icon: "plus",
      run: () => {
        close()
        go({ to: "dialog", dialog: "new-channel" })
      },
    },
    {
      key: "join",
      group: "actions",
      title: t("v2.join.title"),
      text: t("v2.join.title"),
      icon: "forward",
      run: () => {
        close()
        go({ to: "dialog", dialog: "join" })
      },
    },
    {
      key: "home",
      group: "actions",
      title: t("v2.channels"),
      text: t("v2.channels"),
      icon: "folder",
      run: () => {
        close()
        go({ to: "home" })
      },
    },
    {
      key: "computers",
      group: "actions",
      title: t("palette.finder.computers"),
      text: t("palette.finder.computers"),
      icon: "gear",
      run: () => {
        close()
        go({ to: "settings", section: "computers" })
      },
    },
    {
      key: "settings",
      group: "actions",
      title: t("v2.settings"),
      text: t("v2.settings"),
      icon: "gear",
      run: () => {
        close()
        go({ to: "settings" })
      },
    }
  )
  return items
}

const GROUP_WORDS: Record<PaletteItem["group"], () => string> = {
  needs: () => t("v2.state.needs"),
  threads: () => t("v2.threads"),
  people: () => t("v2.palette.people"),
  projects: () => t("v2.channels"),
  actions: () => t("v2.palette.actions"),
}

export function PaletteSheet({ channel, close, onSearch }: { channel: Channel | null; close: () => void; onSearch: ((query: string) => void) | null }) {
  const box = useRef<HTMLDivElement>(null)
  useTrap(box)
  useEscape(true, close, { modal: true })
  const [query, setQuery] = useState("")
  const [pick, setPick] = useState(0)
  const [leaving, setLeaving] = useState<ReadonlyMap<string, number>>(new Map())
  const list = useRef<HTMLDivElement>(null)
  const field = useRef<HTMLInputElement>(null)
  const ids = useId()
  const rowId = (i: number) => `${ids}-row-${i}`
  const held = useHeld()
  const own = held.filter((h) => h.inPalette)
  const last = own.at(-1)
  const answering = useAnswering()
  const away = new Set([...held.map((h) => h.id), ...answering])
  const all = usePaletteItems(channel, close).filter((item) => !away.has(item.key) || leaving.has(item.key))
  const q = query.trim()
  const shownItems = q ? ranked(all, q) : all
  const search: PaletteItem | null =
    q && channel && onSearch
      ? {
          key: "search",
          group: "actions",
          title: t("v2.palette.search.messages", { query: q }),
          text: q,
          icon: "search",
          run: () => {
            close()
            onSearch(q)
          },
        }
      : null
  const { displayed, missed, watch } = useDisplayed()
  const live = useSettled(new Map(shownItems.flatMap((item) => (item.decides ? [[item.key, item.decides.on] as const] : []))), "unseen", { displayed, missed })
  const rows = search ? [...shownItems, search] : shownItems
  const needs = shownItems.filter((item) => item.group === "needs").length
  const at = rows.length ? Math.min(Math.max(pick, 0), rows.length - 1) : 0
  useEffect(() => {
    list.current?.querySelector(`[data-row="${at}"]`)?.scrollIntoView({ block: "nearest" })
  }, [at])
  const stay = (key: string) =>
    setLeaving((was) => {
      const next = new Map(was)
      next.delete(key)
      return next
    })
  const answer = (item: PaletteItem, chip: number) => {
    const act = item.acts?.[chip]
    if (!act || leaving.has(item.key)) return
    haptic("generic")
    field.current?.focus()
    setLeaving((was) => new Map(was).set(item.key, chip))
    holdInPalette(
      item.key,
      act.label,
      act.hold((send) => live.press(item.key, send))
    )
    setTimeout(() => stay(item.key), LEAVE_MS)
  }
  const undo = () => {
    if (last && undoHeld(last.id)) {
      stay(last.id)
      haptic("levelChange")
    }
    field.current?.focus()
  }
  const keys = (e: ReactKeyboardEvent) => {
    if (composing(e)) return
    if (e.key === "ArrowDown") {
      e.preventDefault()
      setPick(at + 1 >= rows.length ? 0 : at + 1)
    } else if (e.key === "ArrowUp") {
      e.preventDefault()
      setPick(at - 1 < 0 ? rows.length - 1 : at - 1)
    } else if (e.key === "Enter") {
      e.preventDefault()
      rows[at]?.run()
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z" && !query && last) {
      e.preventDefault()
      undo()
    }
  }
  const row = (item: PaletteItem, i: number) => {
    const chosen = leaving.get(item.key)
    const going = chosen !== undefined
    const slot = <span className="v2-palette-slot">{item.lead ?? (item.icon ? <Icon name={item.icon} size={14} /> : <span className={cx("v2-dot", item.dot && `is-${item.dot}`)} />)}</span>
    if (item.acts)
      return (
        <div
          ref={item.decides && watch}
          data-decides={item.key}
          role="option"
          id={rowId(i)}
          aria-selected={i === at}
          data-row={i}
          className={cx("v2-palette-row is-ask", i === at && "is-on", going && "is-leaving")}
          onMouseMove={() => setPick(i)}
        >
          <button type="button" className="v2-palette-open" onClick={item.run}>
            {slot}
            <span className="v2-grow v2-palette-ask">{item.title}</span>
            {item.note && <span className="v2-palette-note">{item.note}</span>}
          </button>
          {item.acts.length > 0 && (
            <span className="v2-palette-acts">
              {item.acts.map((act, c) => (
                <button key={act.label} type="button" className={cx("v2-palette-act", act.primary && "is-primary", chosen === c && "is-chosen")} disabled={going} onClick={() => answer(item, c)}>
                  {chosen === c && <Icon name="check" size={12} />}
                  <span>{act.label}</span>
                </button>
              ))}
            </span>
          )}
        </div>
      )
    return (
      <button type="button" role="option" id={rowId(i)} aria-selected={i === at} data-row={i} className={cx("v2-palette-row", i === at && "is-on")} onMouseMove={() => setPick(i)} onClick={item.run}>
        {slot}
        <span className="v2-grow">{item.title}</span>
        {item.note && <span className="v2-palette-note num">{item.note}</span>}
      </button>
    )
  }
  return (
    <div className="v2-scrim is-palette" onPointerDown={(e) => scrimDismiss(e, close)}>
      <div className="v2-palette" ref={box} role="dialog" aria-modal="true" aria-label={t("v2.palette.open")}>
        <label className="v2-palette-search">
          <Icon name="search" size={15} />
          <input
            autoFocus
            ref={field}
            value={query}
            placeholder={t("v2.palette.search")}
            aria-label={t("v2.palette.search")}
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={rows.length > 0}
            aria-controls={shownItems.length ? `${ids}-list` : search ? `${ids}-foot` : undefined}
            aria-activedescendant={rows.length ? rowId(at) : undefined}
            onChange={(e) => {
              setQuery(e.target.value)
              setPick(0)
            }}
            onKeyDown={keys}
          />
        </label>
        {rows.length === 0 && (
          <p className="v2-palette-none" role="status">
            {t("v2.palette.none")}
          </p>
        )}
        {shownItems.length > 0 && (
          <div className="v2-palette-list" ref={list} id={`${ids}-list`} role="listbox" aria-label={t("v2.palette.open")} style={{ "--rows": Math.min(rows.length, PALETTE_ROWS) } as CSSProperties}>
            {shownItems.map((item, i) => {
              const head = i === 0 || shownItems[i - 1]?.group !== item.group ? GROUP_WORDS[item.group]() : null
              return (
                <div key={item.key} className="v2-palette-block">
                  {head && (
                    <p className="v2-palette-head">
                      {head}
                      {item.group === "needs" && (
                        <span key={needs} className="v2-palette-count num">
                          {needs}
                        </span>
                      )}
                    </p>
                  )}
                  {row(item, i)}
                </div>
              )
            })}
          </div>
        )}
        {search && (
          <div className="v2-palette-foot" id={`${ids}-foot`} role="listbox" aria-label={t("v2.palette.actions")}>
            {row(search, rows.length - 1)}
          </div>
        )}
        {last && <HeldBar key={last.id} held={last} more={own.length - 1} undo={undo} />}
      </div>
    </div>
  )
}

function HeldBar({ held, more, undo }: { held: Held; more: number; undo: () => void }) {
  const [left] = useState(() => Math.max(0, held.until - Date.now()))
  return (
    <div className="v2-palette-held" role="status">
      <Icon name="check" size={14} />
      <span className="v2-grow v2-palette-held-label">{t("v2.palette.held", { answer: held.label })}</span>
      {more > 0 && <span className="v2-palette-note num">+{more}</span>}
      <button type="button" className="v2-palette-undo" onClick={undo}>
        {t("v2.palette.undo")}
      </button>
      <span className="v2-palette-held-line" style={{ animationDuration: `${held.ms}ms`, animationDelay: `${left - held.ms}ms` }} aria-hidden="true" />
    </div>
  )
}
