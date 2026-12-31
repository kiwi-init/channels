import "~/i18n/en/live-view"
import { decodeJoinCode } from "@kiwi/core/join-code.ts"
import { openAt, openTag, type OpenAt } from "@kiwi/core/open-link.ts"
import { t } from "~/i18n/i18n"
import { announce } from "~/kit/toasts"
import { openMessage, openTask } from "~/live/open-message"

export type OpenTarget = { kind: "ask"; code: string; seq: number } | { kind: "task"; code: string; task: number } | { kind: "channel"; code: string } | { kind: "unknown" }

async function tagOf(code: string): Promise<string | null> {
  try {
    return await openTag(decodeJoinCode(code).roomId)
  } catch {
    // A stored code that isn't a join code names no room, so no link opens it.
    return null
  }
}

export async function openTarget(at: OpenAt, codes: readonly string[]): Promise<OpenTarget> {
  const tags = await Promise.all(codes.map(tagOf))
  const code = codes[tags.indexOf(at.channel)]
  if (code === undefined) return { kind: "unknown" }
  if (!at.item) return { kind: "channel", code }
  return "ask" in at.item ? { kind: "ask", code, seq: at.item.ask } : { kind: "task", code, task: at.item.task }
}

function openHere(target: OpenTarget, showChannel: (code: string) => void): void {
  if (target.kind === "unknown") return announce(t("live.open.not.here"))
  showChannel(target.code)
  if (target.kind === "ask") openMessage(target.code, target.seq, true)
  if (target.kind === "task") openTask(target.code, target.task)
}

export async function openLinkHere(url: string, codes: readonly string[], showChannel: (code: string) => void): Promise<void> {
  const at = openAt(url)
  if (at) openHere(await openTarget(at, codes), showChannel)
}
