import { encodeFrame, type TermFrame, type TermKey, type TermMouse } from "@kiwi/core/term-frame.ts";
import type { Vt } from "../vt/vt.ts";
import type { OwnTmux, OwnTmuxEvent } from "./server.ts";

const FRAME_MS = 16;
const HEX_CHUNK = 512;

export type ViewOut = { frame: TermFrame } | { ended: true };

export interface View {
  size(cols: number, rows: number): void;
  keys(key: TermKey): Promise<boolean>;
  paste(text: string): Promise<boolean>;
  mouse(event: TermMouse): Promise<boolean>;
  scroll(by: number | "top" | "bottom"): void;
  close(): void;
}

interface Viewer {
  cols: number;
  rows: number;
  send: (out: ViewOut) => void;
}

interface Watched {
  viewers: Set<Viewer>;
  timer: ReturnType<typeof setTimeout> | null;
  title: string;
}

export function hexKeys(pane: string, bytes: Uint8Array): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < bytes.length; i += HEX_CHUNK) out.push(["send-keys", "-t", pane, "-H", ...Array.from(bytes.subarray(i, i + HEX_CHUNK), (b) => b.toString(16).padStart(2, "0"))]);
  return out;
}

export class Views {
  private readonly panes = new Map<string, Watched>();
  private readonly off: () => void;

  constructor(
    private readonly tmux: OwnTmux,
    private readonly frameMs = FRAME_MS,
  ) {
    this.off = tmux.on((e) => this.heard(e));
  }

  viewers(pane: string): number {
    return this.panes.get(pane)?.viewers.size ?? 0;
  }

  async open(pane: string, cols: number, rows: number, send: (out: ViewOut) => void): Promise<{ view: View; frame: TermFrame } | { error: string }> {
    const vt = await this.tmux.ready(pane);
    if (!vt) return { error: this.tmux.attached() ? `${pane} isn't a pane of Channels' tmux, or it has no screen yet` : "Channels isn't following its tmux" };
    const w = this.panes.get(pane) ?? { viewers: new Set<Viewer>(), timer: null, title: vt.title() };
    this.panes.set(pane, w);
    this.flush(pane);
    const viewer: Viewer = { cols, rows, send };
    w.viewers.add(viewer);
    w.title = vt.title();
    const frame = encodeFrame(vt.fullFrame(), w.title, vt.mouseTracking());
    this.fit(pane);
    const view: View = {
      size: (c, r) => {
        viewer.cols = c;
        viewer.rows = r;
        this.fit(pane);
      },
      keys: async (key) => {
        const v = await this.tmux.ready(pane);
        return !!v && (await this.type(pane, v.key(key)));
      },
      paste: async (text) => {
        const v = await this.tmux.ready(pane);
        return !!v && (await this.type(pane, v.paste(text)));
      },
      mouse: async (event) => {
        const v = await this.tmux.ready(pane);
        if (!v) return false;
        const bytes = v.mouse(event);
        return !bytes.length || (await this.type(pane, bytes));
      },
      scroll: (by) => {
        this.tmux.vt(pane)?.scroll(by);
        this.soon(pane);
      },
      close: () => {
        if (!w.viewers.delete(viewer)) return;
        if (w.viewers.size) return this.fit(pane);
        if (w.timer) clearTimeout(w.timer);
        this.panes.delete(pane);
      },
    };
    return { view, frame };
  }

  stop(): void {
    this.off();
    for (const [pane, w] of this.panes) {
      if (w.timer) clearTimeout(w.timer);
      for (const v of w.viewers) v.send({ ended: true });
      this.panes.delete(pane);
    }
  }

  private async type(pane: string, bytes: Uint8Array): Promise<boolean> {
    for (const argv of hexKeys(pane, bytes)) if (!(await this.tmux.command(argv)).ok) return false;
    return true;
  }

  private fit(pane: string): void {
    const w = this.panes.get(pane);
    const vt = this.tmux.vt(pane);
    if (!w?.viewers.size || !vt) return;
    const cols = Math.min(...[...w.viewers].map((v) => v.cols));
    const rows = Math.min(...[...w.viewers].map((v) => v.rows));
    if (cols !== vt.cols || rows !== vt.rows) void this.tmux.resize(pane, cols, rows);
  }

  private heard(e: OwnTmuxEvent): void {
    if (e.type === "output") return this.soon(e.pane);
    if (e.type === "pane") return this.reseeded(e.pane);
    if (e.type === "gone") return this.ended(e.pane);
    if (e.type === "detached") for (const pane of [...this.panes.keys()]) this.ended(pane);
  }

  private soon(pane: string): void {
    const w = this.panes.get(pane);
    if (!w || w.timer) return;
    w.timer = setTimeout(() => {
      w.timer = null;
      this.flush(pane);
    }, this.frameMs);
  }

  private flush(pane: string): void {
    const w = this.panes.get(pane);
    const vt = this.tmux.vt(pane);
    if (!w || !vt) return;
    if (w.timer) {
      clearTimeout(w.timer);
      w.timer = null;
    }
    const screen = vt.frame();
    if (!screen) return;
    this.broadcast(w, vt, screen);
  }

  private broadcast(w: Watched, vt: Vt, screen: Parameters<typeof encodeFrame>[0]): void {
    const title = vt.title();
    const frame = encodeFrame(screen, title !== w.title ? title : undefined, vt.mouseTracking());
    w.title = title;
    for (const v of w.viewers) v.send({ frame });
  }

  private reseeded(pane: string): void {
    const w = this.panes.get(pane);
    const vt = this.tmux.vt(pane);
    if (!w || !vt) return;
    if (w.timer) clearTimeout(w.timer);
    w.timer = null;
    w.title = "";
    this.broadcast(w, vt, vt.fullFrame());
    this.fit(pane);
  }

  private ended(pane: string): void {
    const w = this.panes.get(pane);
    if (!w) return;
    if (w.timer) clearTimeout(w.timer);
    this.panes.delete(pane);
    for (const v of w.viewers) v.send({ ended: true });
  }
}
