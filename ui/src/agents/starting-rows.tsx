import "~/i18n/en/shell-later"

import { useEffect, useState, useSyncExternalStore } from "react"

import type { OwnAgentView } from "../../../desktop/src/bridge.ts"
import { agentPort } from "~/agents/port"
import { forgetStarting, settled, startingStore, type Starting } from "~/agents/starting"
import { t } from "~/i18n/i18n"
import { Avatar } from "~/kit/bits"
import { harnessOf } from "~/live/map"
import { showMenu } from "~/kit/menu-open"
import type { Channel } from "~/model"
import { showDoc } from "~/panes/ops"

const EVERY_MS = 2_000

export function StartingRows({ channel }: { channel: Channel }) {
  const all = useSyncExternalStore(startingStore.subscribe, startingStore.get)
  const code = channel.code
  const members = new Set(channel.people.filter((p) => p.kind === "agent").map((p) => p.name))
  const joined = all.filter((s) => s.code === code && members.has(s.nick)).map((s) => s.pane)
  const mine = all.filter((s) => s.code === code && !members.has(s.nick))
  const [panes, setPanes] = useState<OwnAgentView[]>([])
  const watching = mine.length > 0
  const gone = joined.join(" ")
  useEffect(() => {
    for (const pane of gone ? gone.split(" ") : []) forgetStarting(pane)
  }, [gone])
  useEffect(() => {
    const port = agentPort()
    if (!port || !watching) return
    let live = true
    let timer = 0
    const tick = (): void => {
      void port
        .agents()
        .then(
          (got) => {
            if (!live) return
            setPanes(got)
            for (const pane of settled(startingStore.get(), got, Date.now())) forgetStarting(pane)
          },
          () => undefined
        )
        .finally(() => {
          if (live) timer = window.setTimeout(tick, EVERY_MS)
        })
    }
    tick()
    return () => {
      live = false
      window.clearTimeout(timer)
    }
  }, [watching])
  return mine.map((s) => <Row key={s.pane} code={code} s={s} dead={!!panes.find((a) => a.pane === s.pane)?.dead} />)
}

function Row({ code, s, dead }: { code: string; s: Starting; dead: boolean }) {
  const open = () => showDoc(code, null, { kind: "terminal", pane: s.pane, agent: s.nick }, false)
  const state = t(dead ? "shell.sidebar.starting.stopped" : "shell.sidebar.starting")
  return (
    <li>
      <button
        type="button"
        className="side-row side-member is-off"
        title={state}
        onClick={open}
        onContextMenu={(e) =>
          showMenu(e, s.nick, () => [
            [
              { label: t("shell.sidebar.starting.open"), run: open },
              dead
                ? { label: t("shell.sidebar.starting.remove"), run: () => forgetStarting(s.pane) }
                : {
                    label: t("shell.sidebar.starting.stop"),
                    run: () => {
                      void agentPort()
                        ?.agentStop(s.pane)
                        .then((r) => r.ok && forgetStarting(s.pane))
                    },
                  },
            ],
          ])
        }
      >
        <Avatar person={{ name: s.nick, kind: "agent", harness: harnessOf(s.harness), presence: "offline" }} size="sm" />
        <span className="side-name">{s.nick}</span>
        <span className="side-state">{state}</span>
      </button>
    </li>
  )
}
