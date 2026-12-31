import { unticked } from "@kiwi/core/state.ts"

export interface Box {
  label: string
  done: boolean
  listed: boolean
  at: number
  line: number
}

export interface BoxMark {
  labels: readonly string[]
  at: number
  on: boolean
}

type Unplaced = { box: string; why: "gone" | "twice" }

const BOX = /^(\s*[-*+]\s+\[)([ xX])(\]\s+)(.*?)(\s*)$/
const HEADING = /^#{1,6}\s/
const DONE_HEADING = /^#{1,6}\s+done\b/i

export const evenLines = (text: string): string => text.replace(/\r\n?/g, "\n").trim()
export const sameWords = (a: string, b: string): boolean => unticked(evenLines(a)) === unticked(evenLines(b))

export function boxesIn(text: string): Box[] {
  const all: Box[] = []
  let under = false
  for (const [line, words] of text.split("\n").entries()) {
    if (HEADING.test(words)) under = DONE_HEADING.test(words)
    const [, , mark, , label] = BOX.exec(words) ?? []
    if (label !== undefined) all.push({ label, done: mark !== " ", listed: under, at: all.length, line })
  }
  return all.some((b) => b.listed) ? all : all.map((b) => ({ ...b, listed: true }))
}

const labelsOf = (boxes: readonly Box[]): string[] => boxes.map((b) => b.label)

export const markOf = (boxes: readonly Box[], at: number, on: boolean): BoxMark => ({ labels: labelsOf(boxes), at, on })

export function markedBox(boxes: readonly Box[], { labels, at }: BoxMark): Box | Unplaced {
  const label = labels[at] ?? ""
  const same = boxes.filter((b) => b.label === label)
  const only = same[0]
  if (!only) return { box: label, why: "gone" }
  if (same.length === 1 && labels.filter((l) => l === label).length === 1) return only
  const unmoved = labels.length === boxes.length && boxes.every((b, i) => b.label === labels[i])
  return (unmoved ? boxes[at] : undefined) ?? { box: label, why: "twice" }
}

export function placeMark(text: string, mark: BoxMark): { text: string } | Unplaced {
  const box = markedBox(boxesIn(text), mark)
  if ("why" in box) return box
  if (box.done === mark.on) return { text }
  const tick = (words: string) => words.replace(BOX, (_, lead: string, _was: string, gap: string, label: string, end: string) => `${lead}${mark.on ? "x" : " "}${gap}${label}${end}`)
  return {
    text: text
      .split("\n")
      .map((words, line) => (line === box.line ? tick(words) : words))
      .join("\n"),
  }
}

export function applyMarks(text: string, marks: readonly BoxMark[]): string {
  return marks.reduce((now, mark) => {
    const placed = placeMark(now, mark)
    return "text" in placed ? placed.text : now
  }, text)
}

export function carryBoxes(from: string, now: string, onto: string): string | null {
  if (!sameWords(from, now)) return null
  const was = boxesIn(evenLines(from))
  let next = onto
  for (const box of boxesIn(evenLines(now))) {
    if (was[box.at]?.done === box.done) continue
    const placed = placeMark(next, markOf(was, box.at, box.done))
    if ("why" in placed) return null
    next = placed.text
  }
  return next
}
