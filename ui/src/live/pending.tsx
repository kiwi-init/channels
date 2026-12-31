import { memo, useEffect, useLayoutEffect, useMemo, useState } from "react"

import { decodeJoinCode } from "@kiwi/core/join-code.ts"
import type { PendingJoin } from "@kiwi/channel/store.ts"
import { t } from "~/i18n/i18n"
import { inviteOwner } from "~/live/invites"
import { hearJoin, type JoinNews } from "~/live/pending-joins"
import { closeOpened, publish } from "~/live/store"
import type { Channel } from "~/model"

const sameNews = (a: JoinNews, b: JoinNews): boolean => JSON.stringify(a) === JSON.stringify(b)

function waitingOn(news: JoinNews): Pick<NonNullable<Channel["waiting"]>, "state" | "problem"> {
  switch (news.kind) {
    case "failing":
      return { state: "waiting", problem: t("live.pending.check.failed") }
    case "waiting":
    case "unreachable":
    case "declined":
      return { state: news.kind }
  }
}

export function pendingTitle(code: string): string {
  const owner = inviteOwner(code)
  if (owner) return t("live.pending.title.owner", { owner })
  try {
    return t("live.pending.title.code", { id: decodeJoinCode(code).roomId.slice(0, 4).toUpperCase() })
  } catch {
    return t("live.pending.title")
  }
}

export const OpenPending = memo(function OpenPending({ pending }: { pending: PendingJoin }) {
  return <OpenRequest key={`${pending.code} ${pending.requestId}`} pending={pending} />
})

function OpenRequest({ pending }: { pending: PendingJoin }) {
  const [verify, setVerify] = useState("")
  const [news, setNews] = useState<JoinNews>({ kind: "waiting", code: null })
  const [since] = useState(() => Date.now())
  const [owner] = useState(() => inviteOwner(pending.code))
  const code = pending.code

  useEffect(
    () =>
      hearJoin(pending, (next) => {
        setNews((was) => (sameNews(was, next) ? was : next))
        if (next.kind === "waiting") setVerify(next.code ?? "")
      }),
    [pending]
  )

  const channel = useMemo(
    (): Channel => ({
      code,
      title: pendingTitle(code),
      youOwn: false,
      you: pending.identity.name,
      repos: [],
      rooms: [],
      directs: [],
      theirs: [],
      people: [],
      nicknames: new Map(),
      messages: [],
      tasks: [],
      taskGroups: [],
      asks: [],
      connection: "live",
      waiting: { code: verify, since, ...waitingOn(news), ...(owner ? { owner } : {}) },
    }),
    [code, pending.identity.name, verify, since, news, owner]
  )

  useLayoutEffect(() => publish({ code, channel, run: null }), [code, channel])
  useLayoutEffect(() => () => closeOpened(code), [code])
  return null
}
