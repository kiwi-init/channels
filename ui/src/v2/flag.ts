const KEY = "kiwi:v2"

export function v2Wanted(search = location.search): boolean {
  const asked = new URLSearchParams(search).get("v2")
  try {
    if (asked === "0") localStorage.removeItem(KEY)
    else if (asked !== null) localStorage.setItem(KEY, "1")
    return localStorage.getItem(KEY) === "1"
  } catch {
    // Storage can be off (private windows, blocked site data): the address alone decides, for this load.
    return asked !== null && asked !== "0"
  }
}

export const V2_PALETTE = "kiwi:v2:palette"
