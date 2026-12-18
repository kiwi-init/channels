import { afterEach, expect, test } from "bun:test"
import { weekdayName } from "./time"

const zone = process.env.TZ

afterEach(() => {
  process.env.TZ = zone
})

for (const tz of ["UTC", "America/Los_Angeles", "Pacific/Auckland", "Pacific/Kiritimati"]) {
  test(`weekday names start on Sunday in ${tz}`, () => {
    process.env.TZ = tz
    expect([0, 1, 2, 3, 4, 5, 6].map(weekdayName)).toEqual(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"])
  })
}
