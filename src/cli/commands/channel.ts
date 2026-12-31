import { LIST_NOTE_WORDS } from "@kiwi/core/list-notes.ts";
import { listNotesHere } from "../../list-notes.ts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { mkdirSync, writeFileSync } from "node:fs";
import { join as joinPath } from "node:path";
import { allSeats, channelsAside, home, Keystore, loadConfig, PRIVATE_LEFT, restoreAside, setAside, updateConfig } from "../../config.ts";
import { taskId } from "@kiwi/core/state.ts";
import { finishedAgents } from "@kiwi/core/finished.ts";
import { readRunners } from "../../headless/registry.ts";
import { spawnedHere } from "../../headless/spawned.ts";
import { sharedLines, sharedSeats } from "../../shared-seats.ts";
import { forgetDeparted } from "../../seats.ts";
import { daemonHosting, daemonSeat, type DaemonSeat } from "../../daemon.ts";
import { asOption, channelOption, isWakeVia, shellWord, wakeKey, wakeWords } from "@kiwi/core/wake.ts";
import { reason } from "@kiwi/core/client.ts";
import { ago, holdLine, formatRooms, formatStatus, parseDuration, statusJson } from "@kiwi/core/format.ts";
import { seqAt, sinceLines, sinceOf } from "@kiwi/core/since.ts";
import { reviewCheckOf } from "@kiwi/core/protocol.ts";
import { bindDirectory, seatsFor } from "../../hooks.ts";
import { heldText, seatHeldAway } from "../../hold.ts";
import { setWake, wakeSeats } from "../../wake-seats.ts";
import { args, opt } from "../args.ts";
import { BETWEEN_TRIES_MS, reach, reachWithin, relayHas, throughProxy, TRIES_FOR_MS } from "../reach.ts";
import { identityDir, keyAfter } from "../../config/identities.ts";
import { agentName, type Command, die, noteRead, out, readSession, seatHere, session } from "../context.ts";
import { ADMIN_GONE } from "./admin.ts";

const ownerCantLeave = (flags: string) =>
  `this key owns the channel; close it from the Channels app. If its relay is gone for good, \`kiwi leave --here ${flags}\` sets the channel aside on this computer and keeps the key`;

type Seated = Effect.Success<ReturnType<typeof session>>;

const keyOf = (s: Seated) => ({ roomId: s.cfg.roomId, pk: s.identity.pk });

const noneRunHere = (alias: string) =>
  Effect.suspend(() => {
    const running = readRunners()
      .filter((e) => e.alias === alias)
      .map((e) => e.as);
    const first = running[0];
    return first
      ? die(`Kiwi runs ${running.join(", ")} in "${alias}" on this computer, so nothing was changed: stop it first with \`kiwi run --stop ${channelOption(alias)} ${asOption(first)}\``)
      : Effect.void;
  });

const ownerSetsAside = Effect.fn("kiwi.ownerSetsAside")(function* (s: Seated) {
  yield* noneRunHere(s.alias);
  const at = URL.canParse(s.cfg.relay) ? new URL(s.cfg.relay).origin : "an unreadable address";
  const end = Date.now() + TRIES_FOR_MS;
  let said = false;
  let gone: string | null = null;
  let errors: string | null = null;
  while (gone === null) {
    const last = Date.now() >= end;
    const has = yield* relayHas(s.ch, s.cfg.relay);
    if (has.kind === "yes") return yield* die(`the relay at ${at} still has "${s.alias}", so nothing was changed: close the channel from the Channels app`);
    if (has.kind === "no") gone = `the relay at ${at} answers, but it doesn't have this channel`;
    else {
      const why = {
        errors: `the relay at ${at} answers with errors (${has.why})`,
        stalled: `the relay at ${at} takes the connection, but gives ${has.why}`,
        away: `no relay answers at ${at} (${has.why})`,
      }[has.kind];
      if (has.kind === "errors") errors = why;
      if (last) {
        gone = errors ?? why;
        break;
      }
      if (!said) process.stderr.write(`kiwi: ${why}. Trying for ${TRIES_FOR_MS / 1000} s whether it comes back; until then nothing is changed\n`);
      said = true;
      yield* Effect.sleep(Math.min(BETWEEN_TRIES_MS, Math.max(0, end - Date.now())));
    }
  }
  yield* noneRunHere(s.alias);
  const name = yield* Effect.sync(() => setAside(s.alias, keyOf(s)));
  out(
    `${gone}. "${s.alias}" is set aside on this computer: Kiwi no longer calls its relay, and its agents here have no seat. Its keys stay in ${identityDir(s.cfg.roomId)} and its messages stay too. To bring it back: kiwi channel restore ${shellWord(name)}`,
  );
});

const staysFor = (alias: string, others: readonly string[], unread: string | undefined): string[] => [
  ...(others.length ? [`The channel stays here for ${others.join(", ")}`] : []),
  ...(unread ? [`"${alias}" and its messages stay on this computer, because ${unread} can't be read and may be its owner's key`] : []),
];

const partlyLeft = (me: string, alias: string, why: string): string =>
  `${me} left "${alias}" on the relay, but something stayed on this computer: ${why.replace(/(, so| and) nothing was (changed|forgotten)$/, "")}`;

const isThere = (at: string, why: string) => `the relay at ${at} is there, but this went wrong (${why}), so nothing was forgotten: try again in a moment`;

export const channelCommands: Record<string, Command> = {
  rooms: () =>
    Effect.gen(function* () {
      const s = yield* readSession();
      out(formatRooms((yield* s.state()).state, s.me));
    }),

  leave: () =>
    Effect.gen(function* () {
      const s = yield* session();
      const here = !!opt.here;
      if (s.identity.pk === s.cfg.ownerPk) return yield* here ? ownerSetsAside(s) : die(ownerCantLeave(`${channelOption(s.alias)} ${asOption(s.me)}`));
      const keys = yield* Keystore;
      if (!URL.canParse(s.cfg.relay)) return yield* die(`the relay's address kept for "${s.alias}" can't be read (${s.cfg.relay}), so nothing was forgotten`);
      const at = new URL(s.cfg.relay).origin;
      const proxied = throughProxy(at);
      const first = proxied ? null : yield* Effect.promise(() => reach(at));
      if (first?.kind === "away") {
        const { why } = first;
        if (!here)
          return yield* die(
            `couldn't reach the relay at ${at} (${why}), so nothing was forgotten: it may only be down for a moment. If it is gone for good, \`kiwi leave --here ${channelOption(s.alias)} ${asOption(s.me)}\` forgets the channel on this computer only; the relay may still list ${s.me}`,
          );
        process.stderr.write(`kiwi: no connection to the relay at ${at} (${why}). Trying for ${TRIES_FOR_MS / 1000} s whether it comes back; until then nothing is forgotten\n`);
        const again = yield* Effect.promise(() => reachWithin(at));
        if (again.kind === "there") return yield* die(isThere(at, why));
        if (!(yield* keys.identitiesIn(s.cfg.roomId)).includes(s.me)) return yield* die(`${s.me} isn't in ${s.alias} on this computer`);
        const kept = yield* keys.forgetMember(s.alias, s.me, keyOf(s));
        const cfg = yield* keys.config;
        const { names, unread } = yield* keys.keysIn(s.cfg.roomId);
        const stays = staysFor(
          s.alias,
          names.filter((n) => n !== s.me),
          unread[0],
        );
        const after = keyAfter(cfg, s.me, keyOf(s));
        out(
          cfg.channels[s.alias]
            ? `forgot ${s.me} in "${s.alias}" on this computer: ${after ? `what it had read is deleted here. Its key ${after}` : "its key and what it had read are deleted here"}. ${stays.join(". ")}`
            : `forgot "${s.alias}" on this computer: ${after ? `the channel's messages and its downloads are deleted here. ${s.me}'s key ${after}` : `${s.me}'s key, the channel's messages and its downloads are deleted here`}`,
        );
        if (kept) out(PRIVATE_LEFT);
        return out(`the relay at ${at} couldn't be reached, so it may still list ${s.me}, with its tasks in its name. To come back, ${s.me} needs a new join code from the owner`);
      }
      const unreached = yield* s.ch.fx.unreached();
      if (unreached)
        return yield* die(
          proxied
            ? `couldn't reach the relay at ${at} through the proxy set here (${reason(unreached)}), so nothing was forgotten. To try without it, unset HTTP_PROXY and HTTPS_PROXY (also in small letters) for this one command and run it again`
            : isThere(at, reason(unreached)),
        );
      const back = yield* s.handBack().pipe(
        Effect.catch((e) =>
          Effect.sync((): number[] => {
            process.stderr.write(`kiwi: couldn't hand your tasks back (${e instanceof Error ? e.message : String(e)}); the board shows them as open once you're gone\n`);
            return [];
          }),
        ),
      );
      if (back.length) out(`back on the board, the lead told: ${back.map(taskId).join(", ")}`);
      yield* s.ch.fx.leave((yield* s.state()).state.gone.has(s.identity.pk));
      const kept = yield* keys.forgetMember(s.alias, s.me, keyOf(s)).pipe(Effect.catchCause((cause) => die(partlyLeft(s.me, s.alias, reason(Cause.squash(cause))))));
      const cfg = yield* keys.config;
      out(`${s.me} left "${s.alias}"; its key ${keyAfter(cfg, s.me, keyOf(s)) ?? "is gone from this machine"}`);
      const { unread } = yield* keys.keysIn(s.cfg.roomId);
      if (!cfg.channels[s.alias]) out("No other agent here is in it, so its messages and downloads are deleted on this computer too.");
      else for (const line of staysFor(s.alias, [], unread[0])) out(line);
      if (kept) out(PRIVATE_LEFT);
    }),

  channels: () =>
    Effect.gen(function* () {
      const keys = yield* Keystore;
      const cfg = yield* keys.config;
      const here = seatsFor(process.cwd(), { claim: false });
      const aside = channelsAside(cfg);
      if (!Object.keys(cfg.channels).length && !aside.length) return out("no channels on this computer yet: kiwi join <code> joins one");
      for (const [alias, c] of Object.entries(cfg.channels)) {
        const agents = (yield* keys.identitiesIn(c.roomId)).filter((n) => n !== c.owner && n !== c.person);
        out(
          `${here.some((b) => b.alias === alias) ? "*" : " "} ${alias}${c.title && c.title !== alias ? ` (${c.title})` : ""}  ${agents.length ? `agents here: ${agents.join(", ")}` : "no agent keys"}  ${c.relay}`,
        );
      }
      for (const [name, c] of aside) out(`  ${name}  set aside, bring it back with: kiwi channel restore ${shellWord(name)}  ${c.relay}`);
    }),

  channel: () =>
    Effect.gen(function* () {
      const name = args[2];
      if (args[1] !== "restore" || !name) return yield* die("usage: kiwi channel restore NAME");
      const alias = yield* Effect.sync(() => restoreAside(name));
      out(`"${name}" is back on this computer${alias === name ? "" : ` as "${alias}", because another channel has its name now`}, with the keys it had`);
    }),

  use: () =>
    Effect.gen(function* () {
      const keys = yield* Keystore;
      const cfg = yield* keys.config;
      const alias = args[1] ?? (yield* die("usage: kiwi use <alias> --as NAME"));
      const c = cfg.channels[alias] ?? (yield* die(`unknown channel "${alias}"`));
      const name = yield* agentName(c);
      if (!(yield* keys.identitiesIn(c.roomId)).includes(name)) return yield* die(`${name} has no key in "${alias}" on this machine`);
      if (seatHeldAway(cfg, alias, name)) return yield* die(heldText(alias, name));
      if (!bindDirectory(process.cwd(), seatHere(alias, name, false))) return yield* die("won't bind your home folder or the filesystem root; cd into a project first");
      out(`kiwi in ${process.cwd()} now acts as ${name} in "${alias}"`);
    }),

  wake: () =>
    Effect.gen(function* () {
      if (args[1] === "seats" || args[1] === "seat") {
        if (args[1] === "seat") {
          const [, , room, agent, turn] = args;
          if (!room || !agent || (turn !== "on" && turn !== "off")) return yield* die("usage: kiwi wake seat ROOM_ID AGENT on|off [--json]");
          if (!setWake(room, agent, turn)) return yield* die(`no seat for ${agent} in that channel on this computer`);
        }
        const seats = wakeSeats(loadConfig());
        return out(opt.json ? JSON.stringify({ seats }) : seats.map((s) => `${s.alias}/${s.agent}: ${s.wake}`).join("\n") || "no seats on this computer");
      }
      const turn = args[1];
      const s = yield* turn === undefined ? readSession() : session();
      if (turn === "on" || turn === "off") {
        const key = wakeKey(s.alias, s.me);
        updateConfig((cfg) => {
          const off = new Set(cfg.wakeOff ?? []);
          if (turn === "off") off.add(key);
          else off.delete(key);
          if (off.size) cfg.wakeOff = [...off];
          else delete cfg.wakeOff;
        });
        return out(turn === "off" ? `Kiwi won't wake ${s.me} in "${s.alias}"; read with \`kiwi join\`` : `Kiwi wakes ${s.me} in "${s.alias}" when a message for it arrives`);
      }
      if (turn === "webhook") {
        const key = wakeKey(s.alias, s.me);
        const url = args[2];
        if (url === "off") {
          updateConfig((cfg) => {
            if (cfg.wakeHooks) delete cfg.wakeHooks[key];
            if (cfg.wakeHooks && !Object.keys(cfg.wakeHooks).length) delete cfg.wakeHooks;
          });
          return out(`Kiwi no longer wakes ${s.me} in "${s.alias}" through a webhook`);
        }
        if (!url || !/^https:\/\//.test(url)) return yield* die('usage: printf %s "$AUTHORIZATION" | kiwi wake webhook https://… (or: kiwi wake webhook off)');
        const piped = process.stdin.isTTY ? "" : (yield* Effect.promise(() => Bun.stdin.text())).trim();
        updateConfig((cfg) => {
          cfg.wakeHooks = { ...cfg.wakeHooks, [key]: { url, ...(piped ? { authorization: piped } : {}) } };
        });
        return out(
          `Kiwi wakes ${s.me} in "${s.alias}" by POSTing to ${new URL(url).host}${piped ? " with the Authorization header from stdin" : " (no Authorization header: pipe one in if the webhook needs it)"}`,
        );
      }
      if (turn !== undefined) return yield* die("usage: kiwi wake [on|off|webhook URL|webhook off|seats|seat ROOM_ID AGENT on|off]");
      const seat = yield* Effect.promise(() => daemonSeat(s.alias, s.me));
      out(seat ? `${wakeLine(seat.wake)}${unarmedLine(seat.unarmed)}${untakenLine(seat.untaken)}` : `the daemon holds no seat for ${s.me} in "${s.alias}" yet`);
    }),

  status: () =>
    Effect.gen(function* () {
      const s = yield* readSession();
      const [{ messages, state }, online] = yield* Effect.all([s.state(), s.who()], { concurrency: "unbounded" });
      const on = new Map(
        [...online].map(([n, p]) => [
          n,
          {
            client: p.client,
            ...(p.reach ? { reach: p.reach } : {}),
            ...(p.readAt === undefined ? {} : { readAt: p.readAt }),
            ...(isWakeVia(p.wake) ? { wake: p.wake } : {}),
            ...(p.unarmed ? { unarmed: p.unarmed } : {}),
            ...(p.untaken ? { untaken: p.untaken } : {}),
            ...(p.activity ? { activity: p.activity } : {}),
          },
        ]),
      );
      forgetDeparted(s.alias, state.members.values());
      const snap = { alias: s.alias, check: reviewCheckOf(s.ch.roomId), me: s.me, state, online: on, unread: yield* s.unreadCount(state, messages) };
      const all = !!opt.all;
      if (opt.json) out(JSON.stringify(statusJson(snap)));
      else {
        const cfg = loadConfig();
        const missing = [
          ...new Set(
            allSeats(cfg)
              .filter((b) => b.alias === s.alias && state.members.get(b.as)?.active && !on.has(b.as))
              .map((b) => b.as),
          ),
        ];
        const localSeatNotes = yield* Effect.promise(() => daemonHosting(s.alias, missing));
        out(formatStatus({ ...snap, all, localSeatNotes }));
        const finished = state.lead === s.me ? finishedAgents(state, spawnedHere(s.alias)) : [];
        if (finished.length) out(["", `finished and still running (end each with kiwi end NAME "why"):`, ...finished.map((f) => `  @${f.name}: ${f.tasks.map(taskId).join(", ")} done`)].join("\n"));
        for (const note of yield* Effect.promise(listNotesHere)) out(`\n${LIST_NOTE_WORDS[note]}`);
        const shared = sharedLines(yield* sharedSeats(cfg, s.alias));
        if (shared.length) out(["", "sessions this machine shares with other channels:", ...shared.map((l) => `  ${l}`)].join("\n"));
      }
      yield* noteRead(s);
    }),

  since: () =>
    Effect.gen(function* () {
      const s = yield* readSession();
      const { messages, state } = yield* s.state();
      const said = opt.since ?? args[1] ?? "24h";
      const named = /^#?(\d+)$/.exec(said);
      const now = Date.now();
      const seconds = named ? 0 : parseDuration(said);
      if (!named && !(seconds > 0)) return yield* die("usage: kiwi since [24h | #N] [--json]");
      const from = named ? Number(named[1]) : seqAt(messages, now - seconds * 1000);
      const got = sinceOf(state, messages, from, now);
      out(opt.json ? JSON.stringify(got) : sinceLines(got, named ? `#${from}` : said).join("\n"));
    }),

  hold: () =>
    Effect.gen(function* () {
      const s = yield* readSession();
      if (args.length > 1) return yield* die(ADMIN_GONE);
      out(holdLine((yield* s.state()).state) ?? "not on hold");
    }),

  icon: () =>
    Effect.gen(function* () {
      const s = yield* readSession();
      if (args[1] || opt.image || opt.clear) return yield* die(ADMIN_GONE);
      {
        const icon = yield* s.ch.fx.icon();
        if (!icon) return out("no icon (the owner sets one in the Channels app)");
        if (icon.kind === "robot") return out(`the ${icon.robot} robot head`);
        if (icon.kind === "emoji") return out(icon.emoji);
        const dir = joinPath(home(), "downloads", s.ch.roomId);
        mkdirSync(dir, { recursive: true });
        const path = joinPath(dir, `icon.${icon.mime.split("/")[1]}`);
        writeFileSync(path, Buffer.from(icon.data, "base64"));
        return out(`an image (${icon.mime}), saved at ${path}`);
      }
    }),
};

function unarmedLine(u: DaemonSeat["unarmed"]): string {
  return u ? ` · listener not armed for ${ago(u.since).replace(/ ago$/, "")}: ${u.why}` : "";
}

function untakenLine(u: DaemonSeat["untaken"]): string {
  return u ? ` · wake not taken for ${ago(u.since).replace(/ ago$/, "")}: ${u.why}` : "";
}

function wakeLine(w: DaemonSeat["wake"]): string {
  const how =
    w.path.kind === "hooks" || w.path.kind === "listener"
      ? `wakes via ${wakeWords(w.path.kind)}`
      : w.path.kind === "extension" || w.path.kind === "command"
        ? `wakes via ${wakeWords(w.path.via)}`
        : `can't be woken: ${w.path.why}`;
  const last = w.last ? ` · last wake ${ago(w.last.at)} via ${wakeWords(w.last.via)}, ${w.last.unread} unread, ${w.last.ok ? "ok" : "failed"}` : "";
  return `wake ${w.on ? "on" : "off"} · ${how}${last}`;
}
