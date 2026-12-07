import "~/i18n/en/v2"
import "~/styles/v2.css"

import { Suspense, useState } from "react"

import { Conversation } from "~/chat/conversation"
import { Avatar, cx } from "~/kit/bits"
import { Boundary } from "~/kit/boundary"
import { Icon } from "~/kit/icons"
import { ago } from "~/kit/time"
import type { Channel, Person, Task } from "~/model"
import { useApp, useGo, useNav, useOpenToType } from "~/nav"
import { nickname, Shown, shown } from "~/names"
import { t } from "~/i18n/i18n"
import { agentsOf, coordinatorOf, openDecisions, projectCards, stateOf, threadsOf, type ThreadState } from "~/v2/parts"

const GENERAL = { kind: "room", room: "general" } as const

const STATE_WORDS: Record<ThreadState, () => string> = {
  needs: () => t("v2.state.needs"),
  working: () => t("v2.state.working"),
  review: () => t("v2.state.review"),
  todo: () => t("v2.state.todo"),
  done: () => t("v2.state.done"),
}

export function V2Shell() {
  const { app, nav } = useApp()
  const channel = app.channel
  const thread = channel && nav.where.kind === "task" ? channel.tasks.find((k) => k.id === (nav.where as { task: number }).task) : undefined
  return (
    <div className="v2">
      <Side />
      <main className="v2-main">
        <Boundary resetKey={`${channel?.code ?? "home"}\n${thread?.id ?? ""}`}>
          {!channel ? <Home /> : thread ? <ThreadPage channel={channel} task={thread} /> : <ProjectPage channel={channel} />}
        </Boundary>
      </main>
    </div>
  )
}

function Side() {
  const { app } = useApp()
  const go = useGo()
  const cards = projectCards(app.channels, app.home)
  const here = app.channel?.code
  return (
    <aside className="v2-side">
      <div className="v2-brand">{t("v2.brand")}</div>
      <button type="button" className="v2-new" onClick={() => go({ to: "dialog", dialog: "new-channel" })}>
        <Icon name="plus" size={16} />
        {t("v2.new.project")}
      </button>
      <nav className="v2-nav" aria-label={t("v2.projects")}>
        <button type="button" className={cx("v2-nav-row", !here && "is-on")} onClick={() => go({ to: "home" })}>
          <Icon name="folder" size={16} />
          <span>{t("v2.projects")}</span>
        </button>
      </nav>
      <p className="v2-side-head">{t("v2.recents")}</p>
      <ul className="v2-side-list">
        {cards.map((card) => (
          <li key={card.code}>
            <button type="button" className={cx("v2-nav-row", here === card.code && "is-on")} onClick={() => go({ to: "channel", code: card.code })}>
              <span className="v2-side-title">{card.title}</span>
              {card.needsYou > 0 && <span className="v2-badge is-needs">{card.needsYou}</span>}
            </button>
          </li>
        ))}
      </ul>
      <button type="button" className="v2-nav-row v2-side-foot" onClick={() => go({ to: "settings" })}>
        <Icon name="gear" size={16} />
        <span>{t("v2.settings")}</span>
      </button>
    </aside>
  )
}

function Home() {
  const { app } = useApp()
  const go = useGo()
  const cards = projectCards(app.channels, app.home)
  return (
    <div className="v2-home">
      <header className="v2-home-head">
        <div>
          <h1>{t("v2.projects")}</h1>
          <p className="v2-quiet">{t("v2.projects.sub")}</p>
        </div>
        <button type="button" className="btn is-primary" onClick={() => go({ to: "dialog", dialog: "new-channel" })}>
          <Icon name="plus" size={16} />
          {t("v2.new.project")}
        </button>
      </header>
      {cards.length === 0 ? (
        <p className="v2-empty">{t("v2.projects.empty")}</p>
      ) : (
        <ul className="v2-grid">
          {cards.map((card) => (
            <li key={card.code}>
              <button type="button" className="v2-card" onClick={() => go({ to: "channel", code: card.code })}>
                <span className="v2-card-title">{card.title}</span>
                <span className="v2-quiet">{card.coordinator ? t("v2.project.coordinator", { name: card.coordinator }) : t("v2.project.no.coordinator")}</span>
                <span className="v2-card-foot">
                  {card.needsYou > 0 && <span className="v2-pill is-needs">{t("v2.project.needs", { count: card.needsYou })}</span>}
                  {card.working > 0 && <span className="v2-pill is-working">{t("v2.project.working", { count: card.working })}</span>}
                  <span className="v2-quiet num">{t("v2.project.updated", { ago: ago(card.last) })}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function Crumbs({ channel, task }: { channel: Channel; task?: Task }) {
  const go = useGo()
  const open = useOpenToType()
  return (
    <nav className="v2-crumbs" aria-label={t("v2.crumbs")}>
      <button type="button" onClick={() => go({ to: "home" })}>
        {t("v2.projects")}
      </button>
      <Icon name="chevron" size={12} />
      {task ? (
        <>
          <button type="button" onClick={() => open(channel.code, GENERAL)}>
            {channel.title}
          </button>
          <Icon name="chevron" size={12} />
          <span className="num">T{task.id}</span>
        </>
      ) : (
        <span>{channel.title}</span>
      )}
    </nav>
  )
}

function ProjectPage({ channel }: { channel: Channel }) {
  const coordinator = coordinatorOf(channel)
  return (
    <div className="v2-project">
      <section className="v2-center">
        <Crumbs channel={channel} />
        <header className="v2-head">
          <h1>{channel.title}</h1>
          <p className="v2-who">
            {coordinator ? (
              <>
                <Avatar person={coordinator} size="sm" pip />
                <span>{t("v2.project.coordinator", { name: shown(coordinator) })}</span>
              </>
            ) : (
              <span className="v2-quiet">{t("v2.project.no.coordinator")}</span>
            )}
          </p>
        </header>
        <div className="v2-chat">
          <Suspense fallback={null}>
            <Conversation channel={channel} jump={null} placeholder={coordinator ? t("v2.message.coordinator", { name: shown(coordinator) }) : undefined} />
          </Suspense>
        </div>
      </section>
      <aside className="v2-rail" aria-label={channel.title}>
        <ThreadList channel={channel} />
        <Decisions channel={channel} />
        <Instructions channel={channel} />
        <Agents channel={channel} />
      </aside>
    </div>
  )
}

function Decisions({ channel, task }: { channel: Channel; task?: number }) {
  const open = useOpenToType()
  const asks = openDecisions(channel.asks).filter((a) => task === undefined || a.task === task || a.holds.includes(task))
  if (!asks.length) return null
  return (
    <section className="v2-box is-needs">
      <h2>
        {t("v2.decisions")}
        <span className="v2-badge is-needs">{asks.length}</span>
      </h2>
      <ul className="v2-decisions">
        {asks.map((ask) => {
          const from = channel.people.find((p) => p.name === ask.from)
          const where = ask.task !== undefined ? ({ kind: "task", task: ask.task } as const) : GENERAL
          return (
            <li key={ask.id}>
              <button type="button" className="v2-decision" onClick={() => open(channel.code, where)}>
                <span className="v2-decision-text">
                  <Shown value={ask.text} />
                </span>
                <span className="v2-thread-who">
                  {from && <Avatar person={from} size="sm" />}
                  <span>{nickname(channel, ask.from)}</span>
                  <span className="v2-quiet num">{t("v2.decision.options", { count: ask.options.length })}</span>
                </span>
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

function ThreadList({ channel }: { channel: Channel }) {
  const [showDone, setShowDone] = useState(false)
  const { open, done } = threadsOf(channel)
  return (
    <section className="v2-box">
      <h2>
        {t("v2.threads")}
        <span className="v2-quiet num">{open.length}</span>
      </h2>
      {open.length === 0 && <p className="v2-quiet">{t("v2.threads.none")}</p>}
      <ul className="v2-threads">
        {open.map((task) => (
          <ThreadCard key={task.id} channel={channel} task={task} />
        ))}
        {showDone && done.map((task) => <ThreadCard key={task.id} channel={channel} task={task} />)}
      </ul>
      {done.length > 0 && (
        <button type="button" className="v2-more" aria-expanded={showDone} onClick={() => setShowDone(!showDone)}>
          <Icon name={showDone ? "down" : "chevron"} size={12} />
          {t("v2.threads.done", { count: done.length })}
        </button>
      )}
    </section>
  )
}

function ThreadCard({ channel, task }: { channel: Channel; task: Task }) {
  const open = useOpenToType()
  const state = stateOf(task)
  const owner = task.owner ? channel.people.find((p) => p.name === task.owner) : undefined
  return (
    <li>
      <button type="button" className={cx("v2-thread", `is-${state}`)} onClick={() => open(channel.code, { kind: "task", task: task.id })}>
        <span className="v2-thread-top">
          <span className={cx("v2-pill", `is-${state}`)}>{STATE_WORDS[state]()}</span>
          {(task.mentions ?? 0) > 0 && <span className="v2-badge">{task.mentions}</span>}
        </span>
        <span className="v2-thread-title">
          <Shown value={task.title} />
        </span>
        {owner && (
          <span className="v2-thread-who">
            <Avatar person={owner} size="sm" />
            <span>{shown(owner)}</span>
            {owner.model && <span className="v2-quiet num">{owner.model}</span>}
          </span>
        )}
      </button>
    </li>
  )
}

function Instructions({ channel }: { channel: Channel }) {
  const lines = [channel.goal, ...(channel.facts ?? []).map((f) => `${f.key}: ${f.value}`)].filter((l): l is string => !!l)
  return (
    <section className="v2-box">
      <h2>{t("v2.instructions")}</h2>
      {lines.length ? (
        <ul className="v2-lines">
          {lines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      ) : (
        <p className="v2-quiet">{t("v2.instructions.none")}</p>
      )}
    </section>
  )
}

function Agents({ channel }: { channel: Channel }) {
  const agents = agentsOf(channel)
  return (
    <section className="v2-box">
      <h2>{t("v2.agents")}</h2>
      {agents.length === 0 && <p className="v2-quiet">{t("v2.agents.none")}</p>}
      <ul className="v2-agents">
        {agents.map((p) => (
          <AgentRow key={p.name} person={p} />
        ))}
      </ul>
    </section>
  )
}

function AgentRow({ person }: { person: Person }) {
  return (
    <li className="v2-agent">
      <Avatar person={person} size="sm" pip />
      <span className="v2-agent-name">{shown(person)}</span>
      <span className="v2-quiet num">{[person.harness, person.model].filter(Boolean).join(" · ")}</span>
    </li>
  )
}

function ThreadPage({ channel, task }: { channel: Channel; task: Task }) {
  const nav = useNav()
  const state = stateOf(task)
  const owner = task.owner ? channel.people.find((p) => p.name === task.owner) : undefined
  const steps = task.steps ?? []
  return (
    <div className="v2-project">
      <section className="v2-center">
        <Crumbs channel={channel} task={task} />
        <header className="v2-head">
          <h1>
            <Shown value={task.title} />
          </h1>
          <p className="v2-who">
            <span className={cx("v2-pill", `is-${state}`)}>{STATE_WORDS[state]()}</span>
            {owner && (
              <>
                <Avatar person={owner} size="sm" pip />
                <span>{shown(owner)}</span>
              </>
            )}
            {task.pr && <span className="v2-quiet num">PR #{task.pr.number}</span>}
          </p>
        </header>
        <div className="v2-chat">
          <Suspense fallback={null}>
            <Conversation key={`${nav.visit}`} channel={channel} jump={null} placeholder={owner ? t("v2.message.agent", { name: shown(owner) }) : undefined} />
          </Suspense>
        </div>
      </section>
      <aside className="v2-rail" aria-label={t("v2.thread.about")}>
        <Decisions channel={channel} task={task.id} />
        <section className="v2-box">
          <h2>{t("v2.thread.checklist")}</h2>
          {steps.length ? (
            <ol className="v2-steps">
              {steps.map((s) => (
                <li key={s.id} className={`is-${s.state}`}>
                  <span className="v2-step-mark" aria-hidden="true">
                    {s.state === "done" ? "✓" : s.state === "current" ? "●" : "○"}
                  </span>
                  <Shown value={s.words} />
                </li>
              ))}
            </ol>
          ) : (
            <p className="v2-quiet">{t("v2.thread.checklist.none")}</p>
          )}
        </section>
        <section className="v2-box">
          <h2>{t("v2.thread.about")}</h2>
          <dl className="v2-facts">
            <dt>{t("v2.thread.started.by")}</dt>
            <dd>{nickname(channel, task.createdBy)}</dd>
            <dt>{t("v2.thread.updated")}</dt>
            <dd className="num">{ago(task.updatedAt)}</dd>
            {task.reviewer && (
              <>
                <dt>{t("v2.thread.reviewer")}</dt>
                <dd>{nickname(channel, task.reviewer)}</dd>
              </>
            )}
          </dl>
        </section>
      </aside>
    </div>
  )
}
