import * as Effect from "effect/Effect";
import { editedSchedule, isScheduleName, nextRun, RAN_FACT, readWhen, SCHEDULE_FACT, scheduleNameOf, schedulesOf, scheduleText, whenText, type Schedule } from "@kiwi/core/schedules.ts";
import { isPerson } from "@kiwi/core/state.ts";
import { args, opt } from "../args.ts";
import { type Command, die, out, readSession, session } from "../context.ts";
import { text } from "../input.ts";
import { peoplesSchedules } from "@kiwi/core/schedule-trust.ts";

const USAGE = 'usage: kiwi schedule [NAME --when "weekdays 09:00" [--tz America/Sao_Paulo] "what to do" | NAME --tz ZONE | NAME --pause | NAME --resume | NAME --clear]';

const localZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

const stamp = (t: number, tz: string): string =>
  new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(t));

function scheduleLines(schedules: readonly Schedule[], ran: (name: string) => string | undefined, now: number): string[] {
  return schedules.map((s) => {
    const next = s.off ? null : nextRun(s.when, now);
    const last = ran(s.name);
    const prompt = s.prompt.split("\n")[0]!.slice(0, 120);
    return `  ${s.name}: ${whenText(s.when)}${s.off ? " (paused)" : next ? ` · next ${stamp(next.due, s.when.tz)}` : ""}${last ? ` · last ran ${last}` : ""}\n      ${prompt}`;
  });
}

const list = Effect.gen(function* () {
  const s = yield* readSession();
  const { state } = yield* s.state();
  const { facts } = state;
  const all = schedulesOf(facts);
  if (!all.length) return out(`no scheduled tasks yet: ${USAGE.replace("usage: ", "add one with ")}`);
  const runs = new Set(schedulesOf(peoplesSchedules(state)).map((x) => x.name));
  const ignored = all.filter((x) => !runs.has(x.name));
  out(
    [
      `scheduled tasks (${all.length - ignored.length}; the orchestrator runs each one when it's due):`,
      ...scheduleLines(
        all.filter((x) => runs.has(x.name)),
        (n) => facts.get(`${RAN_FACT}${n}`)?.value,
        Date.now(),
      ),
      ...(ignored.length
        ? [
            `set by someone other than a person or the orchestrator, so never run (only people and the orchestrator set scheduled tasks; kiwi schedule NAME --clear removes one):`,
            ...ignored.map((x) => `  ${x.name} (by ${facts.get(`${SCHEDULE_FACT}${x.name}`)?.by ?? "?"})`),
          ]
        : []),
    ].join("\n"),
  );
});

export const scheduleCommands: Record<string, Command> = {
  schedule: () =>
    Effect.gen(function* () {
      const raw = args[1];
      if (raw === undefined) return yield* opt.when !== undefined || opt.clear || opt.pause || opt.resume ? die(USAGE) : list;
      const name = scheduleNameOf(raw);
      if (!isScheduleName(name)) return yield* die(`"${raw}" can't name a scheduled task: use letters, numbers and dashes; ${USAGE}`);
      const s = yield* session();
      const { state } = yield* s.state();
      const me = state.members.get(s.me);
      if (!me || (!isPerson(me) && state.lead !== s.me)) return yield* die(`only the orchestrator (${state.lead ?? "no lead yet"}) or a person sets scheduled tasks`);
      const key = `${SCHEDULE_FACT}${name}`;
      const was = schedulesOf(state.facts).find((x) => x.name === name);
      if (opt.clear) {
        if (!was) return yield* die(`no scheduled task "${name}"`, 2);
        yield* s.delFact(key);
        if (state.facts.has(`${RAN_FACT}${name}`)) yield* s.delFact(`${RAN_FACT}${name}`);
        return out(`removed scheduled task "${name}"`);
      }
      if (opt.pause || opt.resume) {
        if (!was) return yield* die(`no scheduled task "${name}"`, 2);
        const next = opt.pause ? { ...was, off: true as const } : { when: was.when, prompt: was.prompt };
        yield* s.setFact(key, scheduleText(next));
        return out(opt.pause ? `paused "${name}"` : `"${name}" runs again: ${whenText(was.when)}`);
      }
      const prompt = (yield* text(2)).trim();
      const asked = opt.when ?? (opt.tz !== undefined && was ? whenText(was.when).replace(/ tz=\S+$/, "") : undefined);
      if (asked === undefined) {
        if (prompt || !was) return yield* die(was ? USAGE : `no scheduled task "${name}": ${USAGE}`, was ? 1 : 2);
        return out(scheduleLines([was], (n) => state.facts.get(`${RAN_FACT}${n}`)?.value, Date.now()).join("\n"));
      }
      const zoned = /(^|\s)tz=/i.test(asked);
      if (zoned && opt.tz !== undefined) return yield* die(`give the zone once, with --tz or with tz= in --when; ${USAGE}`);
      const tz = opt.tz ?? (was?.when.tz && !zoned ? was.when.tz : localZone());
      const when = readWhen(zoned ? asked : `${asked} tz=${tz}`);
      if (!when)
        return yield* die(
          `--when takes daily 09:00, weekdays 09:00, weekends 10:30, mon,wed,fri 14:00 or hourly :15 (and --tz takes a zone like America/Sao_Paulo); not "${zoned ? asked : `${asked} --tz ${tz}`}"`,
        );
      const edited = editedSchedule(was, when, prompt || was?.prompt || "");
      if ("why" in edited) return yield* die(`${edited.why}; ${USAGE}`);
      yield* s.setFact(key, scheduleText(edited));
      if (edited.off) return out(`updated "${name}": ${whenText(when)}, still paused (kiwi schedule ${name} --resume runs it again)`);
      const next = nextRun(when, Date.now());
      out(`${was ? "updated" : "scheduled"} "${name}": ${whenText(when)}${next ? `, next ${stamp(next.due, when.tz)}` : ""}. The orchestrator runs it when it's due.`);
    }),
};
