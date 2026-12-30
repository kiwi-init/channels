import type { EnrollGrant } from "@kiwi/core/enroll.ts";
import type { Identity } from "@kiwi/core/identity.ts";
import { asideEntries } from "./public-channel.ts";
import type { StoreFile } from "./store.ts";

export function freshPerson(s: StoreFile): boolean {
  return !!s.person && !s.enrolled && !s.device && !s.deviceLinks?.length && !s.channels.length && !asideEntries(s.aside).length && !s.pending.length && !s.phones?.length;
}

export function takeLinked(s: StoreFile, grant: EnrollGrant, device: Identity): void {
  if (freshPerson(s)) {
    const old = s.person?.pk;
    s.person = null;
    s.computers = s.computers.filter((c) => c.personPk !== old);
  }
  s.device = device;
  s.enrolled = grant.person;
  s.deviceLinks = grant.links;
  s.deviceBranches = undefined;
}
