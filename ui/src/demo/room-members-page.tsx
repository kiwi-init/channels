import { useCallback, useEffect, useRef, useState } from "react"
import "~/i18n/en/modals"
import type {} from "./room-members-api.ts"
import { createRoot } from "react-dom/client"
import "~/styles/tokens.css"
import "~/styles/base.css"
import "~/styles/shell.css"
import "~/styles/settings.css"
import "~/styles/v2.css"
import { useDemo } from "./provider.tsx"
import type { Channel } from "../model.ts"
import { LookContext } from "../kit/look.ts"
import { RoomsPage } from "../v2/rooms.tsx"
import { AppContext, navigate, startNav, type Go, type Nav } from "../nav.ts"
import { whereKey } from "../places.ts"

const saved: string[][] = []

function Page() {
  const demo = useDemo("full", "kiwi")
  const [channel, setChannel] = useState<Channel>(() => {
    const c = demo.channel
    if (!c) throw new Error("missing demo channel")
    return {
      ...c,
      people: [
        ...c.people.filter((p) => ["jow", "maya", "atlas", "win", "pixel"].includes(p.name)),
        { name: "maya-phone", kind: "human", owner: false, you: false, seatOf: "maya", presence: "online", lastSeen: Date.now(), joined: Date.now(), messages: 0 },
      ],
      rooms: [{ id: "probe", name: "launch-plan", unread: 0, mentions: 0, members: ["jow", "maya-phone", "atlas", "scout"] }],
    }
  })
  const [fail, setFail] = useState(false)
  const leaving = useRef<Promise<void>>(undefined)
  const [nav, setNav] = useState<Nav>(() => ({ ...startNav(demo.channel?.code ?? null), where: { kind: "room", room: "probe" } }))
  const go = useCallback((to: Go) => setNav((was) => navigate(was, to)), [])
  useEffect(() => {
    window.roomCheck = {
      saved,
      hold: () => {
        const held = Promise.withResolvers<void>()
        leaving.current = held.promise
        return held.resolve
      },
      visit: (where) => go({ to: "where", where, replace: true }),
      powers: (youOwn, youTrusted) => setChannel((c) => ({ ...c, youOwn, youTrusted })),
      update: (members) => setChannel((c) => ({ ...c, rooms: c.rooms.map((r) => ({ ...r, members })) })),
      leave: (name, left) => setChannel((c) => ({ ...c, people: c.people.map((p) => (p.name === name ? { ...p, left } : p)) })),
      fail: setFail,
    }
  }, [go])
  const app = {
    ...demo,
    channel,
    actions: {
      ...demo.actions,
      setRoomMembers: async (_code: string, _id: string, members: string[]) => {
        saved.push(members)
        if (fail || members.some((name) => !channel.people.some((p) => p.name === name && !p.left))) return false
        setChannel((c) => ({ ...c, rooms: c.rooms.map((r) => ({ ...r, members: ["jow", ...members] })) }))
        return true
      },
      leaveRoom: async (_code: string, id: string) => {
        if (fail) return false
        await leaving.current
        setChannel((c) => ({ ...c, rooms: c.rooms.filter((r) => r.id !== id) }))
        return true
      },
    },
  }
  return (
    <AppContext.Provider value={{ app, nav, go, toast: () => {} }}>
      <LookContext value="logos">
        <main className="v2-sheet" data-place={whereKey(nav.where)}>
          <RoomsPage channel={channel} />
        </main>
      </LookContext>
    </AppContext.Provider>
  )
}

const root = document.getElementById("root")
if (!root) throw new Error("missing root")
document.documentElement.dataset.ui = "v2"
createRoot(root).render(<Page />)
