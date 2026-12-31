import { DEMO_ACCOUNT, DEMO_CHANNEL, DEMO_PREFS, DEMO_TILES } from "~/demo/data"
import { withSpecs } from "~/demo/specs"
import type { Actions } from "~/model"
import { startNav, type Act, type Ctx } from "~/nav"

const actions = new Proxy({} as Actions, { get: () => () => Promise.resolve(null) })

const go = () => {}
const toast = () => {}

export function act(): Act {
  return { actions, go, toast }
}

export function appContext(): Ctx {
  return {
    app: {
      account: DEMO_ACCOUNT,
      channels: DEMO_TILES,
      home: [],
      channel: withSpecs(DEMO_CHANNEL),
      prefs: DEMO_PREFS,
      harnesses: [],
      personas: [],
      ownPersonalities: [],
      computer: null,
      actions,
    },
    nav: startNav("kiwi"),
    go,
    toast,
  }
}
