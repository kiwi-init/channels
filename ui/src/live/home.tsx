import "~/i18n/en/live-later"
import { memo, useCallback, useLayoutEffect, useMemo, useState } from "react"

import { useKnownChannels } from "@kiwi/channel/list.ts"
import { loadMember, type StoredMember } from "@kiwi/channel/store.ts"
import { useChannel } from "@kiwi/channel/use-channel.ts"
import { sendsInTurn } from "@kiwi/app/send-order.ts"
import { useSecrets } from "@kiwi/secrets/secrets.ts"
import { homeOf } from "~/home"
import { t } from "~/i18n/i18n"
import { announce } from "~/kit/toasts"
import { dmNow, postLine } from "~/live/channel"
import { dmsOnce } from "~/live/dm"
import { asksOf, peopleOf } from "~/live/map"
import { useTasksNow } from "~/live/tasks-now"
import { useBoard } from "~/live/board"
import { usePinsHere } from "~/live/pins"
import { specAsksOf, specsOf } from "~/live/specs"
import { giveBackBlock, takeOutBlock } from "~/chat/doc/give-back"
import { withReach } from "~/live/reach"
import { publishHome, type Run } from "~/live/store"
import { changeUnsent, unsentToDraft } from "~/live/unsent"
import { useWakes } from "~/live/wakes"
import type { SendExtras, Where } from "~/model"
import { nicknamesOf } from "~/names"

export function HomeMembers({ except = null }: { except?: string | null }) {
  const { channels } = useSecrets()
  const members = useMemo(() => channels.flatMap((c) => (c.code && c.access && !c.relay ? (loadMember(c.code) ?? []) : [])).filter((m) => !m.relay), [channels])
  return members.filter((m) => m.code !== except).map((m) => <HomeMember key={m.code} member={m} />)
}

type Sender = Omit<Parameters<typeof postLine>[0], "refused" | "failed"> & { title: string }

export async function postFromHome({ title, ...from }: Sender, where: Where, text: string, extras: SendExtras): Promise<number> {
  const seq = await postLine(
    {
      ...from,
      refused: (words) => announce(t("live.home.refused", { title, text: words }), "error"),
      failed: (why) => announce(t("live.home.not.sent", { title, why }), "error"),
    },
    where,
    text,
    extras
  )
  changeUnsent(from.roomId, (list) => list.filter((p) => p.seq !== seq))
  return seq
}

const HomeMember = memo(function HomeMember({ member }: { member: StoredMember }) {
  const {
    ch,
    state,
    messages: shown,
    reach,
    roster,
    rosterIn,
    caughtUp,
    online,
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
  const people = useMemo(() => peopleOf(state, roster, online, me, wakes), [state, roster, online, me, wakes])
  const asks = useMemo(() => asksOf(state, messages, me, isOwner, requests, roster, pins), [state, messages, me, isOwner, requests, roster, pins])
  const tasks = useTasksNow(state, asks.held, me, messages)
  const board = useBoard(state)
  const specs = useMemo(() => specsOf(board, me), [board, me])
  const nicknames = useMemo(() => nicknamesOf(state.members.values()), [state.members])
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
        ...(ready ? {} : { loading: true as const }),
      }),
    [code, title, lead, people, asks.asks, specs, tasks, nicknames, ready]
  )

  const [dmOnce] = useState(dmsOnce)
  const [inTurn] = useState(sendsInTurn)
  const post = useCallback(
    (where: Where, text: string, opts: SendExtras): Promise<number> =>
      postFromHome({ ch, code, dmOnce, inTurn, me, messages, people, roomId, roster, send, settled: ready && rosterIn && caughtUp, state, title }, where, text, opts),
    [state, messages, me, send, roomId, title, code, ch, dmOnce, inTurn, people, roster, ready, rosterIn, caughtUp]
  )
  const settled = ready && rosterIn && caughtUp
  const dmHere = useCallback((where: Where) => dmNow({ me, people, roster, settled, state }, where), [me, people, roster, settled, state])
  const retry = useCallback(async (): Promise<number> => {
    throw new Error(t("live.home.open.to.retry"))
  }, [])
  const discard = useCallback((key: number) => unsentToDraft(roomId, key, giveBackBlock, takeOutBlock), [roomId])

  const run = useMemo(
    (): Run => ({ code, roomId, me, isOwner, ch, state, messages, roster, requests, send, post, dmNow: dmHere, retry, discard, refreshRequests, refreshRoster, foldFrom, older, keepDocLines }),
    [code, roomId, me, isOwner, ch, state, messages, roster, requests, send, post, dmHere, retry, discard, refreshRequests, refreshRoster, foldFrom, older, keepDocLines]
  )

  useLayoutEffect(() => publishHome(code, gone ? null : { channel: summary, run }), [code, summary, run, gone])
  useLayoutEffect(() => () => publishHome(code, null), [code])
  return null
})
