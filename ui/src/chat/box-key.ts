import { isJoinCode, loadMember, seatsIn } from "@kiwi/channel/store.ts"

export function boxOf(code: string): string {
  const member = loadMember(code)
  return member ? `${code}:${member.identity.pk}:` : `${code}:`
}

const WITHOUT_MEMBER = /^([^:]+):(?=\{|turn:)/

export function ownKey(key: string): string | null {
  const code = WITHOUT_MEMBER.exec(key)?.[1]
  if (code === undefined) return key
  const [pk] = seatsIn(code)
  if (pk === undefined) return isJoinCode(code) ? null : key
  return `${code}:${pk}:${key.slice(code.length + 1)}`
}

const WITH_MEMBER = /^([^:]+):([^:]+):(?=\{|turn:)/

export function isOpenBox(key: string): boolean {
  const [, code, pk] = WITH_MEMBER.exec(key) ?? []
  return code === undefined || pk === undefined || seatsIn(code).includes(pk)
}

export const boxesOf =
  (code: string, pk: string) =>
  (key: string): boolean =>
    key.startsWith(`${code}:${pk}:`) || WITHOUT_MEMBER.exec(key)?.[1] === code

let unkept = false

export const noteUnkept = (): void => void (unkept = true)

export function takeUnkept(): boolean {
  const was = unkept
  unkept = false
  return was
}
