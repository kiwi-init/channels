import { whenLandedOrClosed } from "~/live/store"

const going = new Set<string>()

async function once(code: string, key: string, send: () => Promise<number>): Promise<void> {
  if (going.has(key)) return
  going.add(key)
  try {
    await whenLandedOrClosed(code, await send())
  } finally {
    going.delete(key)
  }
}

export const answerOnce = (code: string, id: string, send: () => Promise<number>): Promise<void> => once(code, `${code}:${id}`, send)

export const overruleOnce = (code: string, id: string, send: () => Promise<number>): Promise<void> => once(code, `${code}:overrule:${id}`, send)
