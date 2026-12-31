import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addBranch, certUntil, listedComputer, nextLink, readDeviceList, rootLink, speaksForPerson, type DeviceLink, type DeviceLinkBody } from "@kiwi/core/devices.ts";
import { standingIn } from "@kiwi/core/device-standings.ts";
import { generateIdentity, withExchangeKey, type Identity } from "@kiwi/core/identity.ts";
import { adoptedDevice, computerClaimFor, keepProof, listSplit, loadMachine, saveMachine, takeDeviceList, trustedList } from "../src/machine.ts";

const home = mkdtempSync(join(tmpdir(), "kiwi-device-removals-"));
const prevHome = process.env.KIWI_HOME;
process.env.KIWI_HOME = home;
afterAll(() => {
  if (prevHome === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
});

const at = Date.now();
const id = async (name: string): Promise<Identity> => withExchangeKey(await generateIdentity(name));
const [person, desk, laptop, box] = await Promise.all([id("person"), id("desk"), id("laptop"), id("box")]);
const named = { pk: person.pk, xpk: person.xpk!, name: "person" };
const add = (who: Identity, as: "desktop" | "computer"): DeviceLinkBody => ({
  op: "add",
  device: who.pk,
  dxpk: who.xpk!,
  label: who.name,
  os: "",
  as,
  approve: as === "desktop",
  until: certUntil(at),
});
const renew = (who: Identity): DeviceLinkBody => ({ op: "renew", device: who.pk, until: certUntil(at) + 1 });
const revoke = (who: Identity): DeviceLinkBody => ({ op: "revoke", device: who.pk });

async function grow(links: DeviceLink[], ...steps: [Identity, DeviceLinkBody][]): Promise<DeviceLink[]> {
  let out = links;
  for (const [signer, body] of steps) {
    const read = await readDeviceList(out);
    if (!read.ok) throw new Error(read.why);
    out = [...out, await nextLink(read.list, signer, body, at)];
  }
  return out;
}

const root = [await rootLink(person, { pk: desk.pk, xpk: desk.xpk!, label: "desk", os: "", as: "desktop" }, at)];
const base = await grow(root, [desk, add(laptop, "desktop")], [desk, add(box, "computer")]);
const hold = (links: DeviceLink[]) => saveMachine({ identity: box, label: "box", relay: "http://127.0.0.1:9", device: { person: named, links } });
const device = () => loadMachine()?.device;
const speaks = async (who: Identity) => speaksForPerson((await trustedList(device()!))!, who.pk, at);
const boxIsListed = async () => !!listedComputer((await trustedList(device()!))!, box.pk, at);

beforeEach(() => hold(base));

describe("a removal on a list that branches off", () => {
  test("counts whichever list came first, and survives a restart", async () => {
    const kept = await grow(base, [laptop, renew(laptop)]);
    const removal = await grow(base, [desk, revoke(laptop)]);
    for (const order of [
      [kept, removal],
      [removal, kept],
    ]) {
      hold(base);
      for (const links of order) await takeDeviceList(links);
      expect(await speaks(laptop)).toBe(false);
      expect(await speaks(desk)).toBe(true);
      saveMachine(JSON.parse(readFileSync(join(home, "machine.json"), "utf8")));
      expect(await speaks(laptop)).toBe(false);
    }
  });

  test("counts on a third list, while the first split is open", async () => {
    await takeDeviceList(await grow(base, [desk, renew(desk)]));
    expect(await takeDeviceList(await grow(base, [desk, renew(box)]))).toBe("split");
    expect(await speaks(laptop)).toBe(true);
    expect(await takeDeviceList(await grow(base, [desk, revoke(laptop)]))).toBe("heard");
    expect(await speaks(laptop)).toBe(false);
  });

  test("removes this computer, which then takes no list that still has it", async () => {
    await takeDeviceList(await grow(base, [laptop, renew(laptop)]));
    expect(await takeDeviceList(await grow(base, [desk, revoke(box)]))).toBe("revoked");
    expect(device()).toBeUndefined();
    expect(await takeDeviceList(base)).toBeNull();
    await expect(adoptedDevice(loadMachine()!, named, base)).rejects.toThrow("was removed from those devices");
  });

  test("stays when the kept list grows or the app sends its list again", async () => {
    await takeDeviceList(await grow(base, [desk, renew(desk)]));
    await takeDeviceList(await grow(base, [desk, revoke(laptop)]));
    const longer = await grow(base, [desk, renew(desk)], [desk, renew(box)]);
    expect(await takeDeviceList(longer)).toBe("longer");
    expect(await speaks(laptop)).toBe(false);
    saveMachine({ ...loadMachine()!, device: await adoptedDevice(loadMachine()!, named, longer) });
    expect(await speaks(laptop)).toBe(false);
  });
});

test("devices a removed one adds wait, until a list settles the removal", async () => {
  const tablet = await id("tablet");
  const kept = await grow(base, [laptop, renew(laptop)]);
  const added = await grow(kept, [laptop, add(tablet, "desktop")]);
  await takeDeviceList(kept);
  await takeDeviceList(await grow(base, [desk, revoke(laptop)]));
  expect(await takeDeviceList(added)).toBe("longer");
  expect(await speaks(tablet)).toBe(false);
  expect(await takeDeviceList(await grow(added, [desk, revoke(laptop)]))).toBe("longer");
  expect(await speaks(tablet)).toBe(true);
});

describe("what a removed device did before its removal was heard", () => {
  const setup = async () => {
    const [tablet, phone] = await Promise.all([id("tablet"), id("phone")]);
    const shared = await grow(base, [desk, { ...add(phone, "desktop"), as: "phone", approve: false } as DeviceLinkBody]);
    const kept = await grow(shared, [laptop, add(tablet, "desktop")], [laptop, { op: "approve", device: phone.pk }]);
    return { tablet, phone, shared, kept, removal: await grow(shared, [desk, revoke(laptop)]) };
  };

  test("doesn't count either, whichever list came first", async () => {
    const { tablet, phone, shared, kept, removal } = await setup();
    const renewed = await grow(shared, [desk, renew(box)]);
    for (const order of [
      [kept, removal],
      [kept, renewed, removal],
      [kept.slice(0, -1), removal, kept],
    ]) {
      hold(shared);
      for (const links of order) await takeDeviceList(links);
      for (const x of [laptop, tablet, phone]) expect(await speaks(x)).toBe(false);
      expect(await speaks(desk)).toBe(true);
      expect((await trustedList(device()!))!.devices.map((d) => d.device)).toContain(phone.pk);
      expect(listSplit()).toBe(true);
    }
  });

  test("isn't settled when it removes itself, or a device it added does", async () => {
    const { tablet, phone, shared, kept, removal } = await setup();
    for (const signer of [laptop, tablet, phone]) {
      const gone = await grow(kept, [signer, revoke(laptop)]);
      for (const order of [
        [kept, removal, gone],
        [gone, removal],
      ]) {
        hold(shared);
        for (const links of order) await takeDeviceList(links);
        for (const x of [laptop, tablet, phone]) expect(await speaks(x)).toBe(false);
      }
    }
  });

  test("counts again once another device removes it there", async () => {
    const { tablet, phone, shared, kept, removal } = await setup();
    hold(shared);
    for (const links of [kept, removal, await grow(kept, [desk, revoke(laptop)])]) await takeDeviceList(links);
    expect(await speaks(laptop)).toBe(false);
    expect(await speaks(tablet)).toBe(true);
    expect(await speaks(phone)).toBe(true);
  });

  test("leaves a computer it added without a device claim", async () => {
    const without = await grow(root, [desk, add(laptop, "desktop")]);
    hold(await grow(without, [laptop, add(box, "computer")]));
    expect(await computerClaimFor("0".repeat(32), desk.pk)).toBeDefined();
    await takeDeviceList(await grow(without, [desk, revoke(laptop)]));
    expect(await computerClaimFor("0".repeat(32), desk.pk)).toBeUndefined();
    expect(await keepProof("0".repeat(32), [{ pk: desk.pk, from: laptop.pk }])).toBeNull();
  });
});

describe("a renewal of its own entry", () => {
  test("doesn't bring back a removed device", async () => {
    const kept = await grow(base, [laptop, renew(laptop)]);
    const removal = await grow(base, [desk, revoke(laptop)]);
    for (const order of [
      [removal, kept],
      [base, removal, kept],
      [kept, removal],
    ]) {
      hold(base);
      for (const links of order) await takeDeviceList(links);
      expect(await speaks(laptop)).toBe(false);
    }
    const again = await grow(kept, [laptop, { ...renew(laptop), until: certUntil(at) + 2 } as DeviceLinkBody]);
    expect(await takeDeviceList(again)).toBe("longer");
    expect(await speaks(laptop)).toBe(false);
  });

  test("doesn't end a pause", async () => {
    const paused = await grow(base, [desk, revoke(laptop)]);
    await takeDeviceList(paused);
    await takeDeviceList(await grow(base, [laptop, revoke(desk)]));
    expect(await speaks(desk)).toBe(false);
    expect(await takeDeviceList(await grow(paused, [desk, renew(desk)]))).toBe("longer");
    expect(await speaks(desk)).toBe(false);
    expect(await speaks(laptop)).toBe(false);
  });
});

describe("a removal signed by a device that was itself removed", () => {
  test("pauses this computer instead of removing it", async () => {
    await takeDeviceList(await grow(base, [desk, revoke(laptop)]));
    expect(await takeDeviceList(await grow(base, [laptop, revoke(box)]))).toBe("split");
    expect(device()).toBeDefined();
    expect(await boxIsListed()).toBe(false);
    expect(listSplit()).toBe(true);
    expect(await computerClaimFor("0".repeat(32), desk.pk)).toBeUndefined();
    expect(await keepProof("0".repeat(32), [{ pk: desk.pk, from: laptop.pk }])).toBeNull();
    expect(await takeDeviceList(await grow(base, [desk, revoke(box)]))).toBe("revoked");
  });

  test("also when a device it added signs", async () => {
    const tablet = await id("tablet");
    const lists = [await grow(base, [desk, revoke(laptop)]), await grow(base, [laptop, add(tablet, "desktop")], [tablet, revoke(box)])];
    expect(standingIn(lists, box.pk)).toBe("paused");
    expect(standingIn(lists.toReversed(), box.pk)).toBe("paused");
  });

  test("but not when one list settles the order", async () => {
    const list = await grow(base, [laptop, revoke(box)], [desk, revoke(laptop)]);
    expect(standingIn([list], box.pk)).toBe("removed");
    expect(standingIn([list, base], box.pk)).toBe("removed");
  });
});

describe("one device's branches", () => {
  const known = async (n: number): Promise<{ list: DeviceLink[]; targets: Identity[] }> => {
    const targets = await Promise.all(Array.from({ length: n }, (_, i) => id(`target ${i}`)));
    return { list: await grow(base, ...targets.map((x): [Identity, DeviceLinkBody] => [laptop, add(x, "desktop")])), targets };
  };

  test("never keep out the owner's removal of it", async () => {
    const { list, targets } = await known(20);
    hold(await grow(list, [desk, renew(box)]));
    for (const x of targets) await takeDeviceList(await grow(list, [laptop, revoke(x)]));
    expect(device()!.branches).toHaveLength(4);
    await takeDeviceList(await grow(list, [desk, revoke(laptop)]));
    expect(await speaks(laptop)).toBe(false);
    expect(await speaks(desk)).toBe(true);
  });

  test("nor with approvers it added, listed or not", async () => {
    const { list, targets } = await known(20);
    hold(await grow(list, [desk, renew(box)]));
    for (const [i, x] of targets.entries()) await takeDeviceList(await grow(list, [x, revoke(targets[(i + 1) % targets.length]!)]));
    expect(device()!.branches).toHaveLength(16);
    const unlisted = await id("unlisted");
    for (const x of targets) await takeDeviceList(await grow(list, [laptop, add(unlisted, "desktop")], [unlisted, revoke(x)]));
    expect(device()!.branches).toHaveLength(16);
    await takeDeviceList(await grow(list, [desk, revoke(laptop)]));
    expect(device()!.branches).toHaveLength(16);
    expect(await speaks(laptop)).toBe(false);
  });

  test("nor on top of a branch the owner signed", async () => {
    const { list, targets } = await known(20);
    hold(await grow(list, [desk, renew(box)]));
    const renewed = await grow(list, [desk, renew(desk)]);
    for (const x of targets) await takeDeviceList(await grow(renewed, [laptop, revoke(x)]));
    expect(device()!.branches).toHaveLength(4);
    await takeDeviceList(await grow(list, [desk, revoke(laptop)]));
    expect(await speaks(laptop)).toBe(false);
  });

  test("don't limit the person key", async () => {
    const { list, targets } = await known(6);
    hold(await grow(list, [desk, renew(box)]));
    for (const x of targets) await takeDeviceList(await grow(list, [person, revoke(x)]));
    expect(device()!.branches).toHaveLength(6);
    for (const x of targets) expect(await speaks(x)).toBe(false);
  });

  test("don't count when they remove nothing new", async () => {
    const { list, targets } = await known(2);
    hold(await grow(list, [desk, renew(box)]));
    await takeDeviceList(await grow(list, [laptop, revoke(targets[0]!)]));
    await takeDeviceList(await grow(list, [laptop, renew(laptop)], [laptop, revoke(targets[0]!)]));
    expect(device()!.branches).toHaveLength(1);
  });
});

test("the longest lists a person can have are judged at once", () => {
  const link = (seq: number, op: "add" | "revoke" | "renew", pk: string, on: string, tag: string) =>
    ({ kind: "kiwi-device", v: 1, person: "person", op, pk, device: on, seq, at: seq, sig: `${tag} ${seq}` }) as unknown as DeviceLink;
  const adds = Array.from({ length: 512 }, (_, i) => link(i + 1, "add", i ? "d0" : "person", `d${i}`, "shared"));
  const kept = [...adds, link(513, "renew", "d0", "d0", "kept")];
  const branch = (b: number) => [...adds, ...Array.from({ length: 510 }, (_, i) => link(513 + i, "revoke", `d${500 + b}`, `d${((i + b) % 490) + 1}`, `branch ${b}`))];
  let held: DeviceLink[][] = [];
  const from = performance.now();
  for (let b = 0; b < 8; b++) held = addBranch(kept, held, branch(b)) ?? held;
  expect(held.length).toBeGreaterThan(0);
  expect(performance.now() - from).toBeLessThan(2_000);
});
