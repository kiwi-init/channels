const KEY = "kiwi:v2"
const OFF = "kiwi:v2:off"

const shellMark = (): string | undefined => (typeof document === "undefined" ? undefined : document.documentElement.dataset.v2)

export function v2Wanted(search = location.search, mark = shellMark()): boolean {
  const asked = new URLSearchParams(search).get("v2") ?? mark ?? null
  try {
    if (asked === "0") localStorage.removeItem(KEY)
    else if (asked !== null) localStorage.setItem(KEY, "1")
    return localStorage.getItem(KEY) === "1" && localStorage.getItem(OFF) !== "1"
  } catch {
    // Storage can be off (private windows, blocked site data): the address alone decides, for this load.
    return asked !== null && asked !== "0"
  }
}

export function v2Offered(): boolean {
  try {
    return localStorage.getItem(KEY) === "1"
  } catch {
    // Storage can be off: with nothing kept, there is no look to switch, so no switch shows.
    return false
  }
}

export function v2LookOn(): boolean {
  try {
    return localStorage.getItem(OFF) !== "1"
  } catch {
    // Storage can be off: the new look stays as offered.
    return true
  }
}

export function setV2Look(on: boolean): void {
  try {
    if (on) localStorage.removeItem(OFF)
    else localStorage.setItem(OFF, "1")
  } catch {
    // Storage can be off: the switch can't be kept, and the reload shows the look as offered.
  }
  location.reload()
}

export const V2_PALETTE = "kiwi:v2:palette"

/** Whether this window shows v2, for the screens v1 keeps as they were before v2. Off where there is no page address (tests, workers). */
export const inV2 = (): boolean => typeof location !== "undefined" && v2Wanted()
