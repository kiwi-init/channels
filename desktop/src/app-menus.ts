import type { TextStep } from "./text-size.ts";
import { CHANNEL_KEYS, UI_COMMANDS, type UiCommand } from "./ui-command.ts";
import type { UpdateState } from "./updater.ts";

export type MenuAction = "open" | "restart" | "quit" | "reload" | "devtools" | "close" | "fullscreen" | "help" | `text-${TextStep}` | `ui-${UiCommand}`;

const ui = (c: UiCommand): MenuAction => `ui-${c}`;

export const HELP_URL = "https://channels.kiwiinit.com/docs/";

type Separator = { type: "separator" };

export type TrayItem = { type: "normal"; label: string; action: MenuAction } | Separator;

export type AppMenuItem = { role: string; label?: string; accelerator?: string } | { label: string; action: MenuAction; accelerator?: string } | { label: string; submenu: AppMenuItem[] } | Separator;

const SEPARATOR: Separator = { type: "separator" };

export function trayItems(update: UpdateState | null): TrayItem[] {
  return [
    { type: "normal", label: "Open Channels", action: "open" },
    ...(update?.state === "ready" ? [{ type: "normal" as const, label: `Restart to update to ${update.version}`, action: "restart" as const }] : []),
    SEPARATOR,
    { type: "normal", label: "Quit", action: "quit" },
  ];
}

export function appMenu(platform: NodeJS.Platform, packaged = false): AppMenuItem[] {
  const roles = (...names: (string | null)[]): AppMenuItem[] => names.map((role) => (role ? { role } : SEPARATOR));
  const settings: AppMenuItem = { label: "Settings…", action: ui("settings"), accelerator: "," };
  return [
    ...(platform === "darwin"
      ? [
          {
            label: "Channels",
            submenu: [
              { role: "about", label: "About Channels" },
              SEPARATOR,
              settings,
              SEPARATOR,
              { role: "hide", label: "Hide Channels", accelerator: "h" },
              { role: "hideOthers", accelerator: "Cmd+Alt+h" },
              { role: "showAll" },
              SEPARATOR,
              { role: "quit", label: "Quit Channels", accelerator: "q" },
            ],
          },
        ]
      : []),
    {
      label: "File",
      submenu: [
        { label: "New Channel…", action: ui("new-channel"), accelerator: "n" },
        SEPARATOR,
        ...(platform === "darwin" ? [] : [settings, SEPARATOR]),
        { label: "Close", action: "close", accelerator: "w" },
        ...(platform === "darwin" ? [] : [{ label: "Quit", action: "quit" as const, accelerator: "q" }]),
      ],
    },
    {
      label: "Edit",
      submenu: [...roles("undo", "redo", null, "cut", "copy", "paste", "pasteAndMatchStyle", "delete", "selectAll"), SEPARATOR, { label: "Find…", action: ui("find"), accelerator: "f" }],
    },
    {
      label: "View",
      submenu: [
        { label: "Reload", action: "reload", accelerator: "r" },
        ...(packaged ? [] : [{ label: "Toggle Developer Tools", action: "devtools" as const }]),
        SEPARATOR,
        { label: "Make Text Normal Size", action: "text-reset", accelerator: "0" },
        { label: "Make Text Bigger", action: "text-bigger", accelerator: "=" },
        { label: "Make Text Smaller", action: "text-smaller", accelerator: "-" },
        SEPARATOR,
        { label: "Toggle Sidebar", action: ui("sidebar"), accelerator: "\\" },
        { role: "toggleFullScreen", accelerator: "Ctrl+Cmd+f" },
      ],
    },
    {
      label: "Go",
      submenu: [
        { label: "Jump to…", action: ui("jump"), accelerator: "k" },
        SEPARATOR,
        { label: "Back", action: ui("back"), accelerator: "[" },
        { label: "Forward", action: ui("forward"), accelerator: "]" },
        SEPARATOR,
        ...CHANNEL_KEYS.map((n): AppMenuItem => ({ label: `Channel ${n}`, action: ui(`channel-${n}`), accelerator: String(n) })),
      ],
    },
    { label: "Window", submenu: [{ role: "minimize", accelerator: "m" }, ...roles("zoom", null, "bringAllToFront")] },
    { label: "Help", submenu: [{ label: "Channels Help", action: "help" }] },
  ];
}

export const uiCommandOf = (action: MenuAction): UiCommand | null => UI_COMMANDS.find((c) => ui(c) === action) ?? null;

export const textStepOf = (action: MenuAction): TextStep | null => (action === "text-bigger" ? "bigger" : action === "text-smaller" ? "smaller" : action === "text-reset" ? "reset" : null);

const MODIFIER = /^(Cmd|Ctrl|Alt|Shift)$/;

export function menuAccelerator(accelerator: string | undefined, platform: NodeJS.Platform): string | undefined {
  if (!accelerator) return undefined;
  const parts = accelerator.split("+");
  const keys = parts.length === 1 ? ["Cmd", accelerator] : parts;
  return keys.map((k) => (k === "Cmd" ? (platform === "darwin" ? "Command" : "Ctrl") : MODIFIER.test(k) ? k : k.length === 1 ? k.toUpperCase() : k)).join("+");
}

export interface KeyInput {
  type: string;
  key: string;
  control: boolean;
  meta: boolean;
  shift: boolean;
  alt: boolean;
  isAutoRepeat: boolean;
}

const PAGE_HEARS: ReadonlySet<MenuAction> = new Set((["find", "jump", "back", "forward", "sidebar"] as const).map(ui));

const keysIn = (items: readonly AppMenuItem[]): [string, MenuAction][] =>
  items.flatMap((i): [string, MenuAction][] => ("submenu" in i ? keysIn(i.submenu) : "action" in i && i.accelerator && !PAGE_HEARS.has(i.action) ? [[i.accelerator, i.action]] : []));

const CTRL_KEYS: ReadonlyMap<string, MenuAction> = new Map([...keysIn(appMenu("linux")), ["+", "text-bigger"]]);

export const heldClose = ({ type, key, control, meta, shift, alt, isAutoRepeat }: KeyInput, platform: NodeJS.Platform): boolean =>
  isAutoRepeat && type === "keyDown" && key.toLowerCase() === "w" && !shift && !alt && (platform === "darwin" ? meta && !control : control && !meta);

export function keyShortcut(input: KeyInput): MenuAction | null {
  if (input.type !== "keyDown" || input.alt || input.meta) return null;
  if (input.key === "F11") return input.control || input.shift ? null : "fullscreen";
  if (!input.control) return null;
  const key = input.key.toLowerCase();
  return input.shift && key !== "+" ? null : (CTRL_KEYS.get(key) ?? null);
}
