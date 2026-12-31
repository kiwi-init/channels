import { boxOf } from "~/chat/box-key"
import { attached, drafts } from "~/chat/drafts"
import { stashedKeys } from "~/chat/stash"

const DIRECT = /^\{"kind":"dm","with":"([^"\\]+)"\}:$/

export function draftedWith(code: string): string[] {
  const start = boxOf(code)
  const keys = [...[...drafts].flatMap(([key, text]) => (text.trim() ? [key] : [])), ...[...attached].flatMap(([key, files]) => (files.length ? [key] : [])), ...stashedKeys()]
  return [...new Set(keys.flatMap((key) => (key.startsWith(start) ? (DIRECT.exec(key.slice(start.length))?.[1] ?? []) : [])))]
}
