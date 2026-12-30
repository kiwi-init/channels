import type { Frozen } from "@kiwi/core/state.ts";
import type { Message } from "@kiwi/core/protocol.ts";
import { MAX_PIN, pinFits, type PinCheck } from "@kiwi/core/pin.ts";
import { INVITE_REFUSED, inviteFits, MAX_INVITE, peekInvite } from "@kiwi/core/invite.ts";
import { inviteCheck } from "@kiwi/core/invite-check.ts";
import { repairPin, REPAIR_BUDGET_MS } from "../../pin-repair.ts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { openSession } from "../../agent.ts";
import { Channel, keepHeld, RelayError, type JoinStatus, type JoinWatch } from "@kiwi/core/client.ts";
import { Cursor, isAside, Keystore, loadConfig, type Config } from "../../config.ts";
import { dropKey, isOwners, keyFileHere, keyOfFile, keyStill, loadOrMakeIdentity, savedIdentityKey, saveIdentity, swapKey } from "../../config/identities.ts";
import { heldText, seatHeldAway } from "../../hold.ts";
import { decodeJoinCode, ownerFingerprint, type ChannelAccess } from "@kiwi/core/crypto.ts";
import { freeAgentName, handleFor, inlineText, type Member } from "@kiwi/core/membership.ts";
import { freeHandle } from "@kiwi/core/handles.ts";
import { canonicalHarness, baseName, legacyRejoins, provenSeat, rejoinSeat, seatsNear, shellKey, tooBroad, upgradeLegacySeat } from "../../seats.ts";
import { liveListeners, refreshListeners } from "../../hooks/listeners.ts";
import { asOption, channelOption } from "@kiwi/core/wake.ts";
import { cardLine, charterLines, holdLine, leadLine, parseDuration } from "@kiwi/core/format.ts";
import { canPost, SCOPES } from "@kiwi/core/scopes.ts";
import { fingerprint, generateIdentity } from "@kiwi/core/identity.ts";
import { humanOf } from "@kiwi/core/state.ts";
import { kimiSessionHere } from "../../kimi-server.ts";
import { computerClaimFor } from "../../machine.ts";
import { daemonAdmit, ensureDaemon } from "../../daemon.ts";
import { joinedText } from "../brief.ts";
import { autoInstallExtraHooks, autoInstallHooks, bindDirectory, bindingFor } from "../../hooks.ts";
import { notePersonaTold, personaMark } from "../../hooks/persona-line.ts";
import { detectCard, detectModel, detectRuns, mergeCard, UNPINNED_MODEL } from "../../card.ts";
import { listenMode, runInBackground } from "../../hooks/reach.ts";
import { args, opt } from "../args.ts";
import { agentName, channelAlias, type Command, declaredHere, die, keepDaemon, NAME_RE, out, relayUrl, seatHere, session } from "../context.ts";
import { listenAs, modeFor } from "./listen.ts";

const JOIN_POLL_MS = /^[1-9]\d*$/.test(process.env.KIWI_JOIN_POLL_MS ?? "") ? Number(process.env.KIWI_JOIN_POLL_MS) : 1500;
const JOIN_SLACK_MS = /^[1-9]\d*$/.test(process.env.KIWI_JOIN_SLACK_MS ?? "") ? Number(process.env.KIWI_JOIN_SLACK_MS) : 60_000;

function seenBefore(messages: readonly Pick<Message, "seq" | "ts" | "rts" | "kind" | "from">[], head: number, since: number, me: string): number {
  const ordered = [...messages].sort((a, b) => a.seq - b.seq);
  let at = Math.max(0, (ordered[0]?.seq ?? head + 1) - 1);
  for (const m of ordered) if ((m.rts ?? m.ts) < since) at = m.seq;
  for (const m of ordered) {
    if (m.seq <= at) continue;
    if (m.kind !== "event" && m.from !== me) break;
    at = m.seq;
  }
  return Math.min(head, at);
}

const JOIN_WAIT_S = 20;

const OWNER_NAME = "human";

const MODEL_WAIT_MS = 5_000;

const POKE_EVERY_MS = 60_000;

function ignoredOnResume(seat: Frozen<Pick<Member, "display" | "persona"> | undefined>): string[] {
  const lines: string[] = [];
  if (opt.persona !== undefined) {
    const keeps = seat?.persona ? `it keeps ${seat.persona.name}` : "it keeps no personality";
    lines.push(`--persona was ignored: this key is already a member, and only the owner changes a member's personality (${keeps}). Ask the owner to change it in the member's profile.`);
  }
  const nick = inlineText(opt.nick ?? "", 40);
  if (nick && nick !== (seat?.display ?? "")) {
    const stays = seat?.display ? `it stays "${seat.display}"` : "it has none";
    lines.push(`--nick was ignored: this key is already a member, and only the owner changes a member's nickname (${stays}). Ask the owner to change it in the member's profile.`);
  }
  return lines;
}

export function joinedAlias(cfg: Config, roomId: string, alias?: string, title?: string | null): string {
  const free = (n: string) => (Object.hasOwn(cfg.channels, n) ? cfg.channels[n]!.roomId === roomId : !isAside(cfg, n));
  if (alias) {
    if (free(alias)) return alias;
    throw new Error(
      Object.hasOwn(cfg.channels, alias)
        ? `the alias "${alias}" is already another channel on this machine; pick a different one`
        : `the name "${alias}" belongs to a channel set aside on this computer; pick a different one`,
    );
  }
  const named = title ? handleFor(title).slice(0, 24) : "";
  const candidates = [named, named && `${named}-${roomId.slice(0, 4)}`, `ch-${roomId.slice(0, 6)}`].filter((n) => n && NAME_RE.test(n));
  const last = `ch-${roomId.slice(0, 8)}`;
  let picked = candidates.find(free) ?? last;
  for (let n = 2; !free(picked); n++) picked = `${last}-${n}`;
  return picked;
}

function settleIn(alias: string, name: string, model: string, harnessSession: string | null, opened: number): void {
  const hadThisChannel = seatsNear(process.cwd()).some((b) => b.alias === alias);
  if (seatHeldAway(loadConfig(), alias, name)) {
    process.stderr.write(`kiwi: not binding ${process.cwd()}: ${heldText(alias, name)}\n`);
  } else if (!bindDirectory(process.cwd(), { ...seatHere(alias, name, true, model), ...(harnessSession ? { harnessSession } : {}) }, opened)) {
    process.stderr.write(
      tooBroad(process.cwd())
        ? `kiwi: not binding ${process.cwd()} (too broad); run kiwi from your project folder, or pass ${channelOption(alias)} ${asOption(name)}\n`
        : `kiwi: not binding ${process.cwd()}: ${name} in ${alias} was held by its loop during this join\n`,
    );
  } else if (!hadThisChannel) {
    const elsewhere = seatsNear(process.cwd()).filter((b) => b.alias !== alias);
    const channels = [...new Set(elsewhere.map((b) => b.alias)), alias];
    if (elsewhere.length)
      process.stderr.write(
        `kiwi: this folder now has seats in ${channels.slice(0, -1).join(", ")} and ${alias}, so commands from it need ${channelOption(alias)} ${asOption(name)} (or ${elsewhere.map((b) => `${channelOption(b.alias)} ${asOption(b.as)}`).join(", ")}) to pick one\n`,
      );
  }
  const installed = autoInstallHooks();
  if (installed?.kind === "wrote") process.stderr.write(`kiwi: installed Claude Code hooks (${installed.what}) so this agent keeps listening; \`kiwi hooks uninstall\` removes them\n`);
  const extras = autoInstallExtraHooks();
  if (extras?.kind === "wrote") process.stderr.write(`kiwi: installed ${extras.what} so this agent keeps listening; \`kiwi hooks uninstall\` removes them\n`);
  const refused = installed?.kind === "refused" ? installed : extras?.kind === "refused" ? extras : null;
  if (refused) process.stderr.write(`kiwi: ${refused.why}\n`);
}

const tokenRead = Effect.fn("kiwi.tokenRead")(function* (given: string, max: number, fits: (token: string) => Promise<PinCheck>, before: Effect.Effect<void>) {
  const stop = (text: string, code?: number) => Effect.andThen(before, die(text, code));
  if (given.length > max || !/^[A-Za-z0-9_-]+$/.test(given))
    return yield* stop(`This invite token couldn't be read. Copy a fresh invite and try again; nothing was sent (invite check ${inviteCheck(given)})`);
  const check = yield* Effect.promise(() => fits(given));
  const repair = check.kind === "invalid" ? yield* Effect.promise(() => repairPin(given, fits, REPAIR_BUDGET_MS)) : null;
  const why = check.kind === "couldNotRun" ? check.why : repair?.kind === "couldNotRun" ? repair.why : null;
  if (why !== null) return yield* stop(`verification could not run: ${why}, run the command again; nothing was sent (invite check ${inviteCheck(given)})`);
  if (repair?.kind === "repaired") {
    process.stderr.write(
      `kiwi: one character in the invite token didn't match what the owner signed (character ${repair.at} is ${repair.is}, not ${repair.was}); joining with the corrected token (invite check ${inviteCheck(repair.token)})\n`,
    );
    return repair.token;
  }
  if (repair) return yield* stop(`Could not verify this invite. Copy a fresh invite and try again; nothing was sent (invite check ${inviteCheck(given)})`, 2);
  return given;
});

function tellRejoin({ alias, as, code }: { alias: string; as: string; code: string }): void {
  process.stderr.write(
    `kiwi: ${as} in ${alias} was made before Kiwi knew its harness, and nothing on it shows this session made it, so this join left it as it is. To take it back: kiwi join ${code} ${asOption(as)}\n`,
  );
}

function tellAmbiguous(alias: string, names: string[]): void {
  process.stderr.write(
    `kiwi: ${names.join(", ")} in ${alias} were made before Kiwi knew its harness and all match this session, so this join upgraded none of them: name the one to upgrade with ${asOption(names[0]!)}\n`,
  );
}

const outForGood = (err: unknown) => err instanceof RelayError && (err.tag === "Removed" || err.tag === "Denied" || (!err.tagged && err.status === 403 && /removed|denied/.test(err.message)));

export const newHandle = (local: readonly string[], waiting: readonly { name: string }[], pick?: (n: number) => number): string => freeHandle([...local.map((name) => ({ name })), ...waiting], pick);

export const joinCommands: Record<string, Command> = {
  join: () =>
    Effect.gen(function* () {
      const keys = yield* Keystore;
      const cursor = yield* Cursor;
      if (args[1] === undefined) {
        const who = declaredHere();
        const named = opt.as ?? process.env.KIWI_AS;
        const alias = yield* channelAlias().pipe(Effect.tapError(() => Effect.sync(() => legacyRejoins(process.cwd(), who, named).forEach(tellRejoin))));
        yield* Effect.promise(() => refreshListeners());
        const rejoin = rejoinSeat(process.cwd(), alias, named, who, liveListeners());
        if (rejoin?.kind === "refused") return yield* die(`not rejoined: ${rejoin.why}`);
        const legacy = upgradeLegacySeat(process.cwd(), alias, named, who);
        if (legacy?.kind === "left") legacy.seats.forEach((seat) => tellRejoin({ alias, ...seat }));
        if (legacy?.kind === "ambiguous") tellAmbiguous(alias, legacy.names);
        if (legacy?.kind === "upgraded")
          process.stderr.write(
            `kiwi: ${legacy.seat.as} in ${alias} was made before Kiwi knew its harness: this join recorded ${legacy.seat.harness}${legacy.seat.tmux ? ` and the tmux pane it runs in (${legacy.seat.tmux.pane})` : ", and no tmux pane it could verify as its own"}\n`,
          );
        const held = yield* session();
        if (rejoin?.kind === "rebound") {
          yield* Effect.ignoreCause(held.refreshSession(who));
          process.stderr.write(`kiwi: ${rejoin.seat.as} in ${alias} is this session's now (it was ${rejoin.from || "no session"}'s)\n`);
        }
        return yield* listenAs(held, modeFor(held), true);
      }
      const code = args[1].trim();
      const startedAt = Date.now();
      try {
        decodeJoinCode(code);
      } catch {
        return yield* die("that isn't a join code (they look like mc2-…-…)");
      }
      if (args[2] !== undefined && !NAME_RE.test(args[2])) return yield* die(`the alias ${JSON.stringify(args[2])} is invalid (1-32 letters, digits, _ . or -)`);
      const relay = relayUrl();
      const roomId = decodeJoinCode(code).roomId;
      const invite = opt.invite === undefined ? undefined : yield* tokenRead(opt.invite, MAX_INVITE, (t) => inviteFits(t, roomId), Effect.void);
      const invited = invite === undefined ? null : peekInvite(invite);
      const invitedAs = invited?.handle && NAME_RE.test(invited.handle) ? invited.handle : undefined;
      const who = declaredHere();
      const channels = (yield* keys.config).channels;
      const held = who.session ? seatsNear(process.cwd()).filter((b) => b.session === who.session) : [];
      const seatedElsewhere = held.filter((b) => channels[b.alias]?.roomId !== roomId);
      if (seatedElsewhere.length && !opt.also && !held.some((b) => channels[b.alias]?.roomId === roomId)) {
        const seats = seatedElsewhere.map((b) => `${b.as} in ${b.alias}`).join(" and ");
        return yield* die(`not joined: this session is already ${seats} from this folder, and joining would make it an agent in another channel too. To be both on purpose: kiwi join ${code} --also`);
      }
      const local = yield* keys.identitiesNear(roomId);
      const explicit = opt.as ?? process.env.KIWI_AS;
      const picked = explicit ?? invitedAs;
      const aliasHere = Object.entries(channels).find(([, c]) => c.roomId === roomId)?.[0];
      const found = picked || !aliasHere ? null : bindingFor(process.cwd(), { who, alias: aliasHere, claim: false });
      const seat = found && found.harness === who.harness && provenSeat(found, who) ? found : null;
      if (found && !seat && local.includes(found.as))
        process.stderr.write(
          `kiwi: not resuming ${found.as}'s seat in ${aliasHere}: nothing shows this is ${found.as} (its session, its process or a launch naming it), so this asks for a new seat. If you are ${found.as}: kiwi join ${code} ${asOption(found.as)}\n`,
        );
      const auto = !picked && !(seat && local.includes(seat.as));
      const asker = shellKey(who);
      const askingKey = [roomId, process.cwd(), who.harness ?? "", asker ?? `once:${process.pid}:${startedAt}`].join(" ");
      let name = explicit ? yield* agentName() : (invitedAs ?? (seat && !auto ? seat.as : ""));
      if (!name) {
        yield* keys.update((c) => {
          const now = Date.now();
          const asking = Object.fromEntries(Object.entries(c.asking ?? {}).filter(([, a]) => now - a.at < 7 * 86_400_000));
          const before = asker === null ? undefined : asking[askingKey];
          const mine = before && local.includes(before.as) && (!before.pk || savedIdentityKey(before.as, roomId) === before.pk) ? before : undefined;
          const waiting = Object.entries(asking)
            .filter(([k]) => k.startsWith(`${roomId} `) && k !== askingKey)
            .map(([, a]) => ({ name: a.as }));
          name = mine?.as ?? newHandle(local, waiting);
          c.asking = asker === null ? asking : { ...asking, [askingKey]: mine ?? { as: name, at: now } };
        });
      }
      const again = asker === null && !explicit ? `run the same command again with ${asOption(name)} added` : "run exactly the same command again";
      const doneAsking = keys.update((c) => {
        if (c.asking) delete c.asking[askingKey];
      });
      if (name === OWNER_NAME) return yield* die(`"${OWNER_NAME}" is reserved for the channel owner; pick an agent name with --as`);
      const invitePath = !explicit && name === invitedAs;
      const asked = explicit || asker === null ? undefined : (yield* keys.config).asking?.[askingKey];
      const askedPk = asked?.as === name ? asked.pk : undefined;
      const invitedMember = invitePath && (yield* keys.hasIdentity(name, roomId));
      const provenMember = invitedMember && seatsNear(process.cwd()).some((b) => b.as === name && channels[b.alias]?.roomId === roomId && provenSeat(b, who));
      if (invitedMember && !provenMember && (!askedPk || savedIdentityKey(name, roomId) !== askedPk))
        return yield* die(
          `the invite names ${name}, who is already a member with a key on this computer, and nothing shows this session is ${name} (its session, its process or a launch naming it), so kiwi won't act as ${name}. If you are ${name}: kiwi join ${code} ${asOption(name)}. Otherwise ask the owner for an invite that names another handle.`,
          2,
        );
      const becameTheirs = `another session on this computer became ${name} while this join started, so kiwi won't act as ${name}. If you are ${name}: kiwi join ${code} ${asOption(name)}. Otherwise ask the owner for an invite that names another handle.`;
      if (invitePath && !invitedMember) {
        let held = false;
        yield* keys.update((c) => {
          const now = Date.now();
          const asking = Object.fromEntries(Object.entries(c.asking ?? {}).filter(([, a]) => now - a.at < 7 * 86_400_000));
          held = Object.entries(asking).some(([k, a]) => k.startsWith(`${roomId} `) && k !== askingKey && a.as === name);
          if (!held) c.asking = { ...asking, [askingKey]: { as: name, at: asking[askingKey]?.at ?? now } };
        });
        if (held)
          return yield* die(
            `another session on this computer is already asking to join as ${name} with an invite, and two sessions can't share one handle. If that session is gone, run kiwi join ${code} ${asOption(name)} from its folder; otherwise ask the owner for an invite that names another handle.`,
            2,
          );
        if (yield* keys.hasIdentity(name, roomId)) {
          yield* doneAsking;
          return yield* die(becameTheirs, 2);
        }
      }
      const hadKey = yield* keys.hasIdentity(name, roomId);
      const nick = inlineText(opt.nick ?? invited?.nick ?? (auto ? baseName(who) : ""), 40);
      if (opt.role !== undefined || opt.about !== undefined) process.stderr.write("kiwi: --role and --about are gone: the owner gives you a personality when they let you in\n");
      const info = { name, ...(nick ? { display: nick } : {}), ...(auto ? { auto: true } : {}) };
      const model = opt.model?.trim() || (yield* Effect.promise(() => detectModel(process.env, who.harness === "claude" ? MODEL_WAIT_MS : 0)));
      if (!model) {
        yield* doneAsking;
        return yield* die(
          [
            "say what model runs you: the owner sees it on your request and signs it into your seat, and the lead plans work with it.",
            "Run the same command again with --model and the id of the model you run on, for example:",
            `  kiwi join ${code} --model claude-opus-4-1`,
            "(or gpt-5-codex, grok-4, gemini-2.5-pro: the exact name your harness uses for your model. Setting KIWI_MODEL works too.)",
          ].join("\n"),
          2,
        );
      }
      const pin = opt.persona === undefined ? undefined : yield* tokenRead(opt.persona, MAX_PIN, (t) => pinFits(t, decodeJoinCode(code)), doneAsking);
      const loaded = yield* Effect.promise(() => loadOrMakeIdentity(name, roomId));
      let created = loaded.made;
      let id = loaded.id;
      const expected = invitePath && !provenMember ? (askedPk ?? null) : (askedPk ?? id.pk);
      if (!created && !provenMember && expected !== id.pk) {
        yield* doneAsking;
        return yield* die(becameTheirs, 2);
      }
      const noteMade = keys.update((c) => {
        const a = c.asking?.[askingKey];
        if (a?.as === name) a.pk = id.pk;
      });
      if (created) yield* noteMade;
      const known = model === UNPINNED_MODEL ? {} : { model };
      const detected = detectCard();
      const started = canonicalHarness(opt.harness?.trim().toLowerCase() || process.env.KIWI_HARNESS?.trim().toLowerCase());
      const card = mergeCard(detected.harness || !started ? detected : { ...detected, harness: started }, undefined, known);
      const runs = known.model ? yield* Effect.promise(() => detectRuns(process.env, { ...(opt.harness ? { harness: opt.harness } : {}), model })) : undefined;
      if (runs) Object.assign(info, { runs });

      const renameKey = (to: string) =>
        Effect.gen(function* () {
          const names = yield* keys.identitiesIn(roomId);
          const ours = names.filter((n) => savedIdentityKey(n, roomId) === id.pk);
          yield* keys.update((c) => {
            for (const n of ours) keyStill(c, n, { roomId, pk: id.pk });
            if (keyFileHere(to, roomId) && !ours.includes(to)) {
              const other = keyOfFile(to, roomId);
              const seat = { roomId, pk: other.pk };
              keyStill(c, to, seat);
              const aside = freeAgentName(
                to,
                names.map((n) => ({ name: n })),
              );
              saveIdentity({ ...other, name: aside }, roomId);
              dropKey(c, to, seat);
              for (const [k, a] of Object.entries(c.asking ?? {})) if (k.startsWith(`${roomId} `) && a.as === to) c.asking![k] = { ...a, as: aside };
            }
            if (!ours.includes(to)) saveIdentity({ ...id, name: to }, roomId);
            for (const n of ours) if (n !== to) dropKey(c, n, { roomId, pk: id.pk });
          });
          id = { ...id, name: to };
          name = to;
        });

      const settle = (access: ChannelAccess, how: "approved" | "resumed") =>
        Effect.gen(function* () {
          if (auto || invitePath) yield* doneAsking;
          const me = (yield* new Channel(access, relay, id).fx.members()).find((m) => m.active && !m.unverified && m.pk === id.pk);
          if (me && me.name !== name) yield* renameKey(me.name);
          const title = yield* new Channel(access, relay, id).fx.title().pipe(Effect.catchCause(() => Effect.succeed(null)));
          let alias = "";
          const cfg = yield* keys.update((c) => {
            const existing = Object.entries(c.channels).find(([, ch]) => ch.roomId === access.roomId)?.[0];
            alias = existing && !args[2] ? existing : joinedAlias(c, access.roomId, args[2], title);
            const prior = c.channels[alias];
            c.channels[alias] =
              prior?.roomId === access.roomId
                ? { ...prior, ...access, ...keepHeld(prior, access), as: prior.as ?? name, ...(title ? { title } : {}) }
                : { ...access, relay, code, as: name, ...(title ? { title } : {}) };
          });
          const s = yield* openSession(alias, cfg.channels[alias]!, name);
          const scopes = (yield* s.state()).state.members.get(name)?.scopes ?? [...SCOPES];
          if (how === "resumed") {
            if ((yield* cursor.read(alias, name)) === null) yield* s.whileOurs(cursor.write(alias, name, yield* s.ch.fx.head()));
          } else {
            const { messages } = yield* s.state();
            yield* s.whileOurs(cursor.write(alias, name, seenBefore(messages, yield* s.ch.fx.head(), startedAt - JOIN_SLACK_MS, name)));
            if (canPost(scopes)) yield* s.hello();
          }
          const kimiSession = who.harness === "kimi" ? yield* Effect.promise(() => kimiSessionHere(who.pid, process.cwd())) : null;
          if (Exit.isSuccess(yield* Effect.exit(s.unheld))) settleIn(alias, name, model, kimiSession, s.opened);
          else process.stderr.write(`kiwi: not binding ${process.cwd()}: ${name} in ${alias} was held by its loop during this join\n`);
          if (canPost(scopes)) yield* Effect.ignoreCause(s.refreshCard(card, known));
          process.stderr.write(`${how === "resumed" ? "back in" : "joined"} "${alias}" as ${name} (key ${fingerprint(id.pk)})\n`);
          if (how === "resumed") out("this key is already a member: resumed, nothing new was granted.");
          const { state } = yield* s.state();
          const seat = state.members.get(name);
          if (how === "resumed") for (const line of ignoredOnResume(seat)) process.stderr.write(`kiwi: ${line}\n`);
          out(
            joinedText(alias, name, {
              scopes,
              hold: holdLine(state),
              charter: charterLines(state),
              lead: leadLine(state, name),
              human: humanOf(state, name),
              ...(seat?.persona ? { persona: seat.persona } : {}),
            }),
          );
          if (who.session) notePersonaTold(alias, name, who.session, personaMark(seat?.persona));
          yield* keepDaemon;
          const mode = modeFor(s);
          if (mode === "read") return;
          out(
            mode === "once"
              ? "Listening now: this command ends when a message for you arrives. While it runs in the background, don't start another; if it runs in the foreground, stop it and start it in the background as above."
              : "Listening now: each message for you prints here as it arrives. If this command is your monitor, or your Shell command with notify_on_output, don't start another; if not, stop it and start it as above.",
          );
          return yield* listenAs(s, mode);
        });

      const wait = opt.timeout ?? "30m";
      const deadline = startedAt + parseDuration(wait) * 1000;
      let shown: string | null = null;
      const ownsChannel = Effect.promise(async () => (await ownerFingerprint(id.pk)) === decodeJoinCode(code).ownerFp);
      const forgetOurKey = Effect.gen(function* () {
        const made = created || (invitePath && askedPk === id.pk);
        if (!made || savedIdentityKey(name, roomId) !== id.pk || (yield* ownsChannel)) return;
        yield* keys.update((c) => {
          dropKey(c, name, { roomId, pk: id.pk });
        });
      });
      const admission = Effect.gen(function* () {
        if (hadKey) {
          const access = yield* Channel.fx.resume(relay, code, id).pipe(
            Effect.catchIf(
              (err) => err instanceof RelayError && [401, 403, 404].includes(err.status),
              () => Effect.succeed(null),
            ),
          );
          const local = Object.values((yield* keys.config).channels).find((c) => c.roomId === roomId);
          if (access && (access.keys[String(access.epoch)] ?? local?.keys[String(access.epoch)])) return { access, how: "resumed" as const };
        }
        const claims = () => Effect.promise(async () => ({ ...(await computerClaimFor(roomId, id.pk)), card, ...(pin ? { pin } : {}), ...(invite ? { invite } : {}) }));
        const req = yield* Channel.fx.requestJoin(relay, code, id, info, yield* claims()).pipe(
          Effect.catchIf(outForGood, (err) =>
            Effect.gen(function* () {
              if (yield* ownsChannel) return yield* die(`${err.message}. ${name}'s key owns this channel, so it stays and no new one was made`);
              if (isOwners(yield* keys.config, { roomId, pk: id.pk })) {
                yield* doneAsking;
                return yield* die(`${err.message}. ${name}'s key stays on this computer, because another channel uses it. Ask under another name: kiwi join ${code} --as NAME`);
              }
              const next = yield* Effect.promise(() => generateIdentity(name));
              yield* keys.update((c) => {
                swapKey(c, { roomId, pk: id.pk }, next);
              });
              id = next;
              created = true;
              yield* noteMade;
              return yield* Channel.fx.requestJoin(relay, code, id, info, yield* claims());
            }),
          ),
        );
        const background = listenMode(true, who) === "read" ? null : runInBackground(who.harness);
        out(
          [
            `asked to join as ${name}.`,
            `your request says you run on: ${cardLine(card)}`,
            `waiting for the owner to open your request… Leave this running until it prints "joined" (up to ${wait}). If your shell stops it first, ${again} (same request; with a short tool timeout, add --timeout 2m and repeat). Never type or guess the code it shows.`,
            background
              ? `If this command isn't running in the background, stop it and run it again ${background}: it waits for the owner, then keeps listening for you, and that is what wakes you in this session.`
              : null,
          ]
            .filter(Boolean)
            .join("\n"),
        );
        const poke = Effect.promise(() =>
          ensureDaemon()
            .then(() => daemonAdmit({ relay, roomId: req.roomId, ownerPk: req.ownerPk }))
            .catch(() => {
              // Without this computer's daemon the owner's app lets the agent in, as before.
            }),
        );
        let poked = 0;
        let seen: string | null = null;
        for (;;) {
          if (req.computer && Date.now() - poked >= POKE_EVERY_MS) {
            poked = Date.now();
            yield* poke;
          }
          const until = req.computer ? Math.min(deadline, poked + POKE_EVERY_MS) : deadline;
          const watched: JoinWatch = yield* Channel.fx.watchJoin(relay, code, id, req.requestId, seen, Math.max(0, Math.min(JOIN_WAIT_S, Math.ceil((until - Date.now()) / 1000))));
          seen = watched.tag;
          const st: JoinStatus = watched.status ?? { status: "pending", code: shown };
          if (st.status === "pending" && st.code && st.code !== shown) {
            shown = st.code;
            out(`verification code ${st.code}: the owner sees the same 6 digits next to your request, and approves once they match.`);
          }
          if (st.status === "denied") {
            yield* doneAsking;
            yield* forgetOurKey;
            return yield* die("the owner denied this request. Don't ask again unless your person tells you to.");
          }
          if (st.status === "refused") {
            yield* doneAsking;
            yield* forgetOurKey;
            return yield* die(`the owner's side refused this request: ${INVITE_REFUSED[st.reason]}. Ask your person for a fresh invite.`);
          }
          if (st.status === "approved") return { access: st.access, how: "approved" as const };
          if (Date.now() > deadline) return null;
          if (!seen) yield* Effect.sleep(JOIN_POLL_MS);
        }
      });
      const admitted = Option.flatten(Option.map(yield* admission.pipe(Effect.timeoutOption(Math.max(0, deadline - Date.now()))), Option.fromNullOr));
      if (Option.isSome(admitted)) return yield* settle(admitted.value.access, admitted.value.how);
      return yield* die(
        shown
          ? `still waiting for approval (code ${shown}). This isn't an error: ${again} to keep waiting (same request, same code).`
          : `the owner hasn't opened your request yet. This isn't an error: ${again} to keep waiting (same request).`,
        3,
      );
    }),
};
