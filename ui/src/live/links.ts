import { decodeJoinCode } from "@kiwi/core/crypto.ts"
import { openTag, type OpenAt } from "@kiwi/core/open-link.ts"
import type { Channel } from "~/model"

export function drawerNews(channel: Pick<Channel, "rooms" | "directs">): "loud" | "quiet" | null {
  if (channel.rooms.some((r) => r.mentions > 0) || channel.directs.some((d) => d.unread > 0)) return "loud"
  return channel.rooms.some((r) => r.unread > 0) ? "quiet" : null
}

export function messageOfLink(url: string): number | null {
  const found = /[?&]m=(\d{1,15})(?:[&#]|$)/.exec(url)
  const seq = found ? Number(found[1]) : Number.NaN
  return Number.isSafeInteger(seq) && seq > 0 ? seq : null
}

export function hashTarget(hash: string): { hash: string; seq: number | null } {
  const at = hash.indexOf("?")
  return at < 0 ? { hash, seq: null } : { hash: hash.slice(0, at), seq: messageOfLink(hash.slice(at)) }
}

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
