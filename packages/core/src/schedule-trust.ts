import { SCHEDULE_FACT } from "./schedules.ts";

type Setter = { kind?: string; owner?: boolean; active: boolean };

export const setsSchedules = (by: string | undefined, setter: Setter | undefined, lead: string | null): boolean =>
  !!by && (by === lead || (!!setter?.active && (setter.kind === "human" || !!setter.owner)));

function withTrustedSchedules<F extends { by?: string }>(facts: ReadonlyMap<string, F>, trusted: (by: string | undefined) => boolean): ReadonlyMap<string, F> {
  if (![...facts].some(([key, f]) => key.startsWith(SCHEDULE_FACT) && !trusted(f.by))) return facts;
  return new Map([...facts].filter(([key, f]) => !key.startsWith(SCHEDULE_FACT) || trusted(f.by)));
}

export const peoplesSchedules = <F extends { by?: string }>(state: { facts: ReadonlyMap<string, F>; members: ReadonlyMap<string, Setter>; lead: string | null }): ReadonlyMap<string, F> =>
  withTrustedSchedules(state.facts, (by) => setsSchedules(by, by === undefined ? undefined : state.members.get(by), state.lead));
