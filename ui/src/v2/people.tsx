import { useState } from "react"

import { t } from "~/i18n/i18n"
import { Avatar, cx } from "~/kit/bits"
import { Icon } from "~/kit/icons"
import { showMenu } from "~/kit/menu-open"
import { ago } from "~/kit/time"
import { memberOf, type Channel, type Direct, type Person } from "~/model"
import { sameWhere, useAct, useGo, useNav } from "~/nav"
import { nickname, onePerPerson, seatRoot, shown } from "~/names"
import { personGo } from "~/person-go"

const PRESENCE_RANK = { online: 0, away: 1, offline: 2 } as const

export function humansOf(channel: Pick<Channel, "people">): Person[] {
  return onePerPerson(channel.people.filter((p) => p.kind === "human" && !p.left)).sort(
    (a, b) => Number(!!b.you) - Number(!!a.you) || PRESENCE_RANK[a.presence ?? "offline"] - PRESENCE_RANK[b.presence ?? "offline"] || shown(a).localeCompare(shown(b))
  )
}

export function earlierOf(channel: Pick<Channel, "directs" | "people">, listed: ReadonlySet<string>): Direct[] {
  return channel.directs.filter((d) => !listed.has(d.with)).sort((a, b) => b.unread - a.unread)
}

export function presenceWord(p: Pick<Person, "presence" | "lastSeen">): string {
  if (p.presence === "offline") return t("shell.sidebar.offline.ago", { ago: ago(p.lastSeen) })
  return p.presence === "away" ? t("shell.sidebar.away") : t("shell.sidebar.online")
}

export function PeopleSection({ channel, listed, onPick }: { channel: Channel; listed: ReadonlySet<string>; onPick: (then: () => void) => void }) {
  const go = useGo()
  const [openEarlier, setOpenEarlier] = useState(false)
  const humans = humansOf(channel)
  const earlier = earlierOf(channel, new Set([...listed, ...humans.map((p) => seatRoot(channel, p.name))]))
  const earlierNews = earlier.reduce((n, d) => n + d.unread, 0)
  const others = humans.filter((p) => !p.you)
  if (!others.length && !channel.youOwn && !earlier.length) return null
  return (
    <section className="v2-rail-section">
      <div className="v2-rail-head">
        <h2>{t("shell.sidebar.people")}</h2>
        {others.length > 0 && <span className="v2-rail-count num">{others.length}</span>}
        {channel.youOwn && others.length > 0 && (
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
          <PersonRow key={p.name} channel={channel} person={p} onPick={onPick} />
        ))}
        {channel.youOwn && !others.length && (
          <button type="button" className="v2-rail-row is-add" onClick={() => onPick(() => go({ to: "modal", modal: { kind: "invite" } }))}>
            <span className="v2-rail-logo">
              <Icon name="plus" size={12} />
            </span>
            <span className="v2-rail-name">{t("shell.sidebar.invite.people")}</span>
          </button>
        )}
      </div>
      {earlier.length > 0 && (
        <>
          <button type="button" className="v2-rail-more" aria-expanded={openEarlier} onClick={() => setOpenEarlier((was) => !was)}>
            <span>{t("v2.people.earlier", { count: earlier.length })}</span>
            {!openEarlier && earlierNews > 0 ? <span className="v2-rail-count num is-needs">{earlierNews}</span> : <Icon name={openEarlier ? "down" : "chevron"} size={11} />}
          </button>
          {openEarlier && (
            <div className="v2-rail-list">
              {earlier.map((d) => (
                <EarlierRow key={d.with} channel={channel} direct={d} onPick={onPick} />
              ))}
            </div>
          )}
        </>
      )}
    </section>
  )
}

function PersonRow({ channel, person, onPick }: { channel: Channel; person: Person; onPick: (then: () => void) => void }) {
  const go = useGo()
  const nav = useNav()
  const { actions } = useAct()
  const target = personGo(channel, person.name)
  const where = target.to === "where" ? target.where : null
  const current = !!where && nav.tab === "chat" && sameWhere(nav.where, where)
  const unread = where?.kind === "dm" ? (channel.directs.find((d) => d.with === where.with)?.unread ?? 0) : 0
  return (
    <button
      type="button"
      className={cx("v2-rail-row", current && "is-current", person.presence === "offline" && "is-off")}
      aria-current={current ? "page" : undefined}
      title={person.you ? t("shell.sidebar.your.profile") : undefined}
      onClick={() => onPick(() => go(target))}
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
        <span className="v2-rail-meta">{person.you ? t("shell.sidebar.you") : presenceWord(person)}</span>
      </span>
      {unread > 0 && <span className="v2-rail-count num is-needs">{unread}</span>}
    </button>
  )
}

function EarlierRow({ channel, direct, onPick }: { channel: Channel; direct: Direct; onPick: (then: () => void) => void }) {
  const go = useGo()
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
      onClick={() => onPick(() => go({ to: "where", where }))}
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

export function GithubRow({ channel, onPick }: { channel: Channel; onPick: (then: () => void) => void }) {
  const go = useGo()
  const nav = useNav()
  if (!channel.repos.length && !channel.prs?.length && !channel.issues?.length) return null
  const prs = channel.prs?.filter((p) => p.state === "open" || p.state === "draft") ?? []
  const red = prs.some((p) => p.checks === "fail" || !!p.ticks?.failed.length)
  const issues = channel.issues?.filter((i) => i.state === "open").length ?? 0
  const line = red ? t("shell.channel.github.red") : t("shell.channel.github.open", { prs: prs.length, issues })
  return (
    <button
      type="button"
      className={cx("v2-rail-row v2-rail-needs v2-rail-gh", nav.tab === "github" && "is-current")}
      title={line}
      aria-label={`${t("shell.channel.github")}: ${line}`}
      onClick={() => onPick(() => go({ to: "tab", tab: "github" }))}
    >
      <span className={cx("v2-dot", red && "is-needs")} aria-hidden="true" />
      <span className="v2-rail-name">{t("shell.channel.github")}</span>
      {prs.length > 0 && <span className="v2-rail-count num">{prs.length}</span>}
    </button>
  )
}
