import { NO_CHANGES } from "./words.ts";

const KEPT_VERSION = 2;

export const keptNow = (sealed: unknown): boolean => !!sealed && typeof sealed === "object" && "v" in sealed && sealed.v === KEPT_VERSION;

export const asKeptNow = (parts: object): object => ({ v: KEPT_VERSION, ...parts });

export interface KeepingHooks {
  forget(code: string): void;
  save(code: string, stands: () => boolean): Promise<void>;
}

export class Keeping {
  private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly changes = new Map<string, string>();
  private readonly turns = new Map<string, number>();
  private readonly saving = new Map<string, Promise<void>>();

  constructor(
    private readonly every: number,
    private readonly hooks: KeepingHooks,
  ) {}

  shown(code: string, changes: string, live: boolean): void {
    const changed = changes !== (this.changes.get(code) ?? NO_CHANGES);
    this.changes.set(code, changes);
    if (changed) {
      this.stop(code);
      this.turns.set(code, this.turn(code) + 1);
      this.hooks.forget(code);
      this.keep(code);
    } else if (live && !this.pending.has(code))
      this.pending.set(
        code,
        setTimeout(() => this.due(code), this.every),
      );
  }

  drop(code: string): void {
    this.stop(code);
    this.changes.delete(code);
    this.turns.set(code, this.turn(code) + 1);
  }

  clear(): void {
    for (const code of new Set([...this.pending.keys(), ...this.changes.keys()])) this.drop(code);
  }

  private turn(code: string): number {
    return this.turns.get(code) ?? 0;
  }

  private stop(code: string): void {
    clearTimeout(this.pending.get(code));
    this.pending.delete(code);
  }

  private due(code: string): void {
    this.pending.delete(code);
    this.keep(code);
  }

  private keep(code: string): void {
    const turn = this.turn(code);
    const stands = (): boolean => this.turn(code) === turn;
    const before = this.saving.get(code) ?? Promise.resolve();
    this.saving.set(
      code,
      before.then(() => (stands() ? this.hooks.save(code, stands) : undefined)).catch(() => {}),
    );
  }
}
