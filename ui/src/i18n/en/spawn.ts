import type { Msg } from "~/i18n/en"
import { addWords } from "~/i18n/i18n"

const words = {
  "v2.spawn.failed": "Agent not started",
  "v2.spawn.role.not.set": "{name} is in, but without the role {role}: {why}. Set it from {name}'s menu",
  "v2.start.desktop.only": "Starting agents needs the Channels app on this computer.",
  "v2.start.needs.update": "Update the Channels app to start agents from here.",
  "v2.there.why.off": "That computer doesn't let your other computers start agents. Turn it on there first.",
  "v2.there.why.folder": "That folder can't be used on that computer. Pick a project's own folder.",
  "v2.there.why.taken": "An agent with that name was already started there. Try again.",
  "v2.there.why.invite": "That computer didn't accept the invite. Try again.",
  "v2.there.why.harness": "That agent isn't installed on that computer.",
  "v2.there.why.unknown": "That computer can't tell whether it started. Check the agents list before you try again.",
  "v2.there.why.stale": "The request got there too late, or the two computers' clocks differ. Try again.",
  "v2.there.why.update": "That computer runs a different version of Channels. Update both, then try again.",
  "v2.there.why.not.allowed": "That computer doesn't take requests from this one. Check that both are still in your devices.",
  "v2.there.why.no.answer": "That computer didn't answer. Check that it's on, online and runs the latest Channels.",
  "v2.there.why.failed": "Something went wrong on that computer. Try again.",
  "v2.there.why.newer": "A newer start of this agent took over, so it wasn't stopped. Stop it again if you still want to.",
  "v2.there.why.busy": "That computer has too many requests waiting. Try again in a minute.",
} as const satisfies Record<string, Msg>

addWords(words)

export default words
