import { expect, test } from "bun:test";

import { RAN_FACT, SCHEDULE_FACT, scheduleFacts } from "@kiwi/core/schedules.ts";

test("a scheduled task's facts are its own and its last-run mark, and only the ones that exist", () => {
  const facts = new Map([
    [`${SCHEDULE_FACT}triage`, "daily 09:00 tz=UTC\nlook at new issues"],
    [`${RAN_FACT}triage`, "2026-12-16T09:00"],
    [`${SCHEDULE_FACT}digest`, "weekdays 17:00 tz=UTC\nsum up the day"],
    [`${RAN_FACT}triage-old`, "2026-12-15T09:00"],
  ]);
  expect(scheduleFacts("triage", facts)).toEqual([`${SCHEDULE_FACT}triage`, `${RAN_FACT}triage`]);
  expect(scheduleFacts("digest", facts)).toEqual([`${SCHEDULE_FACT}digest`]);
  expect(scheduleFacts("triage-old", facts)).toEqual([`${RAN_FACT}triage-old`]);
  expect(scheduleFacts("missing", facts)).toEqual([]);
});
