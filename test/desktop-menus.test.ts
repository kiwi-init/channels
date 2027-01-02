import { describe, expect, test } from "bun:test";

import { appMenu, HELP_URL, textStepOf, trayItems, uiCommandOf, type AppMenuItem } from "../desktop/src/app-menus.ts";

describe("the tray and the app menu (T438)", () => {
  const ready = { version: "0.27.0", state: "ready" as const, url: "https://example.com/x.zip" };

  test("the tray: Open Channels, Restart to update when one is ready, Quit", () => {
    expect(trayItems(null)).toEqual([{ type: "normal", label: "Open Channels", action: "open" }, { type: "separator" }, { type: "normal", label: "Quit", action: "quit" }]);
    expect(trayItems({ ...ready, state: "downloading" }).map((i) => ("label" in i ? i.label : "-"))).toEqual(["Open Channels", "-", "Quit"]);
    expect(trayItems(ready)[1]).toEqual({ type: "normal", label: "Restart to update to 0.27.0", action: "restart" });
  });

  const labels = (items: AppMenuItem[]): string[] => items.map((i) => ("label" in i && i.label ? i.label : "role" in i ? i.role : "-"));
  const sub = (items: AppMenuItem[], label: string): AppMenuItem[] => {
    const m = items.find((i) => "label" in i && i.label === label);
    return m && "submenu" in m ? m.submenu : [];
  };

  test("the Mac gets the app menu; every platform gets File, Edit, View, Go, Window and Help", () => {
    expect(labels(appMenu("darwin"))).toEqual(["Channels", "File", "Edit", "View", "Go", "Window", "Help"]);
    expect(labels(appMenu("linux"))).toEqual(["File", "Edit", "View", "Go", "Window", "Help"]);
    expect(labels(sub(appMenu("darwin"), "Channels"))).toEqual(["About Channels", "-", "Settings…", "-", "Hide Channels", "hideOthers", "showAll", "-", "Quit Channels"]);
    expect(labels(sub(appMenu("darwin"), "Edit"))).toEqual(["undo", "redo", "-", "cut", "copy", "paste", "pasteAndMatchStyle", "delete", "selectAll", "-", "Find…"]);
  });

  test("every in-app shortcut has a menu item with its key: Settings ⌘, New Channel ⌘N, Find ⌘F, Toggle Sidebar ⌘\\, Jump to ⌘K, Back ⌘[, Forward ⌘], Channel 1 to 9 on ⌘1 to ⌘9 (T1851)", () => {
    const keyed = appMenu("darwin")
      .flatMap((m) => ("submenu" in m ? m.submenu : []))
      .flatMap((i) => ("action" in i && i.action.startsWith("ui-") ? [[i.label, i.action, i.accelerator ?? ""]] : []));
    expect(keyed).toEqual([
      ["Settings…", "ui-settings", ","],
      ["New Channel…", "ui-new-channel", "n"],
      ["Find…", "ui-find", "f"],
      ["Toggle Sidebar", "ui-sidebar", "\\"],
      ["Jump to…", "ui-jump", "k"],
      ["Back", "ui-back", "["],
      ["Forward", "ui-forward", "]"],
      ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [`Channel ${n}`, `ui-channel-${n}`, String(n)]),
    ]);
  });

  test("no two menu items share a key", () => {
    const keys = appMenu("darwin")
      .flatMap((m) => ("submenu" in m ? m.submenu : []))
      .flatMap((i) => ("accelerator" in i && i.accelerator ? [i.accelerator] : []));
    expect(new Set(keys).size).toBe(keys.length);
  });

  test("Help opens the docs, and a menu item's action names the UI command it sends", () => {
    expect(sub(appMenu("darwin"), "Help")).toEqual([{ label: "Channels Help", action: "help" }]);
    expect(HELP_URL).toBe("https://channels.kiwiinit.com/docs/");
    expect(uiCommandOf("ui-settings")).toBe("settings");
    expect(uiCommandOf("ui-channel-9")).toBe("channel-9");
    expect(uiCommandOf("reload")).toBeNull();
  });

  test("View keeps the text sizes on ⌘0, ⌘= and ⌘-, with reload and the developer tools", () => {
    const view = sub(appMenu("darwin"), "View");
    const keyed = view.flatMap((i) => ("action" in i ? [[i.action, i.accelerator ?? ""]] : []));
    expect(keyed).toEqual([
      ["reload", "r"],
      ["devtools", ""],
      ["text-reset", "0"],
      ["text-bigger", "="],
      ["text-smaller", "-"],
      ["ui-sidebar", "\\"],
    ]);
    expect(view.at(-1)).toEqual({ role: "toggleFullScreen", accelerator: "Ctrl+Cmd+f" });
  });

  test("a packaged app ships no developer tools in View; reload stays (#1002)", () => {
    const actions = sub(appMenu("darwin", true), "View").flatMap((i) => ("action" in i ? [i.action] : []));
    expect(actions).toEqual(["reload", "text-reset", "text-bigger", "text-smaller", "ui-sidebar"]);
    expect(sub(appMenu("linux", true), "View").some((i) => "action" in i && i.action === "devtools")).toBe(false);
  });

  test("Close is the same on every system; Linux and Windows have Settings and Quit in File, with their keys", () => {
    const file = (platform: NodeJS.Platform) => sub(appMenu(platform), "File").map((i) => ("action" in i ? [i.label, i.action, i.accelerator ?? ""].join(" | ") : "-"));
    expect(file("darwin")).toEqual(["New Channel… | ui-new-channel | n", "-", "Close | close | w"]);
    const wanted = ["New Channel… | ui-new-channel | n", "-", "Settings… | ui-settings | ,", "-", "Close | close | w", "Quit | quit | q"];
    expect(file("linux")).toEqual(wanted);
    expect(file("win32")).toEqual(wanted);
  });

  test("the Mac's app and window roles carry their keys: ⌘Q quits, ⌘H hides; ⌘W is the app's own Close, for what is in front (T970)", () => {
    const keys = appMenu("darwin")
      .flatMap((m) => ("submenu" in m ? m.submenu : []))
      .flatMap((i) => ("role" in i && i.accelerator ? [[i.role, i.accelerator]] : []));
    expect(keys).toEqual([
      ["hide", "h"],
      ["hideOthers", "Cmd+Alt+h"],
      ["quit", "q"],
      ["toggleFullScreen", "Ctrl+Cmd+f"],
      ["minimize", "m"],
    ]);
  });

  test("only the three text sizes are text steps", () => {
    expect([textStepOf("text-bigger"), textStepOf("text-smaller"), textStepOf("text-reset"), textStepOf("quit")]).toEqual(["bigger", "smaller", "reset", null]);
  });
});
