import { describe, expect, test } from "bun:test";
import type { EnrollGrant } from "@kiwi/core/enroll.ts";
import { generateIdentity, withExchangeKey } from "@kiwi/core/identity.ts";
import { freshPerson, takeLinked } from "../desktop/src/fresh-person.ts";
import type { StoreFile } from "../desktop/src/store.ts";

const made = async (): Promise<StoreFile> => {
  const id = await withExchangeKey(await generateIdentity("jow"));
  return {
    relayUrl: "http://127.0.0.1:8787",
    person: { name: "jow", pk: id.pk, sk: id.sk, xpk: id.xpk!, xsk: id.xsk! },
    channels: [],
    computers: [{ label: "mac", os: "darwin", machinePk: "m", machineXpk: "mx", personPk: id.pk, at: 1, own: true }],
    pending: [],
  };
};

const grant = (): EnrollGrant => ({ person: { name: "jow", pk: "theirs", xpk: "theirs-x" }, links: [], channels: [] }) as unknown as EnrollGrant;

describe("a first run's own person gives way to the one on another computer", () => {
  test("a person made on this first run and not used yet is fresh", async () => {
    expect(freshPerson(await made())).toBe(true);
  });

  test("a person with a channel, a pending join, a phone or linked devices is not", async () => {
    const used: ((s: StoreFile) => void)[] = [
      (s) => (s.channels = [{ code: "c", label: "x" } as unknown as StoreFile["channels"][number]]),
      (s) => (s.pending = [{} as StoreFile["pending"][number]]),
      (s) => (s.phones = [{ label: "p", at: 1 } as unknown as NonNullable<StoreFile["phones"]>[number]]),
      (s) => (s.deviceLinks = [{} as NonNullable<StoreFile["deviceLinks"]>[number]]),
    ];
    for (const use of used) {
      const s = await made();
      use(s);
      expect(freshPerson(s)).toBe(false);
    }
  });

  test("linking swaps the fresh person for the linked one and drops what it certified", async () => {
    const s = await made();
    const device = await withExchangeKey(await generateIdentity("mac"));
    takeLinked(s, grant(), device);
    expect(s.person).toBeNull();
    expect(s.enrolled?.pk).toBe("theirs");
    expect(s.device?.pk).toBe(device.pk);
    expect(s.computers).toEqual([]);
  });

  test("a person already in use is never dropped by a link", async () => {
    const s = await made();
    s.channels = [{ code: "c", label: "x" } as unknown as StoreFile["channels"][number]];
    const mine = s.person?.pk;
    takeLinked(s, grant(), await withExchangeKey(await generateIdentity("mac")));
    expect(s.person?.pk).toBe(mine);
  });
});
