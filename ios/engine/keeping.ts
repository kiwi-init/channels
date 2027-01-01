import type { RoomView } from "./wire.ts";

type Shown = Pick<RoomView, "code" | "changed">;

const wordsIn = (view: Shown): string => JSON.stringify(view.changed.map((m) => [m.seq, m.deleted, m.body]));

const NO_WORDS = JSON.stringify([]);

export class Keeping<V extends Shown> {
  private readonly pending = new Map<string, { view: V; timer: ReturnType<typeof setTimeout> }>();
  private readonly words = new Map<string, string>();
  private readonly saving = new Map<string, Promise<void>>();

  constructor(
    private readonly every: number,
    private readonly save: (view: V) => Promise<void>,
  ) {}

  shown(view: V): void {
    const { code } = view;
    const words = wordsIn(view);
    const changed = words !== (this.words.get(code) ?? NO_WORDS);
    this.words.set(code, words);
    const waiting = this.pending.get(code);
    if (changed) {
      if (waiting) clearTimeout(waiting.timer);
      this.pending.delete(code);
      this.keep(view);
    } else if (waiting) waiting.view = view;
    else this.pending.set(code, { view, timer: setTimeout(() => this.due(code), this.every) });
  }

  drop(code: string): void {
    const waiting = this.pending.get(code);
    if (waiting) clearTimeout(waiting.timer);
    this.pending.delete(code);
    this.words.delete(code);
  }

  clear(): void {
    for (const code of [...this.pending.keys()]) this.drop(code);
    this.words.clear();
  }

  private due(code: string): void {
    const waiting = this.pending.get(code);
    this.pending.delete(code);
    if (waiting) this.keep(waiting.view);
  }

  private keep(view: V): void {
    const before = this.saving.get(view.code) ?? Promise.resolve();
    this.saving.set(
      view.code,
      before.then(() => this.save(view)).catch(() => {}),
    );
  }
}
