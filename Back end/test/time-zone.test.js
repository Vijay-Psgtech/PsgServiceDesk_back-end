const assert = require("node:assert/strict");
const test = require("node:test");
const {
  localDateKey,
  localDateTimeToUtc,
  localDayRange,
  nextLocalMidnight,
} = require("../src/utils/time-zone");

test("institution-local day ranges account for daylight-saving changes", () => {
  const range = localDayRange(new Date("2026-03-08T12:00:00.000Z"), "America/New_York");

  assert.equal(range.start.toISOString(), "2026-03-08T05:00:00.000Z");
  assert.equal(range.end.toISOString(), "2026-03-09T04:00:00.000Z");
  assert.equal(range.end - range.start, 23 * 60 * 60 * 1000);
});

test("institution-local date keys and next midnight use the configured zone", () => {
  const now = new Date("2026-12-02T12:00:00.000Z");

  assert.equal(localDateKey(now, "Asia/Kolkata"), "2026-12-02");
  assert.equal(nextLocalMidnight(now, "Asia/Kolkata").toISOString(), "2026-12-02T18:30:00.000Z");
});

test("local leave times convert through the institution time zone and reject DST gaps", () => {
  assert.equal(
    localDateTimeToUtc("2026-03-08", "03:30", "America/New_York").toISOString(),
    "2026-03-08T07:30:00.000Z",
  );
  assert.throws(
    () => localDateTimeToUtc("2026-03-08", "02:30", "America/New_York"),
    /does not exist/,
  );
});
