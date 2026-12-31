const SHOW_WITHIN_MS = 8_000;

interface FirstShow {
  ready(): void;
  gone(): void;
}

export function firstShow(w: { show(): void; late(waited: number): void }, within = SHOW_WITHIN_MS): FirstShow {
  let waits = true;
  const end = (): boolean => {
    const was = waits;
    waits = false;
    clearTimeout(timer);
    return was;
  };
  const timer = setTimeout(() => {
    w.late(within);
    if (end()) w.show();
  }, within);
  return {
    ready: () => {
      if (end()) w.show();
    },
    gone: () => void end(),
  };
}
