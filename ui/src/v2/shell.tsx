import "~/i18n/en/v2";
import "~/styles/v2.css";

import { type ReactNode, Suspense, useMemo, useState } from "react";

import { Conversation } from "~/chat/conversation";
import { Avatar, cx } from "~/kit/bits";
import { Boundary } from "~/kit/boundary";
import { Icon } from "~/kit/icons";
import { ago } from "~/kit/time";
import type { Channel, Person, Task } from "~/model";
import { useApp, useGo, useNav, useOpenToType } from "~/nav";
import { nickname, Shown, shown } from "~/names";
import { t } from "~/i18n/i18n";
import {
  agentsOf,
  coordinatorOf,
  mainChatKeeps,
  openDecisions,
  projectCards,
  stateOf,
  threadsOf,
  type ThreadState,
} from "~/v2/parts";

const GENERAL = { kind: "room", room: "general" } as const;

const STATE_WORDS: Record<ThreadState, () => string> = {
  needs: () => t("v2.state.needs"),
  working: () => t("v2.state.working"),
  review: () => t("v2.state.review"),
  todo: () => t("v2.state.todo"),
  done: () => t("v2.state.done"),
};

const SIDE_KEY = "kiwi:v2:side";

function sideWanted(): boolean {
  try {
    return localStorage.getItem(SIDE_KEY) !== "0";
  } catch {
    return true;
  }
}

export function V2Shell() {
  const { app, nav } = useApp();
  const [side, setSide] = useState(sideWanted);
  const channel = app.channel;
  const thread =
    channel && nav.where.kind === "task"
      ? channel.tasks.find((k) => k.id === (nav.where as { task: number }).task)
      : undefined;
  const toggle = () => {
    const next = !side;
    setSide(next);
    try {
      localStorage.setItem(SIDE_KEY, next ? "1" : "0");
    } catch {
      // private mode keeps the choice for this visit only
    }
  };
  return (
    <div className={cx("v2", !side && "is-side-off")}>
      {side && <Side />}
      <main className="v2-main">
        <Boundary resetKey={`${channel?.code ?? "home"}\n${thread?.id ?? ""}`}>
          {!channel ? (
            <Home onSide={toggle} />
          ) : thread ? (
            <ThreadPage channel={channel} task={thread} onSide={toggle} />
          ) : (
            <ProjectPage channel={channel} onSide={toggle} />
          )}
        </Boundary>
      </main>
    </div>
  );
}

const TINTS = 6;

function tintOf(code: string): number {
  let h = 0;
  for (const ch of code) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return (h % TINTS) + 1;
}

function Glyph({ code, title }: { code: string; title: string }) {
  return (
    <span className={`v2-glyph is-t${tintOf(code)}`} aria-hidden="true">
      {[...title.trim()][0]?.toUpperCase() ?? "#"}
    </span>
  );
}

function Side() {
  const { app } = useApp();
  const go = useGo();
  const cards = projectCards(app.channels, app.home);
  const here = app.channel?.code;
  return (
    <aside className="v2-side">
      <div className="v2-brand">
        <span className="v2-brand-mark" aria-hidden="true" />
        {t("v2.brand")}
      </div>
      <nav className="v2-nav" aria-label={t("v2.projects")}>
        <button
          type="button"
          className="v2-row"
          onClick={() => go({ to: "dialog", dialog: "new-channel" })}
        >
          <Icon name="plus" size={16} />
          <span>{t("v2.new.project")}</span>
        </button>
        <button
          type="button"
          className={cx("v2-row", !here && "is-on")}
          onClick={() => go({ to: "home" })}
        >
          <Icon name="folder" size={16} />
          <span>{t("v2.projects")}</span>
        </button>
      </nav>
      {cards.length > 0 && <p className="v2-label">{t("v2.recents")}</p>}
      <ul className="v2-list">
        {cards.map((card) => (
          <li key={card.code}>
            <button
              type="button"
              className={cx("v2-row", here === card.code && "is-on")}
              onClick={() => go({ to: "channel", code: card.code })}
            >
              <Glyph code={card.code} title={card.title} />
              <span className="v2-grow">{card.title}</span>
              {card.needsYou > 0 && (
                <span className="v2-count is-needs">{card.needsYou}</span>
              )}
              {card.needsYou === 0 && card.working > 0 && (
                <span className="v2-dot is-working" />
              )}
            </button>
          </li>
        ))}
      </ul>
      <button
        type="button"
        className="v2-row v2-side-foot"
        onClick={() => go({ to: "settings" })}
      >
        <Icon name="gear" size={16} />
        <span>{t("v2.settings")}</span>
      </button>
    </aside>
  );
}

function SideToggle({ onSide }: { onSide: () => void }) {
  return (
    <button
      type="button"
      className="v2-pill-btn is-icon"
      aria-label={t("v2.sidebar")}
      title={t("v2.sidebar")}
      onClick={onSide}
    >
      <Icon name="sidebar" size={17} />
    </button>
  );
}

function Home({ onSide }: { onSide: () => void }) {
  const { app } = useApp();
  const go = useGo();
  const cards = projectCards(app.channels, app.home);
  return (
    <div className="v2-page v2-home">
      <div className="v2-chrome">
        <div className="v2-bar">
          <SideToggle onSide={onSide} />
        </div>
        <div className="v2-bar">
          <button
            type="button"
            className="v2-pill-btn"
            onClick={() => go({ to: "dialog", dialog: "new-channel" })}
          >
            <Icon name="plus" size={17} />
            <span>{t("v2.new.project")}</span>
          </button>
        </div>
      </div>
      <div className="v2-home-body">
        <header className="v2-home-head">
          <h1>{t("v2.projects")}</h1>
          <p>{t("v2.projects.sub")}</p>
        </header>
        {cards.length === 0 ? (
          <div className="v2-empty">
            <p>{t("v2.projects.empty")}</p>
            <button
              type="button"
              className="v2-pill-btn is-solid"
              onClick={() => go({ to: "dialog", dialog: "new-channel" })}
            >
              <Icon name="plus" size={17} />
              <span>{t("v2.new.project")}</span>
            </button>
          </div>
        ) : (
          <ul className="v2-grid">
            {cards.map((card) => (
              <li key={card.code}>
                <button
                  type="button"
                  className="v2-card"
                  onClick={() => go({ to: "channel", code: card.code })}
                >
                  <span className="v2-card-top">
                    <Glyph code={card.code} title={card.title} />
                    <span
                      className="v2-card-time num"
                      title={t("v2.project.updated", { ago: ago(card.last) })}
                    >
                      {ago(card.last)}
                    </span>
                  </span>
                  <span className="v2-card-title">{card.title}</span>
                  <span className="v2-card-sub">
                    {card.coordinator
                      ? t("v2.project.coordinator", { name: card.coordinator })
                      : t("v2.project.no.coordinator")}
                  </span>
                  <span className="v2-card-foot">
                    {card.needsYou > 0 && (
                      <span className="v2-state is-needs">
                        <span className="v2-dot is-needs" />
                        {t("v2.project.needs", { count: card.needsYou })}
                      </span>
                    )}
                    {card.working > 0 && (
                      <span className="v2-state is-working">
                        <span className="v2-dot is-working" />
                        {t("v2.project.working", { count: card.working })}
                      </span>
                    )}
                    {card.needsYou === 0 && card.working === 0 && (
                      <span className="v2-state">{t("v2.project.quiet")}</span>
                    )}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function Chrome({
  channel,
  task,
  onSide,
  children,
}: {
  channel: Channel;
  task?: Task;
  onSide: () => void;
  children?: ReactNode;
}) {
  const go = useGo();
  const open = useOpenToType();
  return (
    <div className="v2-chrome">
      <nav className="v2-bar" aria-label={t("v2.crumbs")}>
        <SideToggle onSide={onSide} />
        <button
          type="button"
          className="v2-pill-btn is-quiet"
          onClick={() => go({ to: "home" })}
        >
          {t("v2.projects")}
        </button>
        <span className="v2-sep" aria-hidden="true">
          <Icon name="chevron" size={12} />
        </span>
        {task ? (
          <>
            <button
              type="button"
              className="v2-pill-btn is-quiet"
              onClick={() => open(channel.code, GENERAL)}
            >
              <Glyph code={channel.code} title={channel.title} />
              <span>{channel.title}</span>
            </button>
            <span className="v2-sep" aria-hidden="true">
              <Icon name="chevron" size={12} />
            </span>
            <span className="v2-pill-here">
              <Shown value={task.title} />
            </span>
          </>
        ) : (
          <span className="v2-pill-here">
            <Glyph code={channel.code} title={channel.title} />
            <span>{channel.title}</span>
          </span>
        )}
      </nav>
      {children && <div className="v2-bar">{children}</div>}
    </div>
  );
}

function ProjectPage({
  channel,
  onSide,
}: {
  channel: Channel;
  onSide: () => void;
}) {
  const coordinator = coordinatorOf(channel);
  const keep = useMemo(
    () => mainChatKeeps({ lead: channel.lead, people: channel.people }),
    [channel.lead, channel.people],
  );
  return (
    <div className="v2-page v2-project">
      <section className="v2-center">
        <Chrome channel={channel} onSide={onSide}>
          {coordinator ? (
            <span className="v2-pill-here">
              <Avatar person={coordinator} size="sm" pip />
              <span>{shown(coordinator)}</span>
              <span className="v2-pill-note">{t("v2.project.lead")}</span>
            </span>
          ) : (
            <span className="v2-pill-here v2-quiet">
              {t("v2.project.no.coordinator")}
            </span>
          )}
        </Chrome>
        <div className="v2-chat">
          <Suspense fallback={null}>
            <Conversation
              channel={channel}
              jump={null}
              keep={keep}
              placeholder={
                coordinator
                  ? t("v2.message.coordinator", { name: shown(coordinator) })
                  : undefined
              }
            />
          </Suspense>
        </div>
      </section>
      <aside className="v2-rail" aria-label={channel.title}>
        <Decisions channel={channel} />
        <ThreadList channel={channel} />
        <Instructions channel={channel} />
        <Agents channel={channel} />
      </aside>
    </div>
  );
}

function Section({
  title,
  count,
  tone,
  children,
}: {
  title: string;
  count?: number;
  tone?: "needs";
  children: ReactNode;
}) {
  return (
    <section className={cx("v2-section", tone && `is-${tone}`)}>
      <h2 className="v2-label">
        <span>{title}</span>
        {count !== undefined && count > 0 && (
          <span className={cx("v2-count", tone && `is-${tone}`)}>{count}</span>
        )}
      </h2>
      {children}
    </section>
  );
}

function Decisions({ channel, task }: { channel: Channel; task?: number }) {
  const open = useOpenToType();
  const asks = openDecisions(channel.asks).filter(
    (a) => task === undefined || a.task === task || a.holds.includes(task),
  );
  if (!asks.length) return null;
  return (
    <Section title={t("v2.decisions")} count={asks.length} tone="needs">
      <ul className="v2-list">
        {asks.map((ask) => {
          const from = channel.people.find((p) => p.name === ask.from);
          const where =
            ask.task !== undefined
              ? ({ kind: "task", task: ask.task } as const)
              : GENERAL;
          return (
            <li key={ask.id}>
              <button
                type="button"
                className="v2-item is-needs"
                onClick={() => open(channel.code, where)}
              >
                <span className="v2-item-text v2-clamp">
                  <Shown value={ask.text} />
                </span>
                <span className="v2-item-meta">
                  {from && <Avatar person={from} size="sm" />}
                  <span>{nickname(channel, ask.from)}</span>
                  <span className="num">
                    · {t("v2.decision.options", { count: ask.options.length })}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

function ThreadList({ channel }: { channel: Channel }) {
  const [showDone, setShowDone] = useState(false);
  const { open, done } = threadsOf(channel);
  return (
    <Section title={t("v2.threads")} count={open.length}>
      {open.length === 0 && <p className="v2-none">{t("v2.threads.none")}</p>}
      <ul className="v2-list">
        {open.map((task) => (
          <ThreadRow key={task.id} channel={channel} task={task} />
        ))}
        {showDone &&
          done.map((task) => (
            <ThreadRow key={task.id} channel={channel} task={task} />
          ))}
      </ul>
      {done.length > 0 && (
        <button
          type="button"
          className="v2-more"
          aria-expanded={showDone}
          onClick={() => setShowDone(!showDone)}
        >
          <span
            className={cx("v2-turn", showDone && "is-open")}
            aria-hidden="true"
          >
            <Icon name="chevron" size={12} />
          </span>
          {t("v2.threads.done", { count: done.length })}
        </button>
      )}
    </Section>
  );
}

function ThreadRow({ channel, task }: { channel: Channel; task: Task }) {
  const open = useOpenToType();
  const state = stateOf(task);
  const owner = task.owner
    ? channel.people.find((p) => p.name === task.owner)
    : undefined;
  return (
    <li>
      <button
        type="button"
        className={cx("v2-item", `is-${state}`)}
        onClick={() => open(channel.code, { kind: "task", task: task.id })}
      >
        <span className="v2-item-top">
          <span
            className={cx("v2-dot", `is-${state}`)}
            title={STATE_WORDS[state]()}
          />
          <span className="v2-item-text">
            <Shown value={task.title} />
          </span>
          {(task.mentions ?? 0) > 0 && (
            <span className="v2-count">{task.mentions}</span>
          )}
        </span>
        <span className="v2-item-meta">
          <span className={cx("v2-state-word", `is-${state}`)}>
            {STATE_WORDS[state]()}
          </span>
          {owner && (
            <>
              <span>·</span>
              <Avatar person={owner} size="sm" />
              <span>{shown(owner)}</span>
            </>
          )}
        </span>
      </button>
    </li>
  );
}

function Instructions({ channel }: { channel: Channel }) {
  const lines = [
    channel.goal,
    ...(channel.facts ?? []).map((f) => `${f.key}: ${f.value}`),
  ].filter((l): l is string => !!l);
  return (
    <Section title={t("v2.instructions")}>
      {lines.length ? (
        <ul className="v2-lines">
          {lines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      ) : (
        <p className="v2-none">{t("v2.instructions.none")}</p>
      )}
    </Section>
  );
}

function Agents({ channel }: { channel: Channel }) {
  const agents = agentsOf(channel);
  return (
    <Section title={t("v2.agents")} count={agents.length}>
      {agents.length === 0 && <p className="v2-none">{t("v2.agents.none")}</p>}
      <ul className="v2-list">
        {agents.map((p) => (
          <AgentRow key={p.name} person={p} />
        ))}
      </ul>
    </Section>
  );
}

function AgentRow({ person }: { person: Person }) {
  return (
    <li className="v2-agent">
      <Avatar person={person} size="sm" pip />
      <span className="v2-grow">{shown(person)}</span>
      <span className="v2-agent-model num">
        {[person.harness, person.model].filter(Boolean).join(" · ")}
      </span>
    </li>
  );
}

function ThreadPage({
  channel,
  task,
  onSide,
}: {
  channel: Channel;
  task: Task;
  onSide: () => void;
}) {
  const nav = useNav();
  const state = stateOf(task);
  const owner = task.owner
    ? channel.people.find((p) => p.name === task.owner)
    : undefined;
  const steps = task.steps ?? [];
  const finished = steps.filter((s) => s.state === "done").length;
  return (
    <div className="v2-page v2-project">
      <section className="v2-center">
        <Chrome channel={channel} task={task} onSide={onSide}>
          <span className="v2-pill-here">
            <span className={cx("v2-dot", `is-${state}`)} />
            <span>{STATE_WORDS[state]()}</span>
            {owner && (
              <>
                <span className="v2-pill-note">·</span>
                <Avatar person={owner} size="sm" pip />
                <span>{shown(owner)}</span>
              </>
            )}
            {task.pr && (
              <span className="v2-pill-note num">PR #{task.pr.number}</span>
            )}
          </span>
        </Chrome>
        <div className="v2-chat">
          <Suspense fallback={null}>
            <Conversation
              key={`${nav.visit}`}
              channel={channel}
              jump={null}
              placeholder={
                owner
                  ? t("v2.message.agent", { name: shown(owner) })
                  : undefined
              }
            />
          </Suspense>
        </div>
      </section>
      <aside className="v2-rail" aria-label={t("v2.thread.about")}>
        <Decisions channel={channel} task={task.id} />
        <Section title={t("v2.thread.checklist")}>
          {steps.length ? (
            <>
              <div
                className="v2-progress"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={steps.length}
                aria-valuenow={finished}
              >
                <span
                  style={{ width: `${(finished / steps.length) * 100}%` }}
                />
              </div>
              <ol className="v2-steps">
                {steps.map((s) => (
                  <li key={s.id} className={`is-${s.state}`}>
                    <span className="v2-step-mark" aria-hidden="true">
                      {s.state === "done" && <Icon name="check" size={12} />}
                    </span>
                    <span>
                      <Shown value={s.words} />
                    </span>
                  </li>
                ))}
              </ol>
            </>
          ) : (
            <p className="v2-none">{t("v2.thread.checklist.none")}</p>
          )}
        </Section>
        <Section title={t("v2.thread.about")}>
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
            {owner?.model && (
              <>
                <dt>{t("v2.thread.model")}</dt>
                <dd className="num">{owner.model}</dd>
              </>
            )}
          </dl>
        </Section>
      </aside>
    </div>
  );
}
