const CODE = /^[A-Za-z0-9._~-]+$/

function decode(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    // A stray % is not an escape; the raw text is still checked against the code pattern.
    return text
  }
}

export function inviteCode(text: string): string | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  const link = /^kiwi:\/\/join\/([^?#\s]+)/i.exec(trimmed)
  const raw = link ? link[1] : /^https?:\/\/\S*#/i.test(trimmed) ? trimmed.slice(trimmed.lastIndexOf("#") + 1) : trimmed
  const code = decode(raw ?? "").replace(/\/+$/, "")
  return CODE.test(code) ? code : null
}
