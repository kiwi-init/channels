import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { ChannelGone, goneText, reason, RelayError, Unreachable } from "@kiwi/core/client.ts";
import { Keystore, PRIVATE_LEFT } from "../config.ts";
import { acting, Quit } from "./context.ts";

function stop(message: string, code = 1): never {
  process.stderr.write(`kiwi: ${message}\n`);
  process.exit(code);
}

export const fail = (cause: Cause.Cause<unknown>) =>
  Effect.gen(function* () {
    const err = Cause.squash(cause);
    if (err instanceof Quit) return stop(err.message, err.code);
    if (err instanceof ChannelGone) {
      const keys = yield* Keystore;
      const forgot = acting.alias && err.why === "closed" ? keys.wipeChannel(acting.alias) : acting.alias && acting.name ? keys.forgetMember(acting.alias, acting.name) : Effect.succeed(false);
      const gone = goneText(err, acting.alias, acting.name);
      return stop((yield* forgot) ? `${gone}\n${PRIVATE_LEFT}` : gone, 4);
    }
    if (err instanceof Unreachable) return stop(`can't reach the relay${err.url ? ` at ${err.url}` : ""} (${reason(err)}): check your network and whether the relay is up, then try again`);
    if (err instanceof RelayError && err.status === 429 && err.retryAfter === null) return stop(err.message);
    if (err instanceof RelayError && err.status === 429) return stop(`the relay is limiting this computer (${err.message}): try again in ${err.retryAfter ?? 60}s`);
    if (err instanceof RelayError && err.status >= 500) return stop(`the relay failed (${err.status}: ${err.message}): it's having trouble, try again in a minute`);
    if (err instanceof RelayError) return stop(`relay: ${err.message}`);
    return stop(reason(err));
  });
