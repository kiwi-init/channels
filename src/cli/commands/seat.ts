import * as Effect from "effect/Effect";
import { Keystore, loadConfig } from "../../config.ts";
import { sharedLines, sharedSeats } from "../../shared-seats.ts";
import { SEAT_LIST_VERSION, seatList, seatListLines } from "../../seat-list.ts";
import { sessionLiveness } from "../../up/liveness.ts";
import { bindHeldSeat, holdSeat, isSeatHarness, newSeatToken, releaseSeat, releaseStale, SEAT_TOKEN, type HeldSession, type HoldChange } from "../../hold.ts";
import { args, opt } from "../args.ts";
import { agentName, channelAlias, type Command, config, die, out, type Quit } from "../context.ts";

const USAGE = `usage: kiwi seat list [--all] [--json] | shared [--json] | hold | bind --harness HARNESS (--session ID [--pid PID] | --pid PID for kimi) | release [--stale [--force]] (bind and release read ${SEAT_TOKEN}; release --stale needs none)`;

export const seatNamed = Effect.gen(function* () {
  const alias = yield* channelAlias();
  const ch = (yield* config).channels[alias];
  if (!ch) return yield* die(`unknown channel "${alias}" (see: kiwi channels)`);
  const name = yield* agentName(ch);
  if (!(yield* (yield* Keystore).identitiesIn(ch.roomId)).includes(name)) return yield* die(`${name} has no key in "${alias}" on this machine`);
  return { alias, name };
});

const settled = (change: HoldChange, alias: string, name: string, done: string) => {
  switch (change.kind) {
    case "changed":
      return Effect.sync(() => out(done));
    case "no-seat":
      return die(`${name} has no seat in ${alias} on this computer: kiwi join from its folder first`);
    case "not-held":
      return die(`${name} in ${alias} isn't held: kiwi seat hold first`);
    case "other-holder":
      return die(`${name} in ${alias} is held with another ${SEAT_TOKEN}`);
  }
};

const boundTo = Effect.suspend((): Effect.Effect<HeldSession, Quit> => {
  const harness = opt.harness;
  const session = opt.session;
  const pid = opt.pid === undefined ? undefined : Number(opt.pid);
  if (!isSeatHarness(harness) || (pid !== undefined && !(Number.isInteger(pid) && pid > 0))) return die(USAGE);
  switch (harness) {
    case "grok-bot":
      return die("a Grok Bot has no session to bind: its routine's webhook wakes it");
    case "kimi":
      return pid ? Effect.succeed({ harness, pid, ...(session ? { served: session } : {}) }) : die("Kimi Code's seat is its process: pass --pid PID (and --session ID for a session kimi web serves)");
    default:
      return session ? Effect.succeed({ harness, session, ...(pid ? { pid } : {}) }) : die(USAGE);
  }
});

const tokenOrUsage = Effect.suspend(() => {
  const token = process.env[SEAT_TOKEN];
  return token ? Effect.succeed(token) : die(`${USAGE}: ${SEAT_TOKEN} isn't set`);
});

export const seatCommands: Record<string, Command> = {
  seat: () =>
    Effect.gen(function* () {
      const sub = args[1];
      if (sub === "shared") {
        const seats = yield* sharedSeats(loadConfig());
        return out(opt.json ? JSON.stringify({ seats }) : sharedLines(seats).join("\n") || "no session on this computer runs seats in more than one channel");
      }
      if (sub === "list") {
        const seats = yield* seatList(loadConfig(), (b) => sessionLiveness(b), !!opt.all);
        return out(opt.json ? JSON.stringify({ version: SEAT_LIST_VERSION, seats }) : seatListLines(seats).join("\n") || "no agent session runs on this computer");
      }
      if (sub === "hold") {
        const given = process.env[SEAT_TOKEN];
        const token = given || newSeatToken();
        const { alias, name } = yield* seatNamed;
        yield* settled(holdSeat(alias, name, token), alias, name, given ? `${name} in ${alias} is held` : token);
        process.stderr.write(`kiwi: only a process with this ${SEAT_TOKEN} reads for ${name} in ${alias} until kiwi seat bind hands it to a session\n`);
        return;
      }
      if (sub === "bind") {
        const to = yield* boundTo;
        const token = yield* tokenOrUsage;
        const { alias, name } = yield* seatNamed;
        return yield* settled(
          bindHeldSeat(alias, name, token, to, "person"),
          alias,
          name,
          `${name} in ${alias} is bound to ${to.harness} ${to.harness === "kimi" ? `process ${to.pid}` : `session ${to.session}`}`,
        );
      }
      if (sub === "release" && opt.stale) {
        const { alias, name } = yield* seatNamed;
        const freed = releaseStale(alias, name, !!opt.force);
        switch (freed.kind) {
          case "changed":
            return out(`${name} in ${alias} is released: its loop is gone`);
          case "no-seat":
            return yield* die(`${name} has no seat in ${alias} on this computer`);
          case "not-held":
            return yield* die(`${name} in ${alias} isn't held`);
          case "alive":
            return yield* die(`${name} in ${alias} is held by its loop, still running as pid ${freed.pid}: stop it with a plain kill ${freed.pid} (not -9), and it releases the seat itself`);
          case "unknown":
            return yield* die(
              `${name} in ${alias} is held by a loop from an older Kiwi, which records no process. Check that no kiwi loop for ${name} runs on this computer, then run kiwi seat release --stale --force`,
            );
        }
      }
      if (sub === "release") {
        const token = yield* tokenOrUsage;
        const { alias, name } = yield* seatNamed;
        return yield* settled(releaseSeat(alias, name, token), alias, name, `${name} in ${alias} is released`);
      }
      return yield* die(USAGE);
    }),
};
