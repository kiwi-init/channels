import { isJoinCode, loadMember } from "@kiwi/channel/store.ts"

export function boxOf(code: string): string {
  const member = loadMember(code)
  return member ? `${code}:${member.identity.pk}:` : `${code}:`
}

const WITHOUT_MEMBER = /^([^:]+):(?=\{|turn:)/

export function ownKey(key: string): string | null {
  const code = WITHOUT_MEMBER.exec(key)?.[1]
  if (code === undefined) return key
  if (!loadMember(code) && isJoinCode(code)) return null
  return `${boxOf(code)}${key.slice(code.length + 1)}`
}

let unkept = false

export const noteUnkept = (): void => void (unkept = true)

export function takeUnkept(): boolean {
  const was = unkept
  unkept = false
  return was
}

export function moveOver(on: Pick<Storage, "removeItem">, name: string, write: () => boolean): void {
  try {
    on.removeItem(name)
  } catch {
    // Storage is off: the write right after it says so.
  }
  if (!write()) noteUnkept()
}
