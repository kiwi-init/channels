import "~/i18n/en/modals"
import { useEffect, useId, useRef, useState, type FormEvent } from "react"

import { NEW_AGENT_HARNESSES } from "@kiwi/core/new-agent.ts"
import { agentPort, type AgentPort } from "~/agents/port"
import { rememberStarting } from "~/agents/starting"
import { t } from "~/i18n/i18n"
import { wantPersona } from "~/live/persona-later"
import { Track } from "~/kit/glide"
import { Icon } from "~/kit/icons"
import type { Channel } from "~/model"
import { useApp } from "~/nav"
import { Modal } from "~/kit/modal"
import { CopyBox, copyResult, type CopyResult } from "~/modals/invite"
import { showDoc } from "~/panes/ops"
import { inviteCheck } from "@kiwi/core/invite-check.ts"
import { peekInvite } from "@kiwi/core/invite.ts"
import { lasting, useNow } from "~/kit/time"

type Taken = Map<string, "in" | "asking">

type Way = "here" | "command"

const FOLDER_KEY = "kiwi.new-agent.folder"

const PERSONA = /--persona ([A-Za-z0-9_-]+)/
const INVITE = /--invite ([A-Za-z0-9_-]+)/

export const startTokens = (line: string): { persona?: string; invite?: string } => {
  const persona = PERSONA.exec(line)?.[1]
  const invite = INVITE.exec(line)?.[1]
  return { ...(persona ? { persona } : {}), ...(invite ? { invite } : {}) }
}

const NAMES = ["nova", "ember", "quill", "otto", "juno"]

function takenNames(channel: Channel): Taken {
  const taken: Taken = new Map()
  for (const a of channel.asks) if (a.kind === "join" && !a.answer) taken.set(a.name.toLowerCase(), "asking")
  for (const p of channel.people) taken.set(p.name.toLowerCase(), "in")
  return taken
}

function freeName(taken: Taken): string {
  const pick = NAMES.find((n) => !taken.has(n))
  if (pick) return pick
  let n = 2
  while (taken.has(`agent-${n}`)) n++
  return `agent-${n}`
}

function nameProblem(name: string, taken: Taken): string | null {
  if (!name) return t("modals.add.agent.name.empty")
  if (name.length > 32) return t("modals.add.agent.name.too.long")
  if (!/^[A-Za-z0-9._-]+$/.test(name)) return t("modals.add.agent.name.chars")
  const why = taken.get(name.toLowerCase())
  if (why === "in") return t("modals.add.agent.name.in", { name })
  if (why === "asking") return t("modals.add.agent.name.asking", { name })
  return null
}

export function AddAgent({ channel, onClose }: { channel: Channel; onClose: () => void }) {
  const taken = takenNames(channel)
  const [name, setName] = useState(() => freeName(taken))
  const [port] = useState(agentPort)
  const [way, setWay] = useState<Way>(port ? "here" : "command")
  const here = way === "here" && port
  return (
    <Modal
      stays
      onClose={onClose}
      label={t("modals.add.agent.title")}
      title={t("modals.add.agent.title")}
      sub={here ? t(channel.youOwn ? "modals.add.agent.sub.here" : "modals.add.agent.sub.here.ask") : t("modals.add.agent.sub")}
      tabs={port ? <WayPick way={way} setWay={setWay} /> : undefined}
      className="add-body"
    >
      {here ? (
        <StartHere port={port} channel={channel} name={name} setName={setName} taken={taken} onStarted={onClose} />
      ) : (
        <RunCommand channel={channel} name={name} setName={setName} taken={taken} />
      )}
    </Modal>
  )
}

function WayPick({ way, setWay }: { way: Way; setWay: (way: Way) => void }) {
  return (
    <Track className="seg add-way" role="group" aria-label={t("modals.add.agent.way")}>
      <button type="button" aria-pressed={way === "here"} onClick={() => setWay("here")}>
        {t("modals.add.agent.way.here")}
      </button>
      <button type="button" aria-pressed={way === "command"} onClick={() => setWay("command")}>
        {t("modals.add.agent.way.command")}
      </button>
    </Track>
  )
}

const lastFolder = (): string => localStorage.getItem(FOLDER_KEY) ?? ""

function StartHere({ port, channel, name, setName, taken, onStarted }: NameProps & { port: AgentPort; onStarted: () => void }) {
  const { app } = useApp()
  const id = useId()
  const startable = app.harnesses.filter((h) => h.installed && (NEW_AGENT_HARNESSES as readonly string[]).includes(h.id))
  const [harness, setHarness] = useState(() => startable[0]?.id ?? "")
  const [folder, setFolder] = useState(lastFolder)
  const [persona, setPersona] = useState("")
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const problem = nameProblem(name, taken)
  const chosen = startable.find((h) => h.id === harness) ?? startable[0]
  const path = folder.trim()
  const ready = !!chosen && path.startsWith("/") && !problem && !busy
  const start = async (e: FormEvent) => {
    e.preventDefault()
    if (!ready || !chosen) return
    setBusy(true)
    setFailed(null)
    try {
      if (!channel.youOwn) wantPersona(channel.code, name, persona)
      const line = await app.actions.joinCommand(channel.code, { nick: name, ...(channel.youOwn && persona ? { persona } : {}) })
      const r = await port.agentNew({ code: channel.code, harness: chosen.id, folder: path, nick: name, ...startTokens(line) })
      if (!r.ok) return setFailed(r.detail)
      localStorage.setItem(FOLDER_KEY, path)
      rememberStarting({ code: channel.code, nick: name, pane: r.pane, harness: chosen.id })
      showDoc(channel.code, null, { kind: "terminal", pane: r.pane, agent: name }, false)
      onStarted()
    } catch (err) {
      setFailed(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <form className="modal-form" onSubmit={(e) => void start(e)}>
      <div className="field">
        <label className="field-label" htmlFor={`${id}-harness`}>
          {t("modals.add.agent.harness")}
        </label>
        {startable.length ? (
          <span className="add-select">
            <select id={`${id}-harness`} className="input" value={chosen?.id ?? ""} onChange={(e) => setHarness(e.target.value as typeof harness)}>
              {startable.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.label}
                </option>
              ))}
            </select>
            <Icon name="down" size={14} />
          </span>
        ) : app.harnesses.length ? (
          <p className="add-note">{t("modals.add.agent.harness.none")}</p>
        ) : (
          <span className="add-select">
            <select id={`${id}-harness`} className="input" disabled aria-busy="true">
              <option>{t("modals.add.agent.harness.reading")}</option>
            </select>
          </span>
        )}
      </div>
      <div className="field">
        <label className="field-label" htmlFor={`${id}-folder`}>
          {t("modals.add.agent.folder")}
        </label>
        <div className="add-folder">
          <input
            id={`${id}-folder`}
            className="input is-mono"
            value={folder}
            placeholder={t("modals.add.agent.folder.placeholder")}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => setFolder(e.target.value)}
          />
          <button type="button" className="btn" onClick={() => void port.chooseFolder().then((picked) => picked && setFolder(picked))}>
            {t("modals.add.agent.folder.choose")}
          </button>
        </div>
      </div>
      <NameField name={name} setName={setName} problem={problem} />
      {channel.youOwn || channel.youManageAgents ? (
        <PersonaPick value={persona} onPick={setPersona} none={channel.youOwn ? t("modals.add.agent.personality.later.owner") : t("modals.add.agent.personality.later.profile")} />
      ) : (
        <p className="add-note">{t("modals.add.agent.personality.owner.picks")}</p>
      )}
      {failed && (
        <p className="add-note tone-alert" role="alert">
          {t("modals.add.agent.start.failed", { why: failed })}
        </p>
      )}
      <div className="modal-foot add-foot">
        <span className="add-note">{t("modals.add.agent.start.hint")}</span>
        <button type="submit" className="btn is-primary" disabled={!ready}>
          {busy ? t("modals.add.agent.starting") : problem ? t("modals.add.agent.start.agent") : t("modals.add.agent.start", { name })}
        </button>
      </div>
    </form>
  )
}

interface NameProps {
  channel: Channel
  name: string
  setName: (name: string) => void
  taken: Taken
}

function NameField({ name, setName, problem }: { name: string; setName: (name: string) => void; problem: string | null }) {
  const id = useId()
  return (
    <div className="field">
      <label className="field-label" htmlFor={`${id}-name`}>
        {t("modals.add.agent.name")}
      </label>
      <input
        id={`${id}-name`}
        className="input is-mono"
        value={name}
        maxLength={64}
        spellCheck={false}
        autoComplete="off"
        aria-invalid={!!problem}
        aria-describedby={problem ? `${id}-problem` : undefined}
        onChange={(e) => setName(e.target.value)}
      />
      {problem && (
        <span id={`${id}-problem`} className="field-hint tone-alert">
          {problem}
        </span>
      )}
    </div>
  )
}

function PersonaPick({ value, onPick, none }: { value: string; onPick: (id: string) => void; none?: string }) {
  const { app } = useApp()
  const id = useId()
  const about = app.personas.find((p) => p.id === value)?.about ?? none
  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>
        {t("modals.add.agent.personality")}
      </label>
      <span className="add-select">
        <select id={id} className="input" value={value} onChange={(e) => onPick(e.target.value)}>
          <option value="">{t("modals.add.agent.personality.none")}</option>
          {app.personas.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
        <Icon name="down" size={14} />
      </span>
      {about && <span className="field-hint">{about}</span>}
    </div>
  )
}

type Got = { code: string; key: string; line: string } | { code: string; key: string; failed: true }

function drop(waiting: { current: ((result: CopyResult) => void) | null }): void {
  const settle = waiting.current
  waiting.current = null
  settle?.({ kind: "dropped" })
}

export function useJoinCommand(code: string, nick: string, persona: string): { line: string | null; failed: boolean; copy: () => Promise<CopyResult>; retry: () => void } {
  const { app } = useApp()
  const key = JSON.stringify([code, nick, persona])
  const [got, setGot] = useState<Got | null>(null)
  const [attempt, setAttempt] = useState(0)
  const copyWhenReady = useRef<((result: CopyResult) => void) | null>(null)
  useEffect(() => {
    let live = true
    const asked = JSON.stringify([code, nick, persona])
    const as = { ...(nick ? { nick } : {}), ...(persona ? { persona } : {}) }
    app.actions
      .joinCommand(code, as)
      .then((line) => {
        if (!live) return
        setGot({ code, key: asked, line })
        const waiting = copyWhenReady.current
        copyWhenReady.current = null
        if (waiting) void copyResult(line).then(waiting)
      })
      .catch(() => {
        if (!live) return
        setGot({ code, key: asked, failed: true })
        drop(copyWhenReady)
      })
    return () => {
      live = false
      drop(copyWhenReady)
    }
  }, [app.actions, code, nick, persona, attempt])
  const last = got?.code === code ? got : null
  const line = last && "line" in last ? last.line : null
  const ready = last?.key === key
  return {
    line,
    failed: !!last && "failed" in last,
    copy: () => {
      if (line && ready) return copyResult(line)
      drop(copyWhenReady)
      return new Promise<CopyResult>((settle) => {
        copyWhenReady.current = settle
      })
    },
    retry: () => {
      setGot(null)
      setAttempt((n) => n + 1)
    },
  }
}

function RunCommand({ channel, name, setName, taken }: NameProps) {
  const [persona, setPersona] = useState("")
  const problem = nameProblem(name, taken)
  const { line, failed, copy, retry } = useJoinCommand(channel.code, name, channel.youOwn ? persona : "")
  const token = line ? /--(?:invite|persona) ([A-Za-z0-9_-]+)/.exec(line)?.[1] : undefined
  const check = token && !failed ? inviteCheck(token) : null
  useEffect(() => {
    if (!channel.youOwn) wantPersona(channel.code, name, persona)
  }, [channel.code, channel.youOwn, name, persona])
  return (
    <>
      <NameField name={name} setName={setName} problem={problem} />
      {channel.youOwn || channel.youManageAgents ? (
        <PersonaPick value={persona} onPick={setPersona} none={channel.youOwn ? t("modals.add.agent.personality.later.owner") : t("modals.add.agent.personality.later.profile")} />
      ) : (
        <p className="add-note">{t("modals.add.agent.personality.owner.picks")}</p>
      )}
      <div className="field">
        <span className="field-label">{t("modals.add.agent.command")}</span>
        <CommandBox line={line} failed={failed} copy={copy} retry={retry} disabled={!!problem} />
        {check && <span className="field-hint">{t("modals.add.agent.invite.check", { check })}</span>}
      </div>
    </>
  )
}

export type InviteState = { kind: "live"; left: number } | { kind: "expired" }

export function inviteState(line: string | null, now: number): InviteState | null {
  const invite = line ? peekInvite(/--invite ([A-Za-z0-9_-]+)/.exec(line)?.[1]) : null
  if (!invite) return null
  const left = invite.expiresAt - now
  return left > 0 ? { kind: "live", left } : { kind: "expired" }
}

export function CommandBox({ line, failed, copy, retry, disabled }: { line: string | null; failed: boolean; copy: () => Promise<CopyResult>; retry: () => void; disabled?: boolean }) {
  const now = useNow(30_000)
  const state = failed ? null : inviteState(line, now)
  if (failed || state?.kind === "expired")
    return (
      <div className="invite-failed" role="status">
        <span>{failed ? t("modals.add.agent.command.failed") : t("modals.add.agent.invite.expired")}</span>
        <button type="button" className="btn is-small" onClick={retry}>
          {failed ? t("modals.add.agent.try.again") : t("modals.add.agent.invite.renew")}
        </button>
      </div>
    )
  return (
    <>
      <CopyBox text={line} onCopy={copy} label={t("modals.add.agent.copy.command")} disabled={disabled} wrap />
      {state && <span className="field-hint">{t("modals.add.agent.invite.once", { left: lasting(state.left) })}</span>}
    </>
  )
}

export function AddAgentCard({ channel }: { channel: Channel }) {
  const [name] = useState(() => freeName(takenNames(channel)))
  const { line, failed, copy, retry } = useJoinCommand(channel.code, name, "")
  return (
    <section className="add-card" aria-label={t("modals.add.agent.title")}>
      <p className="add-card-title">{t("modals.add.agent.title")}</p>
      <p className="dim">{t("modals.add.agent.card.hint")}</p>
      <CommandBox line={line} failed={failed} copy={copy} retry={retry} />
    </section>
  )
}
