import type { Msg } from "~/i18n/en"
import { addWords } from "~/i18n/i18n"

const words = {
  "shell.channel.specs": "Specs",
  "shell.channel.agents": "Agents",
  "shell.channel.github.red": "An open pull request's checks failed",
  "shell.channel.github.open": "{prs} open pull requests, {issues} open issues",
  "shell.channel.github": "GitHub",
  "shell.channel.needs.you": "Needs you",
  "shell.channel.connecting": "Connecting…",
  "shell.channel.reconnecting": "Reconnecting…",
  "shell.sidebar.people": "People",
  "shell.sidebar.invite.people": "Invite people",
  "shell.sidebar.add.agent": "Add an agent",
  "shell.sidebar.others": "Others' direct messages",
  "shell.sidebar.offline.ago": "offline · {ago}",
  "shell.sidebar.away": "away",
  "shell.sidebar.online": "online",
  "shell.sidebar.unarmed.short": "listener not armed",
  "shell.sidebar.unarmed": "listener not armed: {why}",
  "shell.sidebar.left.channel": "Left the channel",
  "shell.sidebar.left": "left",
  "shell.sidebar.your.profile": "Your profile",
  "shell.sidebar.you": "you",
  "shell.sidebar.mark.read": "Mark as read",
  "shell.rail.close.window": "Close window",
  "panes.now": "Now",
  "shell.rail.close": "Close",
  "shell.rail.minimize.window": "Minimize window",
  "shell.rail.minimize": "Minimize",
  "shell.rail.maximize.window": "Maximize window",
  "shell.rail.maximize": "Maximize",
  "shell.rail.restore.window": "Restore window",
  "shell.rail.restore": "Restore",
} as const satisfies Record<string, Msg>

addWords(words)

export default words
