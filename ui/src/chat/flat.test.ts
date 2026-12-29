import { describe, expect, test } from "bun:test"

import { opensThread, replyNextAt, type RowPlace } from "~/chat/flat"
import type { Message, Where } from "~/model"

const general: Where = { kind: "room", room: "general" }
const main: RowPlace = { flat: false, inThread: false, older: false, spec: false }

describe("a flat main chat opens no side threads", () => {
  test("a row in the general room offers its thread when the feed is not flat", () => {
    expect(opensThread({ where: general }, main)).toBe(true)
  })

  test("no row offers a thread, a reply count or a thread menu item when the feed is flat", () => {
    expect(opensThread({ where: general }, { ...main, flat: true })).toBe(false)
    expect(opensThread({ where: { kind: "dm", with: "atlas" } }, { ...main, flat: true })).toBe(false)
  })

  test("rows already in a thread, older rows and spec rows never open one", () => {
    expect(opensThread({ where: general }, { ...main, inThread: true })).toBe(false)
    expect(opensThread({ where: general }, { ...main, older: true })).toBe(false)
    expect(opensThread({ where: general }, { ...main, spec: true })).toBe(false)
    expect(opensThread({ where: general, onSpec: 3 }, main)).toBe(false)
    expect(opensThread({ where: { kind: "task", task: 1 } }, main)).toBe(false)
  })
})

describe("a message whose only reply is the next line doesn't count it", () => {
  const row = (seq: number, more: Partial<Message> = {}) => ({ seq, from: "win", at: seq, where: general, ...more }) as Message
  const thread = (replies: number) => ({ replies, people: ["win"], last: 2 })

  test("the only reply right below hides the count", () => {
    expect(replyNextAt([row(1, { thread: thread(1) }), row(2, { replyTo: 1 })], 0)).toBe(true)
    expect(replyNextAt([row(1, { thread: thread(1) }), row(2, { inThread: 1 })], 0)).toBe(true)
  })

  test("more replies, or a reply further down, keep it", () => {
    expect(replyNextAt([row(1, { thread: thread(2) }), row(2, { replyTo: 1 })], 0)).toBe(false)
    expect(replyNextAt([row(1, { thread: thread(1) }), row(2), row(3, { replyTo: 1 })], 0)).toBe(false)
    expect(replyNextAt([row(1, { thread: thread(1) })], 0)).toBe(false)
  })
})
