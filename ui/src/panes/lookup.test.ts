import { expect, test } from "bun:test"
import { DEMO_CHANNEL } from "~/demo/data"
import { keptLookup } from "~/panes/engine"

test("a lookup stays the same one while every answer it gave is the same", () => {
  const keep = keptLookup()
  const channel = DEMO_CHANNEL
  const task = channel.tasks[0]!
  const other = channel.tasks[1]!
  const find = keep(channel)
  expect(find.task(task.id)).toBe(task)
  expect(find.person("nobody-by-this-name")).toBeUndefined()
  const elsewhere = { ...channel, tasks: channel.tasks.map((t) => (t.id === other.id ? { ...t } : t)), messages: [] }
  expect(keep(elsewhere)).toBe(find)
  expect(find.task(other.id)).toBe(elsewhere.tasks[1]!)
  const changed = { ...elsewhere, tasks: elsewhere.tasks.map((t) => (t.id === task.id ? { ...t } : t)) }
  const next = keep(changed)
  expect(next).not.toBe(find)
  expect(next.task(task.id)).toBe(changed.tasks[0]!)
  expect(next.person("nobody-by-this-name")).toBeUndefined()
  const joined = { ...changed, people: [...changed.people, { ...changed.people[0]!, name: "nobody-by-this-name" }] }
  expect(keep(joined)).not.toBe(next)
})
