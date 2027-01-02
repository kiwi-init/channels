const WAIT_MS = 1_000;

export interface CloseFront {
  ask(): void;
  taken(request: number): boolean;
}

interface Ways {
  tell(request: number): boolean;
  close(): void;
  later(work: () => void, ms: number): () => void;
}

export function closeFront({ tell, close, later }: Ways): CloseFront {
  let last = 0;
  let open: { request: number; forget: () => void } | null = null;
  return {
    ask: () => {
      if (open) return;
      const request = ++last;
      if (!tell(request)) return close();
      const forget = later(() => {
        open = null;
        close();
      }, WAIT_MS);
      open = { request, forget };
    },
    taken: (request) => {
      if (open?.request !== request) return false;
      open.forget();
      open = null;
      return true;
    },
  };
}
