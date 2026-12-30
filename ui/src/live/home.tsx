import "~/i18n/en/live-later"
import { memo, useCallback, useEffect, useLayoutEffect, useMemo } from "react"

import { useKnownChannels } from "@kiwi/channel/list.ts"
import { loadMember, type StoredMember } from "@kiwi/channel/store.ts"
import { useChannel } from "@kiwi/channel/use-channel.ts"
import { turnsOf } from "@kiwi/core/turns.ts"
import { useSecrets } from "@kiwi/secrets/secrets.ts"
import { homeOf } from "~/home"
import { t } from "~/i18n/i18n"
import { announce } from "~/kit/toasts"
import { inDoc, sendOptions } from "~/live/channel"
import { dmRoomOf } from "~/live/dm"
import { asksOf, factsOf, namesIn, peopleOf } from "~/live/map"
import { useTasksNow } from "~/live/tasks-now"
import { useStarting } from "~/live/starting"
import { useBoard } from "~/live/board"
import { usePinsHere } from "~/live/pins"
import { specAsksOf, specsOf } from "~/live/specs"
import { withReach } from "~/live/reach"
import { publishHome, type Run } from "~/live/store"
import { changeUnsent, newSendId, nextUnsentKey, openUnsent, returnUnsent, rowOf, unsentIn, withRow } from "~/live/unsent"
import { hasLeft } from "~/live/unsent-exit"
import { ownerOf } from "~/live/unsent-shelf"
import { aimed } from "~/live/lead-turns"
import { inRoom, overRelay } from "~/live/over-relay"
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
    arrived,
    send,
    refreshRequests,
    refreshRoster,
    foldFrom,
    older,
    keepDocLines,
    synced,
  } = useChannel(member, undefined, true)
  const messages = useMemo(() => withReach(reach, shown, state.openAsks), [reach, shown, state.openAsks])
  const me = member.identity.name
  const roomId = member.access.roomId
  const code = member.code
  const owner = ownerOf(roomId, member.identity.pk)
  useEffect(() => void openUnsent(member), [member])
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
        ...(ready && !arrived ? { behind: true as const } : {}),
      }),
    [code, title, lead, people, asks.asks, specs, tasks, nicknames, facts, turns, ready, arrived]
  )

  const post = useCallback(
    async (where: Where, text: string, extras: SendExtras): Promise<number> => {
      if (where.kind === "theirs") throw new Error(t("live.channel.theirs"))
      if (extras.held !== undefined && !unsentIn(owner).some((p) => p.id === extras.held)) throw new Error(t("live.channel.message.gone"))
      const body = text.trim()
      const opts = aimed(inDoc(state, me, where, extras), messages, [])
      const id = opts.id ?? opts.held ?? newSendId()
      const row = rowOf(where, body, id, unsentIn(owner).find((p) => p.id === id)?.key ?? nextUnsentKey(), opts)
      if (!hasLeft(owner, member.at)) changeUnsent(owner, (list) => withRow(list, row))
      const room = where.kind === "dm" ? dmRoomOf(state, me, where.with) : undefined
      return overRelay(member, row, {
        held: extras.held !== undefined,
        byItself: false,
        blockBack: false,
        send: async (stillGoes) => {
          const re = opts.replyTo ?? opts.inThread
          if (re !== undefined && re > 0) await (await import("~/live/where-is")).staysIn({ ch, me, messages, state }, re, where)
          stillGoes()
          return send(body, room ? inRoom(room, id, opts) : { ...sendOptions(state, messages, me, where, body, { ...opts, id }), ...(opts.images?.length ? { imgs: opts.images } : {}) })
        },
        refused: (words) => t("live.home.refused", { title, text: words }),
        failed: (_err, why) => announce(t("live.home.not.sent", { title, why }), "error"),
      })
    },
    [state, messages, me, send, owner, title, member, ch]
  )
  const retry = useCallback(async (): Promise<number> => {
    throw new Error(t("live.home.open.to.retry"))
  }, [])
  const discard = useCallback(
    async (key: number): Promise<void> => {
      const p = unsentIn(owner).find((x) => x.key === key)
      if (p && (await returnUnsent(owner, p.id, p.failed ?? t("chat.message.not.sent"))) === "kept") throw new Error(t("live.unsent.not.removed"))
    },
    [owner]
  )

  const takeBack = useCallback(async (): Promise<void> => {
    throw new Error(t("live.home.open.to.retry"))
  }, [])

  const run = useMemo(
    (): Run => ({ code, roomId, me, isOwner, synced, ch, state, messages, roster, requests, send, post, retry, discard, takeBack, refreshRequests, refreshRoster, foldFrom, older, keepDocLines }),
    [code, roomId, me, isOwner, synced, ch, state, messages, roster, requests, send, post, retry, discard, takeBack, refreshRequests, refreshRoster, foldFrom, older, keepDocLines]
  )

  useLayoutEffect(() => publishHome(code, gone ? null : { channel: summary, run }), [code, summary, run, gone])
  useLayoutEffect(() => () => publishHome(code, null), [code])
  return null
})
