import "~/i18n/en/v2"

import { t } from "~/i18n/i18n"
import { haptic } from "~/kit/haptic"
import { clock, dateFormat, sameDay, useNow } from "~/kit/time"
import type { Channel, CheckpointAgent, CheckpointRound } from "~/model"
import { nickname } from "~/names"
import { useActions } from "~/nav"

function wordsOf(channel: Channel, agent: Exclude<CheckpointAgent, { state: "saved" }>): string {
  const name = nickname(channel, agent.name)
  if (agent.state === "unreachable") return t("v2.checkpoints.unreachable", { name })
  const items = [...agent.tasks.map((id) => `T${id}`), ...(agent.lead ? [t("v2.checkpoints.channel")] : [])].join(", ")
  return t("v2.checkpoints.waiting", { name, items })
}

function askedAt(round: CheckpointRound, now: number): string {
  const time = clock(round.at)
  if (sameDay(round.at, now)) return t(round.daily ? "v2.checkpoints.daily" : "v2.checkpoints.asked", { time })
  const day = dateFormat({ month: "short", day: "numeric" }).format(round.at)
  return t(round.daily ? "v2.checkpoints.daily.on" : "v2.checkpoints.asked.on", { day, time })
}

function roundLines(channel: Channel, round: CheckpointRound, now: number): string[] {
  const saved = round.agents.filter((a) => a.state === "saved").length
  return [askedAt(round, now), ...(saved ? [t("v2.checkpoints.saved", { count: saved })] : []), ...round.agents.flatMap((a) => (a.state === "saved" ? [] : [wordsOf(channel, a)]))]
}

export function Checkpoints({ channel }: { channel: Channel }) {
  const { askCheckpoints } = useActions()
  const now = useNow(60_000)
  const agents = channel.people.filter((p) => p.kind === "agent" && !p.left)
  if (!agents.length) return null
  const ask = () => {
    haptic("alignment")
    askCheckpoints(
      channel.code,
      agents.filter((p) => p.reach === "running").map((p) => p.name)
    )
  }
  return (
    <div className="v2-checkpoints">
      <button type="button" className="v2-spawn-chip is-quiet" onClick={ask}>
        {t("v2.checkpoints.ask")}
      </button>
      {channel.checkpoints && (
        <ul role="status">
          {roundLines(channel, channel.checkpoints, now).map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
    </div>
  )
}
