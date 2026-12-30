import { keepRecordsIn } from "@kiwi/core/client/info.ts";
import type { PipeIn } from "@kiwi/core/doc/held-pipe.ts";
import { generateIdentity } from "@kiwi/core/identity.ts";
import type { Member } from "@kiwi/core/membership.ts";
import type { Signed, SigningBudget } from "@kiwi/core/sas.ts";

import type { ChannelOps, DocEvent, PersonView } from "../../../desktop/src/bridge.ts";
import { Keyring } from "../../../desktop/src/keyring.ts";
import { inTasks } from "./in-tasks.ts";
import { CHECKS_PREFIX, RECORD_PREFIX, read, readLocal, writeLocal } from "./local-store.ts";
import { personClaimFor } from "./person-claim.ts";
import { devBuild, relayUrl } from "./relay.ts";

export const NO_BROWSER_KEYS = "a plain browser keeps keys only in a development build; run the desktop app";

export async function makeLocalPerson(name: string): Promise<PersonView> {
  if (!devBuild()) throw new Error(NO_BROWSER_KEYS);
  const id = await generateIdentity(name);
  if (!id.xpk || !id.xsk) throw new Error("the person key has no exchange key");
  const p: PersonView = { name: id.name, pk: id.pk, sk: id.sk, xpk: id.xpk, xsk: id.xsk };
  writeLocal({ person: p });
  return p;
}

const budget: SigningBudget = {
  load: (roomId) => {
    const t = read<unknown>(`${CHECKS_PREFIX}${roomId}`);
    return Array.isArray(t) ? (t as Signed[]) : [];
  },
  save: (roomId, signed) => {
    try {
      localStorage.setItem(`${CHECKS_PREFIX}${roomId}`, JSON.stringify(signed));
    } catch {
      return;
    }
  },
};

class PageKeyring extends Keyring {
  override doc(code: string, thread: string, th: string | null, on: (e: DocEvent) => void, level?: number): PipeIn {
    const page = inTasks(on);
    const pipe = super.doc(code, thread, th, page.hand, level);
    return {
      update: (u) => pipe.update(u),
      aware: (state) => pipe.aware(state),
      close: () => {
        page.stop();
        pipe.close();
      },
    };
  }
}

export function localOps(): ChannelOps {
  if (!devBuild()) throw new Error(NO_BROWSER_KEYS);
  keepRecordsIn({
    get: (room, pk) => read<Member>(`${RECORD_PREFIX}${room}.${pk}`),
    set: (room, pk, m) => localStorage.setItem(`${RECORD_PREFIX}${room}.${pk}`, JSON.stringify(m)),
  });
  const seats = () => readLocal().channels;
  const keyring = new PageKeyring({
    relay: relayUrl,
    seats,
    save: async (entry, approvedRequest) => {
      const { acceptSeat } = await import("../../../desktop/src/seats.ts");
      writeLocal({ channels: acceptSeat(seats(), entry, approvedRequest) });
    },
    access: async (code, pk, access) => {
      const { withAccess } = await import("../../../desktop/src/seats.ts");
      writeLocal({ channels: withAccess(seats(), code, pk, access) });
    },
    forget: async (code) => void writeLocal({ channels: seats().filter((c) => c.code !== code) }),
    settle: async (code, how) => {
      const { settleSeat } = await import("../../../desktop/src/seats.ts");
      const channels = settleSeat(seats(), code, how, relayUrl());
      if (channels) writeLocal({ channels });
      return !!channels;
    },
    aside: {
      put: async (code) => {
        const { putAside } = await import("../../../desktop/src/seats.ts");
        writeLocal(putAside(readLocal(), code, relayUrl()));
      },
      back: async (code) => {
        const { takeBack } = await import("../../../desktop/src/seats.ts");
        writeLocal(takeBack(readLocal(), code, relayUrl()));
      },
      closing: async (code, on) => {
        const { withClosing } = await import("../../../desktop/src/seats.ts");
        writeLocal({ channels: withClosing(seats(), code, on) });
      },
    },
    prove: async (code, memberPk) => {
      const p = readLocal().person;
      return p ? { person: await personClaimFor(p, code, memberPk) } : null;
    },
    githubToken: async () => null,
    person: () => readLocal().person?.pk ?? null,
    mine: () => null,
    budget,
  });
  void keyring.finishCreating().catch(() => {});
  void keyring.settleClosing().catch(() => {});
  return keyring;
}
