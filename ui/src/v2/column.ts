import { gripKey } from "~/v2/parts"

export interface ColumnSize {
  icons: boolean
  width: number
}

export interface ColumnLimits {
  icons: number
  min: number
  start: number
  max: number
  step: number
  snap: number
}

const ROOT_PX = 16
const SNAP = 40
const COLUMN = { icons: 48, min: 200, start: 232, max: 440, step: 8 }

export function columnAt(rootPx: number): ColumnLimits {
  const scale = rootPx / ROOT_PX
  const min = Math.round(COLUMN.min * scale)
  return { icons: Math.round(COLUMN.icons * scale), min, start: Math.max(COLUMN.start, min), max: Math.max(COLUMN.max, min), step: COLUMN.step, snap: min - SNAP }
}

export const fitColumn = (width: number, { min, max }: Pick<ColumnLimits, "min" | "max">): number => Math.round(Math.min(max, Math.max(min, width)))

export const shownWidth = (size: ColumnSize, limits: ColumnLimits): number => (size.icons ? limits.icons : size.width)

export function dragColumn(from: ColumnSize, by: number, limits: ColumnLimits): ColumnSize {
  if (by === 0) return from
  const wanted = shownWidth(from, limits) + by
  if (wanted < limits.snap) return { icons: true, width: from.width }
  return { icons: false, width: fitColumn(from.icons ? Math.max(from.width, wanted) : wanted, limits) }
}

export function columnKey(key: string, from: ColumnSize, limits: ColumnLimits): ColumnSize | null {
  if (key === "Enter") return { ...from, icons: !from.icons }
  if (key === "Home") return { ...from, icons: true }
  if (from.icons && key === "ArrowLeft") return { ...from, icons: false }
  if (from.icons && key === "ArrowRight") return from
  if (key === "ArrowRight" && from.width <= limits.min) return { ...from, icons: true }
  const width = gripKey(key, from.width, limits)
  return typeof width === "number" ? { icons: false, width } : null
}

const WIDTH_KEY = "kiwi:v2:column"
const ICONS_KEY = "kiwi:v2:column:icons"

export function storedColumn(): ColumnSize {
  try {
    return { icons: localStorage.getItem(ICONS_KEY) === "1", width: Number(localStorage.getItem(WIDTH_KEY)) || COLUMN.start }
  } catch {
    // Storage can be off: the panel starts at its usual size.
    return { icons: false, width: COLUMN.start }
  }
}

export function keepColumn(size: ColumnSize): void {
  try {
    localStorage.setItem(WIDTH_KEY, String(size.width))
    localStorage.setItem(ICONS_KEY, size.icons ? "1" : "0")
  } catch {
    // Storage can be off: the new size holds until the app closes.
  }
}
