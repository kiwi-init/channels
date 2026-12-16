import { expect, test } from "bun:test"

import { lasting } from "~/kit/time"

const MIN = 60_000
const HOUR = 60 * MIN

test("a span just short of the next unit says that unit, never 60 minutes or 48 hours", () => {
  expect(lasting(59 * MIN + 40_000)).toBe(lasting(HOUR))
  expect(lasting(47 * HOUR + 40 * MIN)).toBe(lasting(48 * HOUR))
  expect(lasting(59 * MIN)).not.toBe(lasting(HOUR))
  expect(lasting(47 * HOUR)).not.toBe(lasting(48 * HOUR))
  expect(lasting(0)).toBe(lasting(MIN))
})
