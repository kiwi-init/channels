import type { GithubRepoView, GithubStatus } from "../bridge.ts";
import type { MemberPicture } from "@kiwi/core/protocol.ts";
import type { Pushes, Serves } from "../calls.ts";

import { avatar, finishDevice, linkedHere, listRepos, startDevice } from "../github-flow.ts";
import { externalUrl } from "../guard.ts";
import { held } from "../held.ts";
import type { Host } from "../host.ts";
import { openInBrowser } from "../open.ts";
import { githubSignsIn, relayConfig, storeSignIns } from "../signin.ts";
import { mutate, store } from "../store.ts";
import { timedFetch } from "../within.ts";

type Config = Awaited<ReturnType<typeof relayConfig>>;

async function status(): Promise<GithubStatus> {
  return statusOn(await relayConfig(store.relayUrl).catch(() => null));
}

function statusOn(config: Config | null): GithubStatus {
  const link = linkedHere(store.github, store.relayUrl) ? store.github : undefined;
  return {
    available: !!config?.githubClientId,
    ...(config && githubSignsIn(config) ? { signIn: true } : {}),
    ...(config ? {} : { unreachable: true as const }),
    account: link ? { login: link.login, id: link.id, at: link.at } : null,
  };
}

interface Linking {
  done: Promise<GithubStatus>;
  code: Pushes["githubCode"] | null;
}

let linking: Linking | null = null;
let attempts = new AbortController();
const reposFor = held(5 * 60_000, (token: string) => listRepos(token));
let face: { id: number; picture: Promise<MemberPicture | null> } | null = null;

function picture(): Promise<MemberPicture | null> {
  const id = store.github?.id;
  if (id === undefined) return Promise.resolve(null);
  if (face?.id !== id) {
    const asked = { id, picture: avatar(id).catch(() => null) };
    face = asked;
    void asked.picture.then((p) => {
      if (!p && face === asked) face = null;
    });
  }
  return face.picture;
}

async function link(host: Host, signal: AbortSignal, show: (code: Pushes["githubCode"]) => void, linked: (now: GithubStatus) => void): Promise<void> {
  const relay = store.relayUrl;
  const config = await relayConfig(relay);
  signal.throwIfAborted();
  const clientId = config.githubClientId;
  if (!clientId) throw new Error("this relay has no GitHub App");
  const start = await startDevice(clientId, timedFetch);
  signal.throwIfAborted();
  const page = externalUrl(start.url);
  if (!page) throw new Error("GitHub sent a sign-in page that isn't a web link");
  show({ code: start.userCode, url: start.url });
  await openInBrowser(page, (u) => host.openExternal(u));
  const found = await finishDevice(clientId, start, { fetch: timedFetch, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), now: Date.now, signal });
  signal.throwIfAborted();
  mutate((s) => (s.github = { ...found, at: Date.now(), relay, clientId }));
  storeSignIns.now();
  linked(statusOn(config));
}

function linkOnce(host: Host): Promise<GithubStatus> {
  if (linking) {
    if (linking.code) host.push("githubCode", linking.code);
    return linking.done;
  }
  const signal = signInAttempt();
  const show = (code: Pushes["githubCode"]): void => {
    mine.code = code;
    host.push("githubCode", code);
  };
  const done = new Promise<GithubStatus>((resolve, reject) => {
    const stopped = (): void => reject(signal.reason);
    signal.addEventListener("abort", stopped, { once: true });
    void link(host, signal, show, resolve)
      .catch(reject)
      .finally(() => signal.removeEventListener("abort", stopped));
  }).finally(() => {
    if (linking === mine) linking = null;
  });
  const mine: Linking = { done, code: null };
  linking = mine;
  return done;
}

export const signInAttempt = (): AbortSignal => attempts.signal;

export function stopSignIn(): void {
  const stopped = attempts;
  attempts = new AbortController();
  linking = null;
  stopped.abort(new Error("sign-in was stopped"));
}

/** Signing in on a relay that takes GitHub: the same device flow as the link, which it also is. */
export async function signInWithGithub(host: Host): Promise<string> {
  await linkOnce(host);
  const token = store.github?.token;
  if (!token) throw new Error("GitHub didn't sign you in");
  return token;
}

export function githubCalls(host: Host): Serves<"githubStatus" | "githubLink" | "githubCancel" | "githubRepos" | "githubPicture" | "githubUnlink"> {
  return {
    githubStatus: () => status(),
    githubLink: () => linkOnce(host),
    githubCancel: () => stopSignIn(),
    githubRepos: (): Promise<GithubRepoView[]> => {
      const link = store.github;
      if (!link || !linkedHere(link, store.relayUrl)) return Promise.reject(new Error("link GitHub in Settings first"));
      return reposFor(link.token);
    },
    githubPicture: () => picture(),
    githubUnlink: async () => {
      stopSignIn();
      mutate((s) => (s.github = undefined));
      storeSignIns.end();
      return status();
    },
  };
}
