import "~/i18n/en/v2"
import "~/i18n/en/shell-view"
import { type CSSProperties, useEffect, useRef, useState } from "react"

import { draftedWith } from "~/chat/drafted"
import { useRestored } from "~/chat/drafts"
import { t } from "~/i18n/i18n"
import { Avatar, cx } from "~/kit/bits"
import { haptic } from "~/kit/haptic"
import { UNDO_HOLD_MS } from "~/kit/hold"
import { Icon } from "~/kit/icons"
import { showMenu } from "~/kit/menu-open"
import { ago } from "~/kit/time"
import { EndsShown } from "~/kit/title"
import { memberOf, type Channel, type Direct, type Person, type TheirDirect } from "~/model"
import { sameWhere, useAct, useApp, useGo, useNav, useGoToType, useOpenToType } from "~/nav"
import { between, nickname, onePerPerson, seatRoot, shown } from "~/names"
import { personGo } from "~/person-go"
import { AccessSlider, accessOf, accessWord, stateFor, stateOf, writeAccess, type AccessState } from "~/v2/access"
import { heldKey, hold, undoHeld, useHeld } from "~/v2/held"
import { roomNews, roomsWithNews } from "~/v2/parts"

const PRESENCE_RANK = { online: 0, away: 1, offline: 2 } as const

export function humansOf(channel: Pick<Channel, "people">): Person[] {
  return onePerPerson(channel.people.filter((p) => p.kind === "human" && !p.left)).sort(
    (a, b) => Number(!!b.you) - Number(!!a.you) || PRESENCE_RANK[a.presence ?? "offline"] - PRESENCE_RANK[b.presence ?? "offline"] || shown(a).localeCompare(shown(b))
  )
}

export const showsPeople = (channel: Pick<Channel, "people" | "youOwn">): boolean => !!channel.youOwn || humansOf(channel).some((p) => !p.you)

export function earlierOf(channel: Pick<Channel, "directs" | "people">, listed: ReadonlySet<string>, drafted: readonly string[]): Direct[] {
  const onlyDrafted = drafted.filter((name) => !channel.directs.some((d) => d.with === name)).map((name) => ({ with: name, unread: 0, last: 0 }))
  return [...channel.directs, ...onlyDrafted].filter((d) => !listed.has(d.with)).sort((a, b) => b.unread - a.unread)
}

export function presenceWord(p: Pick<Person, "presence" | "lastSeen">): string {
  if (p.presence === "offline") return t("shell.sidebar.offline.ago", { ago: ago(p.lastSeen) })
  return p.presence === "away" ? t("shell.sidebar.away") : t("shell.sidebar.online")
}

const holdStyle = { "--hold": `${UNDO_HOLD_MS}ms` } as CSSProperties

const removeKey = (code: string, name: string): string => heldKey(code, `remove:${name}`)

export const canManage = (channel: Pick<Channel, "youOwn">, p: Pick<Person, "you" | "owner" | "kind" | "left">): boolean => !!channel.youOwn && !p.you && !p.owner && p.kind === "human" && !p.left

function useRecent(): { recent: ReadonlyMap<string, AccessState>; keep: (name: string, was: AccessState) => void; drop: (name: string) => void } {
  const [recent, setRecent] = useState<ReadonlyMap<string, AccessState>>(new Map())
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  useEffect(() => {
    const all = timers.current
    return () => all.forEach(clearTimeout)
  }, [])
  const drop = (name: string) => {
    clearTimeout(timers.current.get(name))
    timers.current.delete(name)
    setRecent((was) => {
      const next = new Map(was)
      next.delete(name)
      return next
    })
  }
  const keep = (name: string, was: AccessState) => {
    clearTimeout(timers.current.get(name))
    setRecent((now) => (now.has(name) ? now : new Map(now).set(name, was)))
    timers.current.set(
      name,
      setTimeout(() => drop(name), UNDO_HOLD_MS)
    )
  }
  return { recent, keep, drop }
}

export function PeopleSection({ channel, listed, onPick }: { channel: Channel; listed: ReadonlySet<string>; onPick: (then: () => void) => void }) {
  const go = useGo()
  const open = useOpenToType()
  const { app } = useApp()
  const [openEarlier, setOpenEarlier] = useState(false)
  const [openOthers, setOpenOthers] = useState(false)
  const [tools, setTools] = useState<string | null>(null)
  const { recent, keep, drop } = useRecent()
  const held = new Set(useHeld().map((h) => h.id))
  const writes = (name: string) => ({
    setReadOnly: (on: boolean) => app.actions.setReadOnly(channel.code, name, on),
    setPowers: (powers: Parameters<typeof app.actions.setPowers>[2]) => app.actions.setPowers(channel.code, name, powers),
  })
  const setAccess = (p: Person, level: Parameters<typeof stateFor>[0]) => {
    const was = stateOf(p)
    writeAccess(was, stateFor(level, was), writes(p.name))
    keep(p.name, recent.get(p.name) ?? was)
  }
  const undoAccess = (p: Person) => {
    const was = recent.get(p.name)
    if (!was) return
    writeAccess(stateOf(p), was, writes(p.name))
    drop(p.name)
    haptic("levelChange")
  }
  const remove = (p: Person) => {
    setTools(null)
    haptic("generic")
    hold(removeKey(channel.code, p.name), shown(p), () => app.actions.removeMember(channel.code, p.name))
  }
  useRestored()
  const humans = humansOf(channel)
  const earlier = earlierOf(channel, new Set([...listed, ...humans.map((p) => seatRoot(channel, p.name))]), draftedWith(channel.code))
  const rooms = roomsWithNews(channel)
  const earlierNews = earlier.reduce((n, d) => n + d.unread, 0) + rooms.reduce((n, r) => n + roomNews(r), 0)
  const others = humans.filter((p) => !p.you)
  if (!others.length && !channel.youOwn && !earlier.length && !rooms.length && !channel.theirs.length) return null
  return (
    <section className="v2-rail-section">
      <div className="v2-rail-head">
        <h2>{t("shell.sidebar.people")}</h2>
        {channel.youOwn && (
          <button
            type="button"
            className="v2-rail-act is-icon"
            aria-label={t("shell.sidebar.invite.people")}
            title={t("shell.sidebar.invite.people")}
            onClick={() => onPick(() => go({ to: "modal", modal: { kind: "invite" } }))}
          >
            <Icon name="plus" size={12} />
          </button>
        )}
      </div>
      <div className="v2-rail-list">
        {humans.map((p) => (
          <PersonRow
            key={p.name}
            channel={channel}
            person={p}
            onPick={onPick}
            manage={
              canManage(channel, p)
                ? {
                    open: tools === p.name,
                    toggle: () => setTools((was) => (was === p.name ? null : p.name)),
                    undoable: recent.has(p.name),
                    removing: held.has(removeKey(channel.code, p.name)),
                    setAccess: (level) => setAccess(p, level),
                    undoAccess: () => undoAccess(p),
                    remove: () => remove(p),
                    undoRemove: () => {
                      if (undoHeld(removeKey(channel.code, p.name))) haptic("levelChange")
                    },
                  }
                : null
            }
          />
        ))}
      </div>
      {earlier.length + rooms.length > 0 && (
        <>
          <button type="button" className="v2-rail-more" aria-expanded={openEarlier} onClick={() => setOpenEarlier((was) => !was)}>
            <span>{t("v2.people.earlier", { count: earlier.length + rooms.length })}</span>
            {!openEarlier && earlierNews > 0 ? <span className="v2-rail-count num is-needs">{earlierNews}</span> : <Icon name={openEarlier ? "down" : "chevron"} size={11} />}
          </button>
          {openEarlier && (
            <div className="v2-rail-list">
              {rooms.map((r) => (
                <button key={r.id} type="button" className="v2-rail-row is-off" onClick={() => onPick(() => open(channel.code, { kind: "room", room: r.id }))}>
                  <span className="v2-rail-text">
                    <EndsShown className="v2-rail-name" value={`#${r.name}`} />
                  </span>
                  <span className={cx("v2-rail-count num", r.mentions > 0 && "is-needs")}>{roomNews(r)}</span>
                </button>
              ))}
              {earlier.map((d) => (
                <EarlierRow key={d.with} channel={channel} direct={d} onPick={onPick} />
              ))}
            </div>
          )}
        </>
      )}
      {channel.theirs.length > 0 && (
        <div role="group" aria-label={t("shell.sidebar.others")}>
          <button type="button" className="v2-rail-more" aria-expanded={openOthers} onClick={() => setOpenOthers((was) => !was)}>
            <span>{t("v2.people.others", { count: channel.theirs.length })}</span>
            <Icon name={openOthers ? "down" : "chevron"} size={11} />
          </button>
          <div className="v2-rail-list">
            {channel.theirs.map((pair) => (
              <OthersRow key={pair.between.join("&")} channel={channel} pair={pair} listed={openOthers} onPick={onPick} />
            ))}
          </div>
        </div>
      )}
    </section>
  )
}

interface Manage {
  open: boolean
  toggle: () => void
  undoable: boolean
  removing: boolean
  setAccess: (level: Parameters<typeof stateFor>[0]) => void
  undoAccess: () => void
  remove: () => void
  undoRemove: () => void
}

function PersonRow({ channel, person, onPick, manage }: { channel: Channel; person: Person; onPick: (then: () => void) => void; manage: Manage | null }) {
  const go = useGo()
  const goToType = useGoToType()
  const nav = useNav()
  const { actions } = useAct()
  const target = personGo(channel, person.name)
  const where = target.to === "where" ? target.where : null
  const current = !!where && nav.tab === "chat" && sameWhere(nav.where, where)
  const unread = where?.kind === "dm" ? (channel.directs.find((d) => d.with === where.with)?.unread ?? 0) : 0
  const plain = !!person.you || person.presence === "online"
  const row = (
    <button
      type="button"
      className={cx("v2-rail-row", plain && "is-plain", current && "is-current", person.presence === "offline" && "is-off")}
      aria-current={current ? "page" : undefined}
      title={person.you ? t("shell.sidebar.your.profile") : undefined}
      onClick={() => onPick(() => goToType(channel.code, target))}
      onContextMenu={(e) =>
        showMenu(e, shown(person), (x) => [
          unread > 0 && where ? [{ label: t("shell.sidebar.mark.read"), run: () => actions.markRead(channel.code, where) }] : [],
          x.personItems({ channel, go }, person),
        ])
      }
    >
      <Avatar person={person} size="sm" pip />
      <span className="v2-rail-text">
        <span className="v2-rail-name">{shown(person)}</span>
        <span className={plain ? "sr" : "v2-rail-meta"}>{person.you ? t("shell.sidebar.you") : presenceWord(person)}</span>
      </span>
      {unread > 0 && <span className="v2-rail-count num is-needs">{unread}</span>}
    </button>
  )
  if (!manage) return row
  const access = accessOf(person)
  if (manage.removing)
    return (
      <div className="v2-person has-chip is-removing" style={holdStyle}>
        <div className="v2-rail-row is-static">
          <Avatar person={person} size="sm" />
          <span className="v2-rail-text">
            <span className="v2-rail-name">{shown(person)}</span>
            <span className="v2-rail-meta">{t("v2.people.removed")}</span>
          </span>
        </div>
        <button type="button" className="v2-rail-act v2-person-chip" onClick={manage.undoRemove}>
          {t("v2.people.undo")}
        </button>
        <span className="v2-person-drain" aria-hidden="true" />
      </div>
    )
  return (
    <div className={cx("v2-person", manage.open && "is-open", (access !== "member" || manage.open || manage.undoable) && "has-chip")} style={manage.undoable ? holdStyle : undefined}>
      {row}
      {manage.undoable ? (
        <button type="button" className="v2-rail-act v2-person-chip" onClick={manage.undoAccess}>
          {t("v2.people.undo")}
        </button>
      ) : (
        <button type="button" className={cx("v2-rail-act v2-person-chip", `is-${access}`)} aria-expanded={manage.open} onClick={manage.toggle}>
          {accessWord(access)}
        </button>
      )}
      {manage.undoable && <span key={access} className="v2-person-drain" aria-hidden="true" />}
      {manage.open && (
        <div className="v2-person-tools">
          <AccessSlider name={shown(person)} value={access} onPick={manage.setAccess} />
          <div className="v2-person-acts">
            <button type="button" className="v2-rail-act" onClick={() => onPick(() => go({ to: "modal", modal: { kind: "person", name: person.name } }))}>
              {t("v2.people.profile")}
            </button>
            <button type="button" className="v2-rail-act is-danger" onClick={manage.remove}>
              {t("v2.people.remove")}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

function EarlierRow({ channel, direct, onPick }: { channel: Channel; direct: Direct; onPick: (then: () => void) => void }) {
  const go = useGo()
  const open = useOpenToType()
  const nav = useNav()
  const { actions } = useAct()
  const where = { kind: "dm", with: direct.with } as const
  const current = nav.tab === "chat" && sameWhere(nav.where, where)
  const who = memberOf(channel, direct.with)
  const name = nickname(channel, direct.with)
  return (
    <button
      type="button"
      className={cx("v2-rail-row", current && "is-current", "is-off")}
      aria-current={current ? "page" : undefined}
      onClick={() => onPick(() => open(channel.code, where))}
      onContextMenu={(e) => showMenu(e, name, (x) => x.directGroups({ channel, go }, actions, direct, who))}
    >
      <Avatar person={who} size="sm" />
      <span className="v2-rail-text">
        <span className="v2-rail-name">{name}</span>
        {who?.left && <span className="v2-rail-meta">{t("shell.sidebar.left.channel")}</span>}
      </span>
      {direct.unread > 0 && <span className="v2-rail-count num is-needs">{direct.unread}</span>}
    </button>
  )
}

function OthersRow({ channel, pair, listed, onPick }: { channel: Channel; pair: TheirDirect; listed: boolean; onPick: (then: () => void) => void }) {
  const go = useGo()
  const nav = useNav()
  const where = { kind: "theirs", between: pair.between } as const
  const current = nav.tab === "chat" && sameWhere(nav.where, where)
  if (!listed && !current) return null
  return (
    <button type="button" className={cx("v2-rail-row is-pair", current && "is-current", "is-off")} aria-current={current ? "page" : undefined} onClick={() => onPick(() => go({ to: "where", where }))}>
      <span className="v2-rail-pair">
        <Avatar person={memberOf(channel, pair.between[0])} size="sm" />
        <Avatar person={memberOf(channel, pair.between[1])} size="sm" />
      </span>
      <span className="v2-rail-text">
        <EndsShown className="v2-rail-name" value={between(channel, pair.between)} />
      </span>
    </button>
  )
}

export function githubOf(channel: Pick<Channel, "repos" | "prs" | "issues">): { prs: number; red: boolean; line: string } | null {
  if (!channel.repos.length && !channel.prs?.length && !channel.issues?.length) return null
  const prs = channel.prs?.filter((p) => p.state === "open" || p.state === "draft") ?? []
  const red = prs.some((p) => p.checks === "fail" || !!p.ticks?.failed.length)
  const issues = channel.issues?.filter((i) => i.state === "open").length ?? 0
  return { prs: prs.length, red, line: red ? t("shell.channel.github.red") : t("shell.channel.github.open", { prs: prs.length, issues }) }
}

export function GithubRow({ channel, onPick }: { channel: Channel; onPick: (then: () => void) => void }) {
  const go = useGo()
  const nav = useNav()
  const github = githubOf(channel)
  if (!github) return null
  const { prs, red, line } = github
  return (
    <button
      type="button"
      className={cx("v2-rail-row v2-rail-needs v2-rail-gh", nav.tab === "github" && "is-current")}
      title={line}
      aria-label={`${t("shell.channel.github")}${prs > 0 ? ` ${prs}` : ""}: ${line}`}
      onClick={() => onPick(() => go({ to: "tab", tab: "github" }))}
    >
      <span className="v2-rail-name">{t("shell.channel.github")}</span> {prs > 0 && <span className={cx("v2-rail-count num", red && "is-needs")}>{prs}</span>}
    </button>
  )
}
