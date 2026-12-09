import type { MenuItemConstructorOptions } from "electron";

import { menuAccelerator, type AppMenuItem, type MenuAction } from "./app-menus.ts";

type Role = NonNullable<MenuItemConstructorOptions["role"]>;

const ROLES: Record<string, Role> = {
  about: "about",
  hide: "hide",
  hideOthers: "hideOthers",
  showAll: "unhide",
  quit: "quit",
  undo: "undo",
  redo: "redo",
  cut: "cut",
  copy: "copy",
  paste: "paste",
  pasteAndMatchStyle: "pasteAndMatchStyle",
  delete: "delete",
  selectAll: "selectAll",
  toggleFullScreen: "togglefullscreen",
  minimize: "minimize",
  zoom: "zoom",
  bringAllToFront: "front",
};

const MAC_ROLES = new Set(["about", "hide", "hideOthers", "showAll", "zoom", "bringAllToFront"]);

export function electronMenu(items: readonly AppMenuItem[], act: (a: MenuAction) => void, platform: NodeJS.Platform): MenuItemConstructorOptions[] {
  const mac = platform === "darwin";
  return items.flatMap((i): MenuItemConstructorOptions[] => {
    if ("type" in i) return [{ type: "separator" }];
    if ("submenu" in i) return [{ label: i.label, submenu: electronMenu(i.submenu, act, platform) }];
    if ("action" in i) return [{ label: i.label, accelerator: menuAccelerator(i.accelerator, platform), click: () => act(i.action) }];
    const role = ROLES[i.role];
    if (!role || (!mac && MAC_ROLES.has(i.role))) return [];
    const accelerator = mac ? menuAccelerator(i.accelerator, platform) : undefined;
    return [{ role, ...(i.label ? { label: i.label } : {}), ...(accelerator ? { accelerator } : {}) }];
  });
}
