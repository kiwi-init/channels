const ANSWER_MS = 15_000;

export const timedFetch: typeof fetch = Object.assign(
  (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(new Error(`the relay didn't answer in ${ANSWER_MS / 1000} seconds`)), ANSWER_MS);
    return fetch(input, { ...init, signal: stop.signal });
  },
  { preconnect: fetch.preconnect },
);
