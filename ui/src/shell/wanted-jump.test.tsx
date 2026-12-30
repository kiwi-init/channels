import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { act, useLayoutEffect, useState } from "react"
import { createRoot } from "react-dom/client"

import type { Jump } from "~/chat/search-box"
import { dropMessage, openMessage, wantedNow } from "~/live/open-message"
import type { Actions, Channel, Message, Where } from "~/model"
import { ActContext, NavContext, navigate, startNav, type Go, type Nav } from "~/nav"
import { useWantedJump } from "~/shell/wanted-jump"
import { wrote } from "~/words"

const container = () => ({
  nodeType: 1,
  tagName: "DIV",
  nodeName: "DIV",
  namespaceURI: "http://www.w3.org/1999/xhtml",
  addEventListener() {},
  removeEventListener() {},
  ownerDocument: { addEventListener() {}, removeEventListener() {}, defaultView: { HTMLIFrameElement: class {}, document: { activeElement: null } } },
})

const saved = { window: Reflect.get(globalThis, "window"), act: Reflect.get(globalThis, "IS_REACT_ACT_ENVIRONMENT") }

beforeAll(() => {
  Reflect.set(globalThis, "window", globalThis)
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)
})

afterAll(() => {
  Reflect.set(globalThis, "window", saved.window)
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", saved.act)
})

const msg = (seq: number, room: string): Message => ({
  seq,
  from: "jow",
  at: seq * 1000,
  text: wrote(`message ${seq}`),
  where: { kind: "room", room },
})

const makeChannel = (messages: Message[], since: number | undefined): Channel =>
  ({
    code: "c",
    title: "c",
    youOwn: true,
    you: "jow",
    repos: [],
    rooms: [
      { id: "general", name: "general", unread: 0, mentions: 0 },
      { id: "ops", name: "ops", unread: 0, mentions: 0 },
    ],
    directs: [],
    theirs: [],
    people: [],
    nicknames: new Map(),
    messages,
    since,
    tasks: [],
    taskGroups: [],
    asks: [],
    connection: "live",
  }) as unknown as Channel

describe("useWantedJump across rooms (#3589)", () => {
  test("delivers the jump on the destination room's very first render so the feed keeps the fetched history page held", async () => {
    const oldTarget = msg(10, "ops")
    const tail = [msg(500, "general"), msg(501, "ops")]
    let heldTo: number | null = null
    let releasedToOnMount = false
    const opsJumps: (Jump | null)[] = []
    let setJumpCalls = 0
    let goCalls = 0
    let bump = () => {}

    function FeedProbe({ room, jump, holdEarlier }: { room: string; jump: Jump | null; holdEarlier: (code: string, who: string, seq: number | null) => void }) {
      if (room === "ops") opsJumps.push(jump)
      useLayoutEffect(() => {
        if (room === "ops" && !jump) {
          releasedToOnMount = true
          holdEarlier("c", "to", null)
        }
      }, [room, jump, holdEarlier])
      return null
    }

    function Harness() {
      const [channel, setChannel] = useState<Channel>(() => makeChannel(tail, 500))
      const [nav, setNav] = useState<Nav>(() => startNav("c"))
      const [jump, setJump] = useState<Jump | null>(null)
      const [, setTicks] = useState(0)
      bump = () => setTicks((n) => n + 1)

      const actions = {
        earlierTo: async (_code: string, seq: number) => {
          heldTo = seq
          setChannel(makeChannel([oldTarget, ...tail], 1))
          return true
        },
        holdEarlier: (_code: string, who: string, seq: number | null) => {
          if (who === "to") heldTo = seq
        },
      } as unknown as Actions

      const go = (step: Go) => {
        goCalls++
        setNav((cur) => navigate(cur, step))
      }

      return (
        <NavContext.Provider value={nav}>
          <ActContext.Provider value={{ actions, go, toast: () => {} }}>
            <Shell channel={channel} nav={nav} jump={jump} setJump={setJump} holdEarlier={actions.holdEarlier} />
          </ActContext.Provider>
        </NavContext.Provider>
      )
    }

    function Shell({
      channel,
      nav,
      jump,
      setJump,
      holdEarlier,
    }: {
      channel: Channel
      nav: Nav
      jump: Jump | null
      setJump: (j: Jump) => void
      holdEarlier: (code: string, who: string, seq: number | null) => void
    }) {
      let rendering = true
      const trackedSetJump = (next: Jump) => {
        expect(rendering).toBe(false)
        setJumpCalls++
        setJump(next)
      }
      const activeJump = useWantedJump(channel, jump, trackedSetJump, (m: Pick<Message, "where" | "aside">): Where => m.where)
      rendering = false
      const room = nav.where.kind === "room" ? nav.where.room : "general"
      return <FeedProbe key={room} room={room} jump={activeJump} holdEarlier={holdEarlier} />
    }

    const root = createRoot(container() as unknown as HTMLElement)
    await act(async () => root.render(<Harness />))

    await act(async () => {
      openMessage("c", 10)
    })

    expect(heldTo).toBe(10)
    expect(releasedToOnMount).toBe(false)
    expect(opsJumps.length).toBeGreaterThanOrEqual(1)
    expect(opsJumps[0]?.m.seq).toBe(10)
    expect(new Set(opsJumps).size).toBe(1)
    expect(setJumpCalls).toBe(1)
    expect(goCalls).toBe(1)
    expect(wantedNow()).toBeNull()

    await act(async () => bump())
    expect(goCalls).toBe(1)

    await act(async () => root.unmount())
    const leftover = wantedNow()
    if (leftover) dropMessage(leftover)
  })
})
