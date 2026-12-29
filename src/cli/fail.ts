import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { ChannelGone, goneText, reason, RelayError, Unreachable } from "@kiwi/core/client.ts";
import { asOption, channelOption } from "@kiwi/core/wake.ts";
import { Keystore, PRIVATE_LEFT } from "../config.ts";
import { acting, Quit } from "./context.ts";

function stop(message: string, code = 1): never {
  process.stderr.write(`kiwi: ${message}\n`);
  process.exit(code);
}

const ownerStays = (alias: string, name: string | undefined): string =>
  `the relay doesn't know "${alias}" any more. ${name ? `${name}'s key` : "A key here"} owns the channel, so nothing was deleted here. \`kiwi leave --here ${channelOption(alias)}${name ? ` ${asOption(name)}` : ""}\` sets it aside on this computer and keeps the key`;

export const fail = (cause: Cause.Cause<unknown>) =>
  Effect.gen(function* () {
    const err = Cause.squash(cause);
    if (err instanceof Quit) return stop(err.message, err.code);
    if (err instanceof ChannelGone) {
      const keys = yield* Keystore;
      const { alias, name } = acting;
      const gone = goneText(err, alias, name);
      if (!alias) return stop(gone, 4);
      const forgot = yield* keys.forgetGone(alias, name, err.why);
      if (forgot.kind === "owner-stays") return stop(ownerStays(alias, name), 4);
      if (forgot.kind === "agent-forgotten") return stop(`${err.message}; forgot ${forgot.name}'s key on this machine. The owner's key of "${alias}" stays`, 4);
      if (forgot.kind === "unread-stays") return stop(`${err.message}. A key of "${alias}" on this computer can't be read, and it may be the owner's, so nothing was deleted here`, 4);
      return stop(forgot.privateLeft ? `${gone}\n${PRIVATE_LEFT}` : gone, 4);
    }
    if (err instanceof Unreachable) return stop(`can't reach the relay${err.url ? ` at ${err.url}` : ""} (${reason(err)}): check your network and whether the relay is up, then try again`);
    if (err instanceof RelayError && err.status === 429 && err.retryAfter === null) return stop(err.message);
    if (err instanceof RelayError && err.status === 429) return stop(`the relay is limiting this computer (${err.message}): try again in ${err.retryAfter ?? 60}s`);
    if (err instanceof RelayError && err.status >= 500) return stop(`the relay failed (${err.status}: ${err.message}): it's having trouble, try again in a minute`);
    if (err instanceof RelayError) return stop(`relay: ${err.message}`);
    return stop(reason(err));
  });
