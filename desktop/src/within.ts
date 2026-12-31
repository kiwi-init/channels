export const FETCH_MS = 15_000;

export function within(init: RequestInit = {}, ms: number = FETCH_MS): RequestInit {
  return { ...init, signal: AbortSignal.timeout(ms) };
}

const late = (err: unknown): never => {
  throw err instanceof Error && err.name === "TimeoutError" ? new Error(`no answer within ${FETCH_MS / 1000} seconds`, { cause: err }) : err;
};

export const timedFetch: typeof fetch = Object.assign((input: Parameters<typeof fetch>[0], init?: RequestInit) => fetch(input, within(init)).catch(late), { preconnect: fetch.preconnect });
