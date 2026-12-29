import "~/i18n/en/live-later"
import { memo, useCallback, useLayoutEffect, useMemo } from "react"

import { useKnownChannels } from "@kiwi/channel/list.ts"
import { loadMember, type StoredMember } from "@kiwi/channel/store.ts"
import { useChannel } from "@kiwi/channel/use-channel.ts"
import { turnsOf } from "@kiwi/core/turns.ts"
import { useSecrets } from "@kiwi/secrets/secrets.ts"
import { homeOf } from "~/home"
import { t } from "~/i18n/i18n"
import { announce } from "~/kit/toasts"
import { sendOptions } from "~/live/channel"
import { dmRoomOf } from "~/live/dm"
import { asksOf, factsOf, namesIn, peopleOf } from "~/live/map"
import { useTasksNow } from "~/live/tasks-now"
import { useStarting } from "~/live/starting"
import { useBoard } from "~/live/board"
import { usePinsHere } from "~/live/pins"
import { specAsksOf, specsOf } from "~/live/specs"
import { withReach } from "~/live/reach"
import { publishHome, type Run } from "~/live/store"
import { changeUnsent, newSendId, nextUnsentKey } from "~/live/unsent"
import { refusal } from "~/live/refused"
import { backWords, composerKey, giveBack } from "~/chat/drafts"
import { stashText } from "~/chat/stash"
import { useWakes } from "~/live/wakes"
import type { SendExtras, Where } from "~/model"

export function HomeMembers({ except = null }: { except?: string | null }) {
  const { channels } = useSecrets()
  const members = useMemo(() => channels.flatMap((c) => (c.code && c.access && !c.relay ? (loadMember(c.code) ?? []) : [])).filter((m) => !m.relay), [channels])
  return members.filter((m) => m.code !== except).map((m) => <HomeMember key={m.code} member={m} />)
}

const HomeMember = memo(function HomeMember({ member }: { member: StoredMember }) {
  const {
    ch,
    state,
    messages: shown,
    reach,
    roster,
    online,
    asleep,
    requests,
    isOwner,
    gone,
    ready,
    send,
    refreshRequests,
    refreshRoster,
    foldFrom,
    older,
    keepDocLines,
  } = useChannel(member, undefined, true)
  const messages = useMemo(() => withReach(reach, shown, state.openAsks), [reach, shown, state.openAsks])
  const me = member.identity.name
  const roomId = member.access.roomId
  const code = member.code
  const wakes = useWakes(roomId)
  const pins = usePinsHere(requests)
  const known = useKnownChannels()
  const title = known.find((c) => c.code === code)?.name ?? member.name ?? code
  const joined = useMemo(() => peopleOf(state, roster, online, me, wakes, asleep), [state, roster, online, me, wakes, asleep])
  const facts = useMemo(() => factsOf({ facts: state.facts }), [state.facts])
  const turns = useMemo(() => turnsOf(messages), [messages])
  const people = useStarting(joined, facts)
  const asks = useMemo(() => asksOf(state, messages, me, isOwner, requests, roster, pins), [state, messages, me, isOwner, requests, roster, pins])
  const tasks = useTasksNow(state, asks.held, me, messages)
  const board = useBoard(state)
  const specs = useMemo(() => specsOf(board, me), [board, me])
  const nicknames = useMemo(() => namesIn(state), [state])
  const lead = state.lead
  const summary = useMemo(
    () =>
      homeOf({
        code,
        title,
        ...(lead ? { lead } : {}),
        people,
        asks: [...asks.asks, ...specAsksOf(specs)],
        specs,
        tasks,
        nicknames,
        facts,
        turns,
        ...(ready ? {} : { loading: true as const }),
      }),
    [code, title, lead, people, asks.asks, specs, tasks, nicknames, facts, turns, ready]
  )

  const post = useCallback(
    async (where: Where, text: string, opts: SendExtras): Promise<number> => {
      if (where.kind === "theirs") throw new Error(t("live.channel.theirs"))
      const body = text.trim()
      const room = where.kind === "dm" ? dmRoomOf(state, me, where.with) : undefined
      const id = opts.id ?? newSendId()
      const re = opts.replyTo ?? opts.inThread
      try {
        if (re !== undefined && re > 0) await (await import("~/live/where-is")).staysIn({ ch, me, messages, state }, re, where)
        return await send(body, room ? { kind: "msg", room, id, cid: id } : sendOptions(state, messages, me, where, body, { ...opts, id }))
      } catch (err) {
        const refused = refusal(err)
        if (refused !== null) {
          const images = opts.images ?? []
          announce(t("live.home.refused", { title, text: backWords(refused, giveBack(composerKey(code, where, opts.inThread), body, images, stashText), images.length) }), "error")
          throw err
        }
        const why = err instanceof Error ? err.message : String(err)
        changeUnsent(roomId, (list) => [...list, { key: nextUnsentKey(), where, text: body, at: Date.now(), id, failed: why }])
        announce(t("live.home.not.sent", { title, why }), "error")
        throw err
      }
    },
    [state, messages, me, send, roomId, title, code, ch]
  )
  const retry = useCallback(async (): Promise<number> => {
    throw new Error(t("live.home.open.to.retry"))
  }, [])
  const discard = useCallback((key: number) => void changeUnsent(roomId, (list) => list.filter((p) => p.key !== key)), [roomId])

  const run = useMemo(
    (): Run => ({ code, roomId, me, isOwner, ch, state, messages, roster, requests, send, post, retry, discard, refreshRequests, refreshRoster, foldFrom, older, keepDocLines }),
    [code, roomId, me, isOwner, ch, state, messages, roster, requests, send, post, retry, discard, refreshRequests, refreshRoster, foldFrom, older, keepDocLines]
  )

  useLayoutEffect(() => publishHome(code, gone ? null : { channel: summary, run }), [code, summary, run, gone])
  useLayoutEffect(() => () => publishHome(code, null), [code])
  return null
})
