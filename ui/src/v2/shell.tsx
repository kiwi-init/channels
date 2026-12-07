import "~/i18n/en/v2"
import "~/styles/v2.css"

import { Suspense, useMemo, useState } from "react"

import { Conversation } from "~/chat/conversation"
import { cx } from "~/kit/bits"
import { Boundary } from "~/kit/boundary"
import { Icon } from "~/kit/icons"
import { ago } from "~/kit/time"
import type { Channel, Task } from "~/model"
import { useApp, useGo, useNav, useOpenToType } from "~/nav"
import { Shown, shown } from "~/names"
import { t } from "~/i18n/i18n"
import { coordinatorOf, mainChatKeeps, projectCards, stateOf, threadsOf, type ThreadState } from "~/v2/parts"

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
      <button type="button" className="v2-brand" onClick={() => go({ to: "home" })}>
        {t("v2.brand")}
      </button>
      <nav className="v2-list" aria-label={t("v2.projects")}>
        {cards.map((card) => (
          <button key={card.code} type="button" className={cx("v2-row", here === card.code && "is-on")} onClick={() => go({ to: "channel", code: card.code })}>
            <span className="v2-grow">{card.title}</span>
            {card.needsYou > 0 && <span className="v2-dot is-needs" title={t("v2.project.needs", { count: card.needsYou })} />}
          </button>
        ))}
      </nav>
      <div className="v2-side-foot">
        <button type="button" className="v2-row" onClick={() => go({ to: "dialog", dialog: "new-channel" })}>
          <Icon name="plus" size={14} />
          <span>{t("v2.new.project")}</span>
        </button>
        <button type="button" className="v2-row" onClick={() => go({ to: "settings" })}>
          <Icon name="gear" size={14} />
          <span>{t("v2.settings")}</span>
        </button>
      </div>
    </aside>
  )
}

function Home() {
  const { app } = useApp()
  const go = useGo()
  const cards = projectCards(app.channels, app.home)
  return (
    <div className="v2-page v2-home">
      <header className="v2-home-head">
        <h1>{t("v2.projects")}</h1>
        <button type="button" className="v2-link" onClick={() => go({ to: "dialog", dialog: "new-channel" })}>
          {t("v2.new.project")}
        </button>
      </header>
      {cards.length === 0 ? (
        <p className="v2-none">{t("v2.projects.empty")}</p>
      ) : (
        <ul className="v2-projects">
          {cards.map((card) => (
            <li key={card.code}>
              <button type="button" className="v2-project-row" onClick={() => go({ to: "channel", code: card.code })}>
                <span className="v2-project-name">{card.title}</span>
                <span className="v2-project-note">
                  {card.needsYou > 0 ? <span className="is-needs">{t("v2.project.needs", { count: card.needsYou })}</span> : <span className="num">{ago(card.last)}</span>}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function ProjectPage({ channel }: { channel: Channel }) {
  const coordinator = coordinatorOf(channel)
  const keep = useMemo(() => mainChatKeeps({ lead: channel.lead, people: channel.people }), [channel.lead, channel.people])
  return (
    <div className="v2-page v2-project">
      <section className="v2-center">
        <header className="v2-head">
          <h1>{channel.title}</h1>
          {channel.goal && <p>{channel.goal}</p>}
        </header>
        <div className="v2-chat">
          <Suspense fallback={null}>
            <Conversation channel={channel} jump={null} keep={keep} placeholder={coordinator ? t("v2.message.coordinator", { name: shown(coordinator) }) : undefined} />
          </Suspense>
        </div>
      </section>
      <aside className="v2-rail" aria-label={t("v2.threads")}>
        <ThreadList channel={channel} />
      </aside>
    </div>
  )
}

function ThreadList({ channel }: { channel: Channel }) {
  const [showDone, setShowDone] = useState(false)
  const { open, done } = threadsOf(channel)
  return (
    <section>
      <h2 className="v2-label">{t("v2.threads")}</h2>
      {open.length === 0 && <p className="v2-none">{t("v2.threads.none")}</p>}
      <ul className="v2-list">
        {open.map((task) => (
          <ThreadRow key={task.id} channel={channel} task={task} />
        ))}
        {showDone && done.map((task) => <ThreadRow key={task.id} channel={channel} task={task} />)}
      </ul>
      {done.length > 0 && (
        <button type="button" className="v2-link v2-more" aria-expanded={showDone} onClick={() => setShowDone(!showDone)}>
          {t("v2.threads.done", { count: done.length })}
        </button>
      )}
    </section>
  )
}

function ThreadRow({ channel, task }: { channel: Channel; task: Task }) {
  const open = useOpenToType()
  const state = stateOf(task)
  return (
    <li>
      <button type="button" className={cx("v2-row", "v2-thread", `is-${state}`)} title={STATE_WORDS[state]()} onClick={() => open(channel.code, { kind: "task", task: task.id })}>
        <span className="v2-grow">
          <Shown value={task.title} />
        </span>
        {state === "needs" && <span className="v2-dot is-needs" />}
        {state === "working" && <span className="v2-dot is-working" />}
      </button>
    </li>
  )
}

function ThreadPage({ channel, task }: { channel: Channel; task: Task }) {
  const nav = useNav()
  const open = useOpenToType()
  const state = stateOf(task)
  const owner = task.owner ? channel.people.find((p) => p.name === task.owner) : undefined
  const steps = task.steps ?? []
  return (
    <div className={cx("v2-page", "v2-project", !steps.length && "is-single")}>
      <section className="v2-center">
        <header className="v2-head">
          <button type="button" className="v2-link v2-back" onClick={() => open(channel.code, GENERAL)}>
            {channel.title}
          </button>
          <h1>
            <Shown value={task.title} />
          </h1>
          <p>{[STATE_WORDS[state](), owner && shown(owner)].filter(Boolean).join(" · ")}</p>
        </header>
        <div className="v2-chat">
          <Suspense fallback={null}>
            <Conversation key={`${nav.visit}`} channel={channel} jump={null} placeholder={owner ? t("v2.message.agent", { name: shown(owner) }) : undefined} />
          </Suspense>
        </div>
      </section>
      {steps.length > 0 && (
        <aside className="v2-rail" aria-label={t("v2.thread.checklist")}>
          <h2 className="v2-label">{t("v2.thread.checklist")}</h2>
          <ol className="v2-steps">
            {steps.map((s) => (
              <li key={s.id} className={`is-${s.state}`}>
                <Shown value={s.words} />
              </li>
            ))}
          </ol>
        </aside>
      )}
    </div>
  )
}
