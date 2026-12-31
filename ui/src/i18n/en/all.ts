import { en } from "~/i18n/en"
import chatBox from "~/i18n/en/chat-box"
import chatLater from "~/i18n/en/chat-later"
import chatMessage from "~/i18n/en/chat-message"
import chatView from "~/i18n/en/chat-view"
import githubLater from "~/i18n/en/github-later"
import kitLater from "~/i18n/en/kit-later"
import kitView from "~/i18n/en/kit-view"
import liveLater from "~/i18n/en/live-later"
import liveView from "~/i18n/en/live-view"
import modals from "~/i18n/en/modals"
import needs from "~/i18n/en/needs"
import settings from "~/i18n/en/settings"
import shellLater from "~/i18n/en/shell-later"
import shellView from "~/i18n/en/shell-view"
import spawn from "~/i18n/en/spawn"
import specs from "~/i18n/en/specs"
import usage from "~/i18n/en/usage"
import v2 from "~/i18n/en/v2"

export const english = {
  ...en,
  ...liveLater,
  ...settings,
  ...chatBox,
  ...chatLater,
  ...chatMessage,
  ...specs,
  ...modals,
  ...needs,
  ...shellLater,
  ...githubLater,
  ...kitLater,
  ...chatView,
  ...kitView,
  ...liveView,
  ...shellView,
  ...spawn,
  ...usage,
  ...v2,
} as const
