import { expect, it } from "vitest";
import {
  isInQuietHours,
  nextQuietHoursEndMs,
} from "../../src/core/calendar.ts";

it("跨午夜、同日和空区间按业务时区计算", () => {
  const now = Date.parse("2026-12-03T15:15:12.123Z");
  expect(isInQuietHours(now, "Asia/Shanghai", ["22:00", "08:00"])).toBe(true);
  expect(nextQuietHoursEndMs(now, "Asia/Shanghai", ["22:00", "08:00"])).toBe(
    Date.parse("2026-12-04T00:00:00Z"),
  );
  expect(nextQuietHoursEndMs(now, "UTC", ["15:00", "16:01"])).toBe(
    Date.parse("2026-12-03T16:01:00Z"),
  );
  expect(nextQuietHoursEndMs(now, "UTC", ["12:00", "12:00"])).toBe(now);
  expect(isInQuietHours(now, "UTC", ["13:00", "15:15"])).toBe(false);
});

it("跳过的墙上时间在 DST 跳变点结束，重复时间取当前区间的下一次结束", () => {
  expect(
    nextQuietHoursEndMs(
      Date.parse("2026-03-08T06:00:00Z"),
      "America/New_York",
      ["00:00", "02:30"],
    ),
  ).toBe(Date.parse("2026-03-08T07:00:00Z"));
  expect(
    nextQuietHoursEndMs(
      Date.parse("2026-11-01T06:15:00Z"),
      "America/New_York",
      ["00:00", "01:30"],
    ),
  ).toBe(Date.parse("2026-11-01T06:30:00Z"));
});
