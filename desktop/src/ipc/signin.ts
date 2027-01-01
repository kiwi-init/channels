import type { SignInResult } from "../bridge.ts";
import type { Serves } from "../calls.ts";
import { textOf } from "../given.ts";
import type { Host } from "../host.ts";
import { githubSignInToken, githubSignsIn, relayConfig, signInToken, storeSignIns } from "../signin.ts";
import { signInAttempt, signInWithGithub, stopSignIn } from "./github.ts";
import { forgetThisApp } from "../lead-turns.ts";
import { keysView, mutate, signedInAgain, store } from "../store.ts";

export function signInCalls(host: Host): Serves<"signIn" | "devSignIn" | "getToken" | "signOut"> {
  return {
    signIn: async (): Promise<SignInResult> => {
      const attempt = signInAttempt();
      const config = await relayConfig(store.relayUrl);
      attempt.throwIfAborted();
      if (config.dev) return { dev: true };
      if (!githubSignsIn(config)) throw new Error("this relay has no sign-in");
      const kept = await githubSignInToken();
      attempt.throwIfAborted();
      const token = kept ?? (await signInWithGithub(host));
      signedInAgain();
      host.tellKeys({ type: "seats", ...keysView() });
      return { token };
    },
    devSignIn: async (given) => {
      const name = textOf(given, "a name to sign in with");
      const attempt = signInAttempt();
      const config = await relayConfig(store.relayUrl);
      attempt.throwIfAborted();
      if (!config.dev) throw new Error("this relay doesn't take dev sign-in");
      const clean = name.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64) || "dev";
      mutate((s) => (s.signin = { access: `dev:${clean}` }));
      storeSignIns.end();
      signedInAgain();
      host.tellKeys({ type: "seats", ...keysView() });
      return { token: `dev:${clean}` };
    },
    getToken: () => signInToken(),
    signOut: async () => {
      stopSignIn();
      storeSignIns.end();
      const leaving = store.github?.token;
      const dev = !!(await relayConfig(store.relayUrl).catch(() => null))?.dev;
      mutate((s) => {
        s.signin = undefined;
        if (!dev && s.github && s.github.token === leaving) s.github = { ...s.github, token: "" };
      });
      storeSignIns.end();
      const forgotten = forgetThisApp();
      host.tellKeys({ type: "seats", ...keysView() });
      await forgotten.catch(() => {
        // No daemon, or one from before this: it holds no app key to clear, and a signed-out app signs nothing more.
      });
    },
  };
}
