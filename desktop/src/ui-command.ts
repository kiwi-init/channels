export const HELP_URL = "https://channels.kiwiinit.com/docs/";

const WINDOW_ACTIONS = ["minimize", "maximize", "close", "fullscreen"] as const;

export type WindowAction = (typeof WINDOW_ACTIONS)[number];

export const windowUrl = (action: WindowAction): string => `views://internal/kiwi-window-${action}`;

export const windowActionOf = (url: string | null): WindowAction | null => WINDOW_ACTIONS.find((action) => windowUrl(action) === url) ?? null;

export const CHANNEL_KEYS = [1, 2, 3, 4, 5, 6, 7, 8, 9] as const;

type ChannelKey = (typeof CHANNEL_KEYS)[number];

export type UiCommand = "settings" | "new-channel" | "find" | "jump" | "back" | "forward" | "sidebar" | "close-pane" | "split-right" | "split-down" | `channel-${ChannelKey}`;

export const UI_COMMANDS: readonly UiCommand[] = [
  "settings",
  "new-channel",
  "find",
  "jump",
  "back",
  "forward",
  "sidebar",
  "close-pane",
  "split-right",
  "split-down",
  ...CHANNEL_KEYS.map((n): UiCommand => `channel-${n}`),
];
