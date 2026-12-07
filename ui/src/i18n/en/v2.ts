import type { Msg } from "~/i18n/en";
import { addWords } from "~/i18n/i18n";

const words = {
  "v2.brand": "Channels",
  "v2.new.project": "New project",
  "v2.projects": "Projects",
  "v2.recents": "Recent projects",
  "v2.settings": "Settings",
  "v2.projects.sub":
    "Each project has one coordinator. Tell it what you want, and it starts the agents.",
  "v2.projects.empty":
    "No projects yet. Start one and tell its coordinator what you want.",
  "v2.project.coordinator": "Coordinator: {name}",
  "v2.project.no.coordinator": "No coordinator yet",
  "v2.project.needs": "{count} need you",
  "v2.project.working": "{count} working",
  "v2.project.updated": "Updated {ago}",
  "v2.crumbs": "Where you are",
  "v2.decisions": "Needs you",
  "v2.threads": "Threads",
  "v2.threads.none":
    "No threads yet. Ask the coordinator for something and it starts one.",
  "v2.threads.done": "Done ({count})",
  "v2.instructions": "Instructions",
  "v2.instructions.none": "No instructions yet.",
  "v2.agents": "Agents",
  "v2.agents.none": "The coordinator starts agents when work needs them.",
  "v2.state.needs": "Needs you",
  "v2.state.working": "Working",
  "v2.state.review": "In review",
  "v2.state.todo": "Up next",
  "v2.state.done": "Done",
  "v2.thread.checklist": "Checklist",
  "v2.thread.checklist.none": "No steps yet.",
  "v2.thread.about": "About this thread",
  "v2.thread.started.by": "Started by",
  "v2.thread.updated": "Updated",
  "v2.thread.reviewer": "Reviewer",
  "v2.sidebar": "Show or hide the sidebar",
  "v2.project.quiet": "All quiet",
  "v2.project.lead": "coordinator",
  "v2.thread.model": "Model",
  "v2.decision.options": "{count} options",
  "v2.message.coordinator": "Tell {name}, your coordinator, what you want",
  "v2.message.agent": "Message {name} in this thread",
} as const satisfies Record<string, Msg>;

addWords(words);

export default words;
