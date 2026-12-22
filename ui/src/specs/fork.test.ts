import { describe, expect, test } from "bun:test"

import type { Kit } from "@kiwi/core/kits.ts"
import type { Turn } from "@kiwi/core/turns.ts"

import type { Message, Task } from "~/model"
import { forkAsk, pointOf, seatsIn, specSeats } from "~/specs/fork"
import { retuned } from "~/v2/model-pick"
import { wrote } from "~/words"

const task = (id: number, owner?: string): Task => ({
  id,
  title: wrote(`task ${id}`),
  status: "doing",
  createdBy: "lead",
  createdAt: 0,
  updatedAt: 0,
  notes: [],
  rounds: [],
  history: [],
  archived: false,
  ...(owner ? { owner } : {}),
})
const turn = (seq: number, seat: string, at: number, commit: string | null): Turn => ({ seq, at, seat, session: `s${seq}`, commit })
const said = (seq: number, from: string, room: string, text: string) => ({ seq, from, at: seq, where: { kind: "room", room }, text: wrote(text) }) as unknown as Message

const CODEX: Kit = {
  models: [
    { id: "big", label: "Big", efforts: ["low", "medium", "ultra"] },
    { id: "small", label: "Small", efforts: ["low", "medium"] },
    { id: "plain", label: "Plain", efforts: [] },
  ],
  efforts: [
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium" },
    { id: "ultra", label: "Ultra" },
  ],
  model: "big",
  effort: "ultra",
}

describe("Fork from here (T104)", () => {
  test("changing only the model forks with an effort that model takes, or none", () => {
    const from = { from: "spec:1", at: 5, commit: "aaaaaaa" }
    const asked = (model?: string) => forkAsk(CODEX, { folder: " ~/code/todo ", harness: "codex", ...(model ? retuned(CODEX, {}, model) : {}) }, from)
    const same = { ...from, folder: "~/code/todo", harness: "codex" as const }
    expect(asked()).toEqual({ ...same, model: "big", effort: "ultra" })
    expect(asked("small")).toEqual({ ...same, model: "small", effort: "medium" })
    expect(asked("plain")).toEqual({ ...same, model: "plain" })
  })

  test("the point is the last commit a seat on the spec's tasks recorded by then", () => {
    const channel = { tasks: [task(1, "fox"), task(2, "owl"), task(3, "elk")], lead: "lead", turns: [turn(1, "fox", 100, "aaaaaaa"), turn(2, "elk", 150, "bbbbbbb"), turn(3, "owl", 300, "ccccccc")] }
    const spec = { tasks: [1, 2] }
    expect([...specSeats(channel, spec)].sort()).toEqual(["fox", "lead", "owl"])
    expect(pointOf(channel, spec, 200)?.commit).toBe("aaaaaaa")
    expect(pointOf(channel, spec, 300)?.commit).toBe("ccccccc")
    expect(pointOf({ ...channel, turns: undefined }, spec, 300)).toBeNull()
  })

  test("a fork's seats are the agent its kickoff names and whoever else talks in it, not you", () => {
    const messages = [
      said(1, "jow", "fork0001", "@lucid-koala this room forks #history"),
      said(2, "jow", "fork0001", "@someone-else look"),
      said(3, "otter", "fork0001", "on it"),
      said(4, "fox", "general", "hi"),
    ]
    expect([...seatsIn({ messages, you: "jow" }, "fork0001")].sort()).toEqual(["lucid-koala", "otter"])
  })
})
