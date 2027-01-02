export interface ShowGuard {
  shown(): boolean;
  show(): void;
  late(waited: number): void;
}

export function showFrom(at: number, now: number, show: () => void, later: (ms: number, act: () => void) => void = (ms, act) => void setTimeout(act, ms)): void {
  if (at <= now) show();
  else later(at - now, show);
}

export function showWithin(ms: number, guard: ShowGuard): { waited: Promise<void>; cancel(): void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const waited = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timer = null;
      if (!guard.shown()) {
        guard.late(ms);
        guard.show();
      }
      resolve();
    }, ms);
  });
  return {
    waited,
    cancel: () => {
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
