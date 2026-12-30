import { createHash } from "node:crypto";

import { fromBase64, sealBlob, toBase64 } from "@kiwi/core/crypto.ts";
import { canonical, sign, type Identity } from "@kiwi/core/identity.ts";
import {
  readTurn,
  readTurnReach,
  readTurns,
  turnCode,
  TURN_APP,
  TURN_PERSON,
  TURN_PROOF,
  type TurnAnswer,
  type TurnAsk,
  type TurnPayload,
  type TurnReach,
  type TurnRefusal,
  type TurnSend,
  type TurnsAnswer,
} from "@kiwi/core/lead-turns.ts";
import { EVENT_OPS_VERSION, PROTOCOL_VERSION, type ImageAttachment } from "@kiwi/core/protocol.ts";

import { DaemonReplied, daemonAsk, daemonHello } from "./daemon-client.ts";
import { asker, otherMachine } from "./ipc/machines.ts";
import { askOnLine, closeLines, LineClosed } from "./machine-line.ts";
import { personSigner, store } from "./store.ts";

const TURN_MS = 15_000;

type Subject = { op: "submit" | "withdraw"; id: string; digest: string } | { op: "read"; nonce: string };

export const digestOf = (payload: object): string => createHash("sha256").update(canonical(payload)).digest("hex");

let left = false;

export const signedInAgain = (): void => void (left = false);

const signedOut = (): boolean => store.github?.token === "" || (left && !store.github);

const newNonce = (): string => crypto.randomUUID().replaceAll("-", "");

function speaker(room: string): Identity {
  const c = store.channels.find((x) => x.roomId === room);
  if (!c) throw new Error("this app isn't in that project");
  return { name: c.idName ?? c.label, pk: c.pk, sk: c.sk };
}

async function proved(ask: TurnAsk, subject: Subject): Promise<{ proof: object; person?: object }> {
  if (signedOut()) throw new Error("this app is signed out");
  const there = otherMachine(ask.on);
  const hello = there ? null : await daemonHello();
  if (!there && !hello) throw new Error("the daemon didn't answer");
  const machine = there?.pk ?? hello!.machine.pk;
  const by = there || hello?.paired ? personSigner().signer : null;
  const proof = await sign(speaker(ask.room), {
    t: TURN_PROOF,
    machine,
    room: ask.room,
    agent: ask.agent,
    agentPk: ask.agentPk,
    at: Date.now(),
    by: by?.pk ?? null,
    ...subject,
  });
  return by ? { proof, person: await sign(by, { t: TURN_PERSON, machine, proof: proof.sig }) } : { proof };
}

async function tell(ask: TurnAsk, verb: string, params: object): Promise<Record<string, unknown>> {
  const there = otherMachine(ask.on);
  if (!there) return daemonAsk(verb, params, TURN_MS);
  const got = await askOnLine(asker(), there, verb, params);
  if (got["ok"] !== true) throw new DaemonReplied(typeof got["error"] === "string" ? got["error"] : "that computer refused", got["code"]);
  return got;
}

const tried = new Set<string>();

function refusalOf(err: unknown): TurnRefusal {
  if (err instanceof DaemonReplied) return { refused: turnCode(err.code), why: err.message };
  throw err;
}

async function sealed(images: NonNullable<TurnSend["images"]>): Promise<{ imgs: ImageAttachment[]; blobs: { id: string; data: string }[] }> {
  const all = await Promise.all(
    images.map(async ({ name, mime, data }) => {
      const bytes = fromBase64(data);
      const { id, key, blob } = await sealBlob(bytes);
      return { img: { name, mime, ref: { id, key, size: bytes.length } }, blob: { id, data: toBase64(blob) } };
    }),
  );
  return { imgs: all.map((x) => x.img), blobs: all.map((x) => x.blob) };
}

const turnIn = (reply: Record<string, unknown>): TurnAnswer => {
  const turn = readTurn(reply["turn"]);
  if (!turn) throw new Error("the daemon's answer couldn't be read");
  return { turn };
};

const reachIn = (ask: TurnAsk) => tell(ask, "turn-reach", { room: ask.room, agent: ask.agent });

async function sayWhichApp(held: unknown): Promise<boolean> {
  const hello = await daemonHello();
  if (!hello?.paired) return false;
  const { signer } = personSigner();
  if (held === signer.pk) return false;
  const app = await sign(signer, { t: TURN_APP, machine: hello.machine.pk, person: hello.paired.person, at: Date.now() });
  await daemonAsk("turn-app", { app }, TURN_MS);
  return true;
}

export async function forgetThisApp(): Promise<void> {
  left = true;
  closeLines();
  await daemonAsk("turn-app", { app: null }, TURN_MS);
}

export async function leadReach(ask: TurnAsk): Promise<TurnReach> {
  if (signedOut()) return { takes: false, code: "not_here", why: "this app is signed out" };
  try {
    const got = await reachIn(ask);
    return readTurnReach(!otherMachine(ask.on) && "app" in got && (await sayWhichApp(got["app"])) ? await reachIn(ask) : got);
  } catch (err) {
    if (err instanceof DaemonReplied) return { takes: false, code: turnCode(err.code), why: err.message };
    if (err instanceof LineClosed) return { takes: false, code: null, why: err.message };
    throw err;
  }
}

export async function leadSend(send: TurnSend): Promise<TurnAnswer> {
  const { images, room, agent, agentPk, id, body, to, re, reIds } = send;
  const ask = { room, agent, agentPk, ...(send.on ? { on: send.on } : {}) };
  const { imgs, blobs } = await sealed(images ?? []);
  const me = speaker(room);
  const payload = await sign(me, {
    v: PROTOCOL_VERSION,
    id,
    from: me.name,
    ops: EVENT_OPS_VERSION,
    ...(to?.length ? { to } : {}),
    kind: "msg" as const,
    body,
    ...(re?.length ? { re } : {}),
    ...(reIds?.length ? { reIds } : {}),
    ...(imgs.length ? { imgs } : {}),
    ts: Date.now(),
  });
  let signed: Awaited<ReturnType<typeof proved>>;
  try {
    signed = await proved(ask, { op: "submit", id, digest: digestOf(payload) });
  } catch (err) {
    // Nothing reached the daemon yet, so this message can still go through the channel.
    return { refused: null, why: err instanceof Error ? err.message : String(err) };
  }
  try {
    const turn = turnIn(await tell(ask, "turn-submit", { room, agent, payload, ...signed, ...(blobs.length ? { blobs } : {}) }));
    tried.delete(id);
    return turn;
  } catch (err) {
    if (err instanceof LineClosed && !err.sent && !tried.has(id)) return { refused: null, why: err.message };
    if (!(err instanceof DaemonReplied)) tried.add(id);
    return refusalOf(err);
  }
}

export async function leadWithdraw(ask: TurnAsk, payload: TurnPayload): Promise<TurnAnswer> {
  const signed = await proved(ask, { op: "withdraw", id: payload.id, digest: digestOf(payload) });
  try {
    return turnIn(await tell(ask, "turn-withdraw", { room: ask.room, agent: ask.agent, id: payload.id, ...signed }));
  } catch (err) {
    return refusalOf(err);
  }
}

export async function leadTurns(ask: TurnAsk, seen?: string): Promise<TurnsAnswer> {
  const signed = await proved(ask, { op: "read", nonce: newNonce() });
  try {
    return readTurns(await tell(ask, "turns", { room: ask.room, agent: ask.agent, ...(seen ? { seen } : {}), ...signed }));
  } catch (err) {
    return refusalOf(err);
  }
}
