import type { Msg } from "~/i18n/en"
import { addWords } from "~/i18n/i18n"

const words = {
  "v2.brand": "Channels",
  "v2.new.project": "New project",
  "v2.projects": "Projects",
  "v2.settings": "Settings",
  "v2.projects.empty": "No projects yet. Start one and tell its coordinator what you want.",
  "v2.project.needs": "{count} need you",
  "v2.threads": "Threads",
  "v2.threads.none": "No threads yet. Ask the coordinator for something and it starts one.",
  "v2.threads.done": "Done ({count})",
  "v2.state.needs": "Needs you",
  "v2.state.working": "Working",
  "v2.state.review": "In review",
  "v2.state.todo": "Up next",
  "v2.state.done": "Done",
  "v2.thread.checklist": "Checklist",
  "v2.palette.open": "Search",
  "v2.palette.search": "Search projects, threads and actions",
  "v2.palette.none": "No matches",
  "v2.palette.actions": "Actions",
  "v2.project.coordinator": "Coordinator: {name}",
  "v2.project.no.coordinator": "No coordinator yet",
  "v2.project.working": "{count} working",
  "v2.back": "Back to {name}",
  "v2.thread.steps": "{done} of {count} steps",
  "v2.switch": "Switch project",
  "v2.message.coordinator": "Tell {name}, your coordinator, what you want",
  "v2.message.agent": "Message {name} in this thread",
} as const satisfies Record<string, Msg>

addWords(words)

export default words
