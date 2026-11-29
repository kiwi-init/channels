import { expect, test } from "bun:test"
import { sightMemo } from "~/live/sight"

interface Source {
  tasks: readonly string[]
  people: readonly string[]
  code: string
}

const source = (over: Partial<Source> = {}): Source => ({ tasks: ["a"], people: ["win"], code: "c1", ...over })

test("the value is kept while every field it read is the same", () => {
  const memo = sightMemo<Source, string>()
  let built = 0
  const page = (s: Source) => memo(s, (seen) => `${++built}:${seen.tasks.join(",")}`, [])
  const first = source()
  expect(page(first)).toBe("1:a")
  expect(page({ ...first, people: ["ann"], code: "c2" })).toBe("1:a")
  expect(page({ ...first, tasks: ["a", "b"] })).toBe("2:a,b")
})

test("a changed dependency builds it again", () => {
  const memo = sightMemo<Source, number>()
  let built = 0
  const first = source()
  expect(memo(first, () => ++built, [1])).toBe(1)
  expect(memo(first, () => ++built, [1])).toBe(1)
  expect(memo(first, () => ++built, [2])).toBe(2)
})

test("a field read later is read from the newest source, and counts from then on", () => {
  const memo = sightMemo<Source, () => string>()
  const first = source()
  const late = memo(first, (seen) => () => seen.code, [])
  const second = { ...first, code: "c2" }
  expect(memo(second, (seen) => () => seen.code, [])).toBe(late)
  expect(late()).toBe("c2")
  const third = { ...second, code: "c3" }
  const next = memo(third, (seen) => () => seen.code, [])
  expect(next).not.toBe(late)
  expect(next()).toBe("c3")
})

test("spreading the source reads all of it", () => {
  const memo = sightMemo<Source, Source>()
  const first = source()
  const copy = memo(first, (seen) => ({ ...seen }), [])
  expect(copy).toEqual(first)
  expect(memo(first, (seen) => ({ ...seen }), [])).toBe(copy)
  expect(memo({ ...first }, (seen) => ({ ...seen }), [])).not.toBe(copy)
})
