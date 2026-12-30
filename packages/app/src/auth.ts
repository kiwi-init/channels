// Sign-in: on a relay that takes GitHub sign-in, the desktop app signs in with GitHub before
// anything else, and that sign-in is also the GitHub link. On the relay it only gates creating a
// channel and the account: joining, approving and running channels go by the person key. A relay
// run with dev sign-in takes a name instead. A plain browser (development) can only sign in to a
// dev relay, as the person's name.

import * as Effect from "effect/Effect";
import { useEffect, useState } from "react";

import { fx as relayFx } from "@kiwi/core/client/relay.ts";

import { relayUrl } from "@kiwi/secrets/relay.ts";
import { run } from "./runtime";
import { bridge, secrets } from "@kiwi/secrets/secrets.ts";

export type SignInMode = "loading" | "off" | "github" | "dev";

interface SignInModeEntry {
  relay: string;
  promise: Promise<SignInMode>;
}

let mode: SignInModeEntry | null = null;

function signInMode(): Promise<SignInMode> {
  const relay = relayUrl();
  if (mode?.relay === relay) return mode.promise;
  const entry = { relay } as SignInModeEntry;
  entry.promise = run(
    relayFx.relayConfig(relay).pipe(
      Effect.map((c): SignInMode => (c.dev ? "dev" : c.githubSignIn && c.githubClientId ? "github" : "off")),
      Effect.catchCause(() =>
        Effect.sync((): SignInMode => {
          if (mode === entry) mode = null;
          return "off";
        }),
      ),
    ),
  );
  mode = entry;
  return entry.promise;
}

export function useSignInMode(): SignInMode {
  const [m, setM] = useState<SignInMode>("loading");
  useEffect(() => {
    let live = true;
    void signInMode().then((v) => live && setM(v));
    return () => {
      live = false;
    };
  }, []);
  return m;
}

/** Raised when sign-in can't happen here (a GitHub relay, outside the app). */
class SignInUnavailable extends Error {}

/**
 * A token for creating a channel: null on a relay without sign-in. In the app, the bridge signs in
 * (or hands back the token it keeps); in a plain browser, a dev relay takes the person's name.
 */
export async function tokenForCreate(fresh = false): Promise<string | null> {
  const m = await signInMode();
  if (m === "off") return null;
  const b = bridge();
  if (b) {
    // fresh: the relay refused the kept token (expired, revoked, another relay's), so drop it and sign in again.
    if (fresh) await b.signOut();
    const kept = fresh ? null : await b.getToken();
    if (kept) return kept;
    const r = await b.signIn();
    if ("token" in r) return r.token;
    return (await b.devSignIn(devName())).token;
  }
  if (m === "dev") return `dev:${devName()}`;
  throw new SignInUnavailable("Creating a channel on this relay needs sign-in, which the Channels desktop app does.");
}

/** The person's name as a dev relay's user (letters, digits, - and _). */
function devName(): string {
  return (
    (secrets().person?.name ?? "someone")
      .replace(/[^A-Za-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "someone"
  );
}
