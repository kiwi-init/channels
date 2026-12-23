import type { GithubRepoView, GithubStatus } from "../bridge.ts";
import type { MemberPicture } from "@kiwi/core/protocol.ts";
import type { Pushes, Serves } from "../calls.ts";

import { avatar, finishDevice, linkedHere, listRepos, startDevice } from "../github-flow.ts";
import { externalUrl } from "../guard.ts";
import { held } from "../held.ts";
import type { Host } from "../host.ts";
import { openInBrowser } from "../open.ts";
import { githubSignsIn, relayConfig } from "../signin.ts";
import { mutate, store } from "../store.ts";
import { timedFetch } from "../within.ts";

async function status(): Promise<GithubStatus> {
  const link = linkedHere(store.github, store.relayUrl) ? store.github : undefined;
  const config = await relayConfig(store.relayUrl).catch(() => null);
  return {
    available: !!config?.githubClientId,
    ...(config && githubSignsIn(config) ? { signIn: true } : {}),
    account: link ? { login: link.login, id: link.id, at: link.at } : null,
  };
}

interface Linking {
  done: Promise<GithubStatus>;
  stop: AbortController;
  code: Pushes["githubCode"] | null;
}

let linking: Linking | null = null;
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

async function link(host: Host, signal: AbortSignal, show: (code: Pushes["githubCode"]) => void): Promise<GithubStatus> {
  const relay = store.relayUrl;
  const clientId = (await relayConfig(relay)).githubClientId;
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
  return status();
}

function linkOnce(host: Host): Promise<GithubStatus> {
  if (linking) {
    if (linking.code) host.push("githubCode", linking.code);
    return linking.done;
  }
  const stop = new AbortController();
  const stopped = new Promise<never>((_, reject) => stop.signal.addEventListener("abort", () => reject(stop.signal.reason), { once: true }));
  const show = (code: Pushes["githubCode"]): void => {
    if (linking?.stop === stop) linking.code = code;
    host.push("githubCode", code);
  };
  const done = Promise.race([link(host, stop.signal, show), stopped]).finally(() => {
    if (linking?.stop === stop) linking = null;
  });
  linking = { done, stop, code: null };
  return done;
}

export function stopLinking(): void {
  const now = linking;
  linking = null;
  now?.stop.abort(new Error("sign-in was stopped"));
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
    githubCancel: () => stopLinking(),
    githubRepos: (): Promise<GithubRepoView[]> => {
      const link = store.github;
      if (!link || !linkedHere(link, store.relayUrl)) return Promise.reject(new Error("link GitHub in Settings first"));
      return reposFor(link.token);
    },
    githubPicture: () => picture(),
    githubUnlink: async () => {
      stopLinking();
      mutate((s) => (s.github = undefined));
      return status();
    },
  };
}
