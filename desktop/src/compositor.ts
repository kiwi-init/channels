const TILING = /\b(sway|hyprland|river|niri|wlroots)\b/i;

export const tiles = (env: NodeJS.ProcessEnv): boolean => !!env["SWAYSOCK"] || !!env["HYPRLAND_INSTANCE_SIGNATURE"] || !!env["NIRI_SOCKET"] || TILING.test(env["XDG_CURRENT_DESKTOP"] ?? "");

export type WindowManager = "tiling" | "floating";

export const windowManager = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform): WindowManager | null => (platform === "linux" ? (tiles(env) ? "tiling" : "floating") : null);
