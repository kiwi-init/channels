import { en } from "~/i18n/en"
import chatBox from "~/i18n/en/chat-box"
import chatLater from "~/i18n/en/chat-later"
import githubLater from "~/i18n/en/github-later"
import kitLater from "~/i18n/en/kit-later"
import liveLater from "~/i18n/en/live-later"
import modals from "~/i18n/en/modals"
import needs from "~/i18n/en/needs"
import settings from "~/i18n/en/settings"
import shellLater from "~/i18n/en/shell-later"
import specs from "~/i18n/en/specs"
import v2 from "~/i18n/en/v2"

export const english = { ...en, ...liveLater, ...settings, ...chatBox, ...chatLater, ...specs, ...modals, ...needs, ...shellLater, ...githubLater, ...kitLater, ...v2 } as const
