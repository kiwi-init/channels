import { descendsFrom } from "./ancestry.ts";
import { runNow, tmuxNow, tmuxSocket } from "./loop/tmux.ts";

type Env = Record<string, string | undefined>;

export interface PaneAddress {
  server: string;
  address: string;
}

export interface TmuxPlace {
  socket: string;
  pane: string;
  where?: PaneAddress;
}

export interface Pane {
  screen(): string | null;
  type(text: string): boolean;
  enter(): boolean;
  erase(count: number): boolean;
}

const SOCKET = /^\/[\x20-\x7e]{1,1023}$/;
const PANE = /^%\d{1,10}$/;

const SERVER_START = /^\d{1,20}$/;

const ADDRESS = /^[^\t\n:]{1,256}:\d{1,6}\.\d{1,6}$/;

export const PLACE_FORMAT = "#{pane_pid}\t#{start_time}\t#{session_name}:#{window_index}.#{pane_index}";

export const OLDER_PANE_WHY = "its pane was recorded by an older Kiwi, which can't tell it from a later pane with the same number";

export type SameServer<T> = { ok: true; value: T } | { ok: false; kind: "older" } | { ok: false; kind: "gone"; where: PaneAddress };

export function sameServerPane<T extends { server: string }>(place: TmuxPlace, read: (socket: string, pane: string) => T | null): SameServer<T> {
  if (!place.where) return { ok: false, kind: "older" };
  const found = read(place.socket, place.pane);
  return found !== null && found.server === place.where.server ? { ok: true, value: found } : { ok: false, kind: "gone", where: place.where };
}

export function paneServer(socket: string, pane: string, bin: string): { server: string } | null {
  const r = runNow([bin, "-u", "-S", socket, "display-message", "-p", "-t", pane, "#{pane_id}\t#{start_time}"]);
  if (r.status !== 0) return null;
  const [id, server] = r.stdout.replace(/\r?\n$/, "").split("\t");
  return id === pane && server && SERVER_START.test(server) ? { server } : null;
}

export function placeFacts(line: string): { pid: number; where?: PaneAddress } {
  const [pid, server, address] = line.trim().split("\t");
  const where = server && address && SERVER_START.test(server) && ADDRESS.test(address) ? { where: { server, address } } : {};
  return { pid: Number(pid), ...where };
}

export function tmuxPlaceFrom(env: Env): { tmux?: TmuxPlace } {
  const socket = tmuxSocket(env);
  const pane = env.TMUX_PANE?.trim();
  return socket && SOCKET.test(socket) && pane && PANE.test(pane) ? { tmux: { socket, pane } } : {};
}

export function truePlace(env: Env): { tmux?: TmuxPlace } {
  const { tmux } = tmuxPlaceFrom(env);
  if (!tmux) return {};
  const { pid, where } = placeFacts(tmuxNow(tmux.socket, ["display-message", "-p", "-t", tmux.pane, PLACE_FORMAT], env) ?? "");
  return Number.isInteger(pid) && pid > 1 && descendsFrom(pid) ? { tmux: { ...tmux, ...(where ? { where } : {}) } } : {};
}

export function tmuxPane(place: TmuxPlace, bin: string): Pane {
  const tmux = (...args: string[]) => runNow([bin, "-u", "-S", place.socket, ...args]);
  const ok = (...args: string[]) => tmux(...args).status === 0;
  const buffer = `kiwi-type-${process.pid}`;
  return {
    screen: () => {
      const r = tmux("capture-pane", "-p", "-J", "-t", place.pane);
      return r.status === 0 ? r.stdout : null;
    },
    type: (text) => {
      const pasted = ok("set-buffer", "-b", buffer, "--", text) && ok("paste-buffer", "-p", "-d", "-b", buffer, "-t", place.pane);
      if (!pasted) ok("delete-buffer", "-b", buffer);
      return pasted;
    },
    enter: () => ok("send-keys", "-t", place.pane, "Enter"),
    erase: (count) => ok("send-keys", "-t", place.pane, ...Array.from({ length: count }, () => "BSpace")),
  };
}
