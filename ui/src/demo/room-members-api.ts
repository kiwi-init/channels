import type { Where } from "../model.ts"

declare global {
  interface Window {
    roomCheck: {
      update: (members: string[]) => void
      leave: (name: string, left: boolean) => void
      fail: (on: boolean) => void
      saved: string[][]
      hold: () => () => void
      visit: (where: Where) => void
      powers: (youOwn: boolean, youTrusted: boolean) => void
    }
  }
}
