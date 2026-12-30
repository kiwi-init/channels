import { tiles } from "./compositor.ts";

export const closeAction = (trayHost: boolean, env: NodeJS.ProcessEnv): "hide" | "minimize" => (trayHost || tiles(env) ? "hide" : "minimize");

export const closesTo = (platform: NodeJS.Platform, tray: boolean, trayHost: boolean, env: NodeJS.ProcessEnv): "hide" | "minimize" =>
  platform === "darwin" ? "hide" : platform === "linux" ? closeAction(tray && trayHost, env) : tray ? "hide" : "minimize";
