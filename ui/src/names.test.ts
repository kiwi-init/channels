import { describe, expect, test } from "bun:test"
import type { Person } from "~/model"
import { devicesOf, onePerPerson, roomPeople, seatRoot, toldApart, type Namesake } from "~/names"

const person = (name: string, more: Partial<Person> = {}): Person => ({ name, kind: "human", owner: false, you: false, presence: "online", ...more })

const people = [person("jow", { owner: true }), person("jow-2", { seatOf: "jow" }), person("tia"), person("tia-2", { seatOf: "tia" }), person("ana", { kind: "agent" })]

describe("a private room's picker shows each person once, whatever devices they're on (T1046)", () => {
  test("a person's other devices fold into them, and the devices' own seats point at the person", () => {
    const channel = { you: "jow", people: people.map((p) => (p.name === "jow" ? { ...p, you: true } : p)) }
    expect(roomPeople(channel).map((p) => p.name)).toEqual(["tia", "ana"])
    expect(seatRoot(channel, "tia-2")).toBe("tia")
    expect(seatRoot(channel, "ana")).toBe("ana")
  })

  test("from a phone, the person's own desktop seat isn't offered as someone else", () => {
    const channel = { you: "jow-2", people: people.map((p) => (p.name === "jow-2" ? { ...p, you: true } : p)) }
    expect(roomPeople(channel).map((p) => p.name)).toEqual(["tia", "ana"])
    expect(seatRoot(channel, channel.you)).toBe("jow")
  })
})

describe("one person, however many devices (T1386)", () => {
  test("a device's seat is listed once, under its person", () => {
    const people = [person("ana"), person("ana-2", { seatOf: "ana" }), person("bo")]
    expect(onePerPerson(people).map((p) => p.name)).toEqual(["ana", "bo"])
    expect(devicesOf(people, { name: "ana" }).map((p) => p.name)).toEqual(["ana", "ana-2"])
    expect(devicesOf(people, { name: "bo" })).toEqual([])
  })

  test("the person is you, and online, if any of their devices is", () => {
    const [ana] = onePerPerson([person("ana"), person("ana-2", { seatOf: "ana", you: true, presence: "online" })])
    expect(ana?.you).toBe(true)
    expect(ana?.presence).toBe("online")
  })
})

describe("agents that share a name are told apart", () => {
  const auditor = (name: string, more: Partial<Namesake> = {}): Namesake => ({ name, display: "Auditor", from: 0, until: Infinity, ...more })
  const said = (...agents: Namesake[]) => Object.fromEntries(toldApart(agents))

  test("by the model each one runs, and an agent with its own name isn't touched", () => {
    expect(
      said(
        auditor("a", { model: "claude-opus-5-6" }),
        auditor("b", { model: "gpt-6.3-astra", display: "auditor" }),
        auditor("c", { harness: "Gemini CLI" }),
        auditor("d", { display: "Builder", model: "opus" })
      )
    ).toEqual({ a: "Auditor (Opus)", b: "auditor (GPT)", c: "Auditor (Gemini CLI)" })
  })

  test("by a number too, oldest first, when the model is the same", () => {
    expect(said(auditor("late", { model: "opus", from: 5 }), auditor("early", { model: "opus", from: 1 }), auditor("other", { model: "gpt-5" }))).toEqual({
      early: "Auditor 1 (Opus)",
      late: "Auditor 2 (Opus)",
      other: "Auditor (GPT)",
    })
  })

  test("by the model's full name when two run the same family", () => {
    expect(said(auditor("a", { model: "claude-opus-5-6" }), auditor("b", { model: "claude-opus-5-5" }), auditor("c", { model: "gemini-3.1-pro" }))).toEqual({
      a: "Auditor (Opus 5.6)",
      b: "Auditor (Opus 5.5)",
      c: "Auditor (Gemini)",
    })
  })

  test("by handle when nothing says what they run", () => {
    expect(said(auditor("shy-otter"), auditor("calm-fox"))).toEqual({ "shy-otter": "Auditor (shy-otter)", "calm-fox": "Auditor (calm-fox)" })
  })

  test("one that took over after the other had ended keeps the plain name", () => {
    expect(said(auditor("old", { model: "opus", until: 4 }), auditor("new", { model: "opus", from: 5 }))).toEqual({})
    expect(Object.keys(said(auditor("old", { model: "opus", until: 6 }), auditor("new", { model: "gpt-5", from: 5 })))).toEqual(["old", "new"])
  })
})
