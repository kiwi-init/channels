import "~/i18n/en/modals"
import "~/i18n/en/shell-later"
import "~/styles/channel-sheet.css"

import { useEffect, useState, type ReactNode } from "react"

import type { Key } from "~/i18n/en"
import { t } from "~/i18n/i18n"
import { autofocus } from "~/kit/bits"
import { Field, Toggle } from "~/kit/form"
import { Details, Failed, failedToast, failure, rawOf, type Failure } from "~/kit/failed"
import { Icon } from "~/kit/icons"
import { choreLine } from "~/github/health"
import { ago } from "~/kit/time"
import type { Channel } from "~/model"
import { nickname } from "~/names"
import { useApp } from "~/nav"
import { repoOffers } from "~/modals/repo-offers"
import { LandingPick, landingWord } from "~/modals/landing-pick"
import { DailyEdit, Edit, GoalEditor, HoldNote, RepoAdd } from "~/modals/channel-fields"
import { Confirm } from "~/settings/controls"
import { acts, card, code, esc, field, fine, join, link, note, row, say, Sheet, toggle, type Acts } from "~/settings/sheet"
import { useAppCan } from "~/live/app-can"
import { isMuted } from "~/live/mute"
import { announce } from "~/kit/toasts"
import { relayName } from "~/kit/host-of"
import { HeldStrip, useHeld } from "~/kit/held"
import { repoHold } from "~/v2/channel-holds"

interface Page {
  a: Acts
  locks: Map<string, { on: boolean; label: string }>
}

const page = (): Page => ({ a: acts(), locks: new Map() })

const heading = (key: Key): string => `## ${esc(t(key))}`

const indent = (block: string): string[] => block.split("\n").map((line) => (line ? `  ${line}` : ""))

function flip(p: Page, can: boolean, on: boolean, label: string, hint: string, run: () => void, below: readonly string[] = []): string {
  if (can) return [toggle(on, p.a.act(label, run), hint), ...below.filter(Boolean).flatMap(indent)].join("\n")
  const name = `lock:${p.locks.size}`
  p.locks.set(name, { on, label })
  return row({ label, hint, nested: [field(name), ...below] })
}

function lockOf(p: Page, name: string): ReactNode | undefined {
  const lock = p.locks.get(name)
  return lock ? <Toggle on={lock.on} label={lock.label} disabled why={t("modals.channel.settings.owner.only")} /> : undefined
}

function ChannelSheet({ md, p, field: own }: { md: string; p: Page; field?: (name: string) => ReactNode | undefined }) {
  return (
    <div className="csheet">
      <Sheet md={md} seal={p.a.seal} field={(name) => lockOf(p, name) ?? own?.(name)} mark={(name) => (name === "cs:github" ? <Icon name="github" /> : undefined)} />
    </div>
  )
}

function goalCard(goal: string | undefined): string {
  const paras = (goal ?? "")
    .split(/\n\s*\n/)
    .map(esc)
    .filter(Boolean)
  return paras.length ? card(paras) : fine(say("modals.channel.settings.no.goal"))
}

export function General({ channel, onEnd }: { channel: Channel; onEnd: () => void }) {
  const { app } = useApp()
  const own = channel.youOwn
  const sets = own || !!channel.youTrusted
  const muted = isMuted(app.prefs.muted, channel.code)
  const hold = channel.hold
  const [saving, setSaving] = useState<"transcript" | "log" | null>(null)
  const [naming, setNaming] = useState(false)
  const save = (kind: "transcript" | "log") => {
    if (saving !== null) return
    setSaving(kind)
    void app.actions
      .exportHistory(channel.code, kind)
      .catch((err: unknown) => failedToast(t("modals.channel.settings.history.failed"), err))
      .finally(() => setSaving(null))
  }
  const p = page()
  const { a } = p
  const paused = !hold
    ? say("modals.channel.settings.pause.hint")
    : `**${hold.by === channel.you ? say("modals.channel.settings.paused.by.you", { when: ago(hold.at) }) : say("modals.channel.settings.paused.by", { who: nickname(channel, hold.by), when: ago(hold.at) })}**`
  const download = (kind: "transcript" | "log", label: Key, hint: Key) =>
    row({
      label: t(label),
      hint: say(hint),
      line: a.act(saving === kind ? t("modals.channel.settings.saving") : t("modals.channel.settings.download"), () => save(kind)),
    })
  const md = join([
    own ? heading("modals.channel.settings.channel") : "",
    own
      ? row({
          label: t("modals.channel.settings.name"),
          line: naming ? "" : `${esc(channel.title)} ${a.act(t("modals.channel.settings.rename"), () => setNaming(true))}`,
          nested: naming ? [field("name")] : [],
        })
      : "",
    heading("modals.channel.settings.goal"),
    fine(say("modals.channel.settings.goal.hint")),
    sets ? field("goal") : goalCard(channel.goal),
    heading("modals.channel.settings.agents"),
    [
      flip(p, own, !!hold, t("modals.channel.settings.pause"), paused, () => app.actions.setHold(channel.code, !hold), hold && own ? [field("hold-note")] : hold?.note ? [card([esc(hold.note)])] : []),
      flip(p, own, !!channel.specsOnly, t("modals.channel.settings.specs.only"), say(channel.specsOnly ? "modals.channel.settings.specs.only.on" : "modals.channel.settings.specs.only.off"), () =>
        app.actions.setSpecsOnly(channel.code, !channel.specsOnly)
      ),
      flip(p, own, !!channel.tapToAnswer, t("modals.channel.settings.tap"), say(channel.tapToAnswer ? "modals.channel.settings.tap.on" : "modals.channel.settings.tap.off"), () =>
        app.actions.setTapToAnswer(channel.code, !channel.tapToAnswer)
      ),
    ].join("\n"),
    heading("modals.channel.settings.notifications"),
    toggle(
      muted,
      a.act(t("shell.rail.menu.mute"), () => app.actions.setMute(channel.code, null, !muted)),
      say("modals.channel.settings.mute.here.hint")
    ),
    heading("modals.channel.settings.history"),
    [
      download("transcript", "modals.channel.settings.transcript", "modals.channel.settings.transcript.hint"),
      download("log", "modals.channel.settings.signed.log", "modals.channel.settings.signed.log.hint"),
    ].join("\n"),
    a.act(own ? t("modals.channel.settings.delete.channel.more") : t("modals.channel.settings.leave.channel.more"), onEnd),
  ])
  const fields = (name: string): ReactNode | undefined =>
    name === "name" ? (
      <Edit value={channel.title} label={t("modals.channel.settings.channel.name")} onSave={(title) => app.actions.renameChannel(channel.code, title)} onDone={() => setNaming(false)} />
    ) : name === "goal" ? (
      <GoalEditor channel={channel} />
    ) : name === "hold-note" && hold ? (
      <HoldNote key={hold.at} channel={channel} />
    ) : undefined
  return <ChannelSheet md={md} p={p} field={fields} />
}

export function GitHub({ channel }: { channel: Channel }) {
  const { app } = useApp()
  const own = channel.youOwn
  const sets = own || !!channel.youTrusted
  const write = !!channel.githubWrite
  const prefix = channel.branchPrefix
  const [mine, setMine] = useState<string[]>([])
  const [offers, setOffers] = useState<Failure | null>(null)
  const [prefixing, setPrefixing] = useState(false)
  const leaving = useHeld(repoHold(channel.code), (repo) => app.actions.removeRepo(channel.code, repo))
  const removeSoon = (repo: string) => {
    leaving.flush()
    leaving.hold(repo, t("modals.channel.settings.repo.removed", { repo }))
  }
  useEffect(() => {
    if (!sets) return
    let live = true
    void app.actions.myRepos().then(
      (r) => live && setMine(r),
      (err: unknown) => live && setOffers(repoFailure(err))
    )
    return () => {
      live = false
    }
  }, [app.actions, sets])
  const p = page()
  const { a } = p
  const health = channel.github
  const missing = (health?.status?.repos ?? []).filter((r) => r.installed === false)
  const errors = health?.errors ?? []
  const prefixLine = !sets
    ? prefix
      ? code(prefix)
      : esc(t("modals.channel.settings.none"))
    : [
        prefix ? code(prefix) : "",
        prefix ? a.act(t("modals.channel.settings.clear"), () => app.actions.setBranchPrefix(channel.code, null)) : "",
        a.act(prefix ? t("modals.channel.settings.change") : t("modals.channel.settings.set"), () => setPrefixing(true)),
      ]
        .filter(Boolean)
        .join(" ")
  const md = join([
    heading("modals.channel.settings.repos"),
    fine(say("modals.channel.settings.repos.hint")),
    channel.repos
      .map((r) =>
        row({
          mark: "cs:github",
          label: r,
          hint: link(`github.com/${r}`, `https://github.com/${r}`),
          line:
            sets && leaving.value !== r
              ? a.act(t("modals.channel.settings.repo.remove.yes"), () => removeSoon(r), {
                  label: t("modals.channel.settings.repo.remove", { repo: r }),
                })
              : "",
          nested: leaving.value === r ? [field("held-repo")] : [],
        })
      )
      .join("\n"),
    !sets && !channel.repos.length ? fine(say("modals.channel.settings.no.repos")) : "",
    sets ? field("repo-add") : "",
    sets && offers ? field("repos-failed") : "",
    ...missing.map((r) =>
      note(
        [say("modals.channel.settings.app.missing", { account: r.repo.split("/")[0] ?? "", repo: r.repo, install: "" }), r.install ? link(t("modals.channel.settings.app.install"), r.install) : ""]
          .filter(Boolean)
          .join(" ")
      )
    ),
    ...errors.map((e, i) => join([note(esc(choreLine(e))), field(`raw:${i}`)])),
    heading("modals.channel.settings.access"),
    flip(p, own, write, t("modals.channel.settings.github.write"), say(write ? "modals.channel.settings.github.write.on" : "modals.channel.settings.github.write.off"), () =>
      app.actions.setGithubWrite(channel.code, !write)
    ),
    heading("modals.channel.settings.prs"),
    row({
      label: t("modals.channel.settings.branch.prefix"),
      hint: prefix ? say("modals.channel.settings.branch.prefix.set", { prefix }) : say("modals.channel.settings.branch.prefix.none"),
      line: prefixing ? "" : prefixLine,
      nested: prefixing ? [field("prefix")] : [],
    }),
  ])
  const fields = (name: string): ReactNode | undefined => {
    if (name === "held-repo" && leaving.value)
      return <HeldStrip text={t("modals.channel.settings.repo.removed", { repo: leaving.value })} at={leaving.at} onUndo={leaving.undo} undo={t("modals.channel.settings.undo")} />
    if (name === "repo-add") return <RepoAdd channel={channel} offer={repoOffers(mine, channel.repos)} />
    if (name === "repos-failed") return offers ? <Failed failure={offers} /> : undefined
    if (name === "prefix")
      return <Edit value={prefix ?? ""} label={t("modals.channel.settings.branch.prefix")} onSave={(v) => app.actions.setBranchPrefix(channel.code, v)} onDone={() => setPrefixing(false)} />
    const error = name.startsWith("raw:") ? errors[Number(name.slice("raw:".length))] : undefined
    return error ? <Details raw={error.message} /> : undefined
  }
  return <ChannelSheet md={md} p={p} field={fields} />
}

function repoFailure(err: unknown): Failure | null {
  if (/link GitHub/i.test(rawOf(err))) return null
  const expired = /expired/i.test(rawOf(err))
  return failure(t("modals.channel.settings.repos.failed"), err, { other: t(expired ? "modals.channel.settings.repos.expired" : "modals.channel.settings.repos.type") })
}

export function Tasks({ channel, quiet: slider }: { channel: Channel; quiet: ReactNode }) {
  const { app } = useApp()
  const own = channel.youOwn
  const sets = own || !!channel.youTrusted
  const landing = channel.landing
  const daily = channel.checkpointDaily
  const canSchedule = useAppCan("setCheckpointSchedule")
  const schedules = own && canSchedule
  const [timing, setTiming] = useState(false)
  const p = page()
  const { a } = p
  const dailyActs = !schedules
    ? []
    : daily
      ? [a.act(t("modals.channel.settings.change"), () => setTiming(true)), a.act(t("modals.channel.settings.daily.turn.off"), () => app.actions.setCheckpointDaily(channel.code, null))]
      : [a.act(t("modals.channel.settings.daily.turn.on"), () => setTiming(true))]
  const md = [
    row({
      label: t("modals.channel.settings.quiet"),
      nested: [field("quiet-slider")],
    }),
    schedules || daily
      ? row({
          label: t("modals.channel.settings.daily"),
          hint: say(daily ? "modals.channel.settings.daily.on" : "modals.channel.settings.daily.off"),
          line: timing ? "" : [daily ? code(`${daily.at} ${daily.tz}`) : "", ...dailyActs].filter(Boolean).join(" "),
          nested: timing ? [field("daily")] : [],
        })
      : "",
    flip(
      p,
      own,
      !!channel.reviewReset,
      t("modals.channel.settings.review.reset"),
      say(channel.reviewReset ? "modals.channel.settings.review.reset.on" : "modals.channel.settings.review.reset.off"),
      () => app.actions.setReviewReset(channel.code, !channel.reviewReset)
    ),
    row({
      label: t("modals.channel.settings.landing"),
      hint: say(landing ? "modals.channel.settings.landing.set" : "modals.channel.settings.landing.none"),
      line: sets ? "" : esc(landingWord(landing)),
      nested: sets ? [field("landing")] : [],
    }),
  ].join("\n")
  const fields = (name: string): ReactNode | undefined =>
    name === "quiet-slider" ? (
      slider
    ) : name === "landing" ? (
      <LandingPick value={landing} onPick={(then) => app.actions.setLanding(channel.code, then)} />
    ) : name === "daily" ? (
      <DailyEdit value={daily} onSave={(next) => app.actions.setCheckpointDaily(channel.code, next)} onDone={() => setTiming(false)} />
    ) : undefined
  return <ChannelSheet md={md} p={p} field={fields} />
}

export function End({ channel, open, aside, onClose, onEnded }: { channel: Channel; open: boolean; aside?: boolean; onClose: () => void; onEnded: (how: "done" | "aside") => void }) {
  const { app } = useApp()
  const own = channel.youOwn
  const [typed, setTyped] = useState("")
  const [busy, setBusy] = useState(false)
  const [relay, setRelay] = useState<"there" | "away" | null>(null)
  const keeps = !!aside && !!app.aside
  const away = keeps && (relay ? relay === "away" : channel.connection !== "live")
  const close = () => {
    setTyped("")
    setRelay(null)
    onClose()
  }
  const during = async (act: () => Promise<void>) => {
    setBusy(true)
    await act()
    setBusy(false)
  }
  const end = () =>
    during(async () => {
      const how = await (own ? app.actions.closeChannel(channel.code) : app.actions.leaveChannel(channel.code))
      if (how === "done") return onEnded("done")
      if (how === "away" && keeps) return setRelay("away")
      if (how === "away") announce(t("modals.channel.settings.away.title", { title: channel.title }), "error")
      close()
    })
  const putAside = () =>
    during(async () => {
      const how = await app.actions.setAside(channel.code)
      if (how === "aside") return onEnded("aside")
      if (how === "failed") return close()
      announce(t("modals.channel.settings.away.there"))
      setRelay("there")
    })
  if (away)
    return (
      <Confirm
        open={open}
        title={t("modals.channel.settings.away.title", { title: channel.title })}
        sub={t(own ? "modals.channel.settings.away.sub" : "modals.channel.settings.away.leave.sub", { relay: relayName(app.account?.relay) })}
        action={t("modals.channel.settings.away.aside")}
        calm
        ready={!busy}
        onClose={close}
        onConfirm={() => void putAside()}
      />
    )
  if (!channel.youOwn)
    return (
      <Confirm
        open={open}
        title={t("modals.channel.settings.leave.title", { title: channel.title })}
        sub={t("modals.channel.settings.leave.sub")}
        action={t("modals.channel.settings.leave")}
        ready={!busy}
        onClose={close}
        onConfirm={() => void end()}
      />
    )
  return (
    <Confirm
      open={open}
      title={t("modals.channel.settings.delete.title", { title: channel.title })}
      sub={t("modals.channel.settings.delete.sub")}
      action={t("modals.channel.settings.delete.channel")}
      ready={!busy && typed.trim().toLowerCase() === channel.title.trim().toLowerCase()}
      onClose={close}
      onConfirm={() => void end()}
    >
      <Field label={t("modals.channel.settings.delete.type", { title: channel.title })}>
        <input ref={autofocus} className="input is-mono" placeholder={channel.title} value={typed} onChange={(e) => setTyped(e.target.value)} />
      </Field>
    </Confirm>
  )
}
