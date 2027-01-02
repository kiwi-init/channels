const TILING = /\b(sway|hyprland|river|niri|wlroots)\b/i;

export const tiles = (env: NodeJS.ProcessEnv): boolean => !!env["SWAYSOCK"] || !!env["HYPRLAND_INSTANCE_SIGNATURE"] || !!env["NIRI_SOCKET"] || TILING.test(env["XDG_CURRENT_DESKTOP"] ?? "");

export const blursBehind = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean =>
  platform === "linux" && !!env["WAYLAND_DISPLAY"] && (!!env["HYPRLAND_INSTANCE_SIGNATURE"] || /\bhyprland\b/i.test(env["XDG_CURRENT_DESKTOP"] ?? ""));

export type Glass = "material" | "blur" | "image";

export const glassOf = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform, macFrost: boolean): Glass | null =>
  platform === "darwin" ? (macFrost ? "material" : null) : blursBehind(env, platform) ? "blur" : platform === "linux" ? "image" : null;

export const WINDOWS_MARK = `{
  const mark = () => {
    const root = document.documentElement;
    if (!root) return false;
    root.dataset.wm = "floating";
    root.dataset.os = "windows";
    return true;
  };
  if (!mark()) new MutationObserver((_, seen) => mark() && seen.disconnect()).observe(document, { childList: true });
  if (!globalThis.kiwiWindowButtons) {
    globalThis.kiwiWindowButtons = true;
    document.addEventListener("click", (e) => {
      const to = e.target.closest?.("button[data-window]")?.dataset.window;
      if (to) location.assign(to);
    });
  }
}
`;
