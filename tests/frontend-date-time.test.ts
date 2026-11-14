import { afterEach, describe, expect, it } from "vitest";
import { localDateInputValue } from "../apps/frontend/src/shared/date-time.js";

describe("frontend local calendar dates", () => {
  const originalTimeZone = process.env["TZ"];

  afterEach(() => {
    if (originalTimeZone === undefined) delete process.env["TZ"];
    else process.env["TZ"] = originalTimeZone;
  });

  it("uses the browser-local date rather than the UTC date", () => {
    process.env["TZ"] = "Europe/Dublin";
    expect(localDateInputValue(new Date("2026-07-14T23:30:00.000Z"))).toBe(
      "2026-07-15",
    );
  });

  it("pads local years, months and days for date inputs", () => {
    process.env["TZ"] = "Europe/Dublin";
    expect(localDateInputValue(new Date("2026-01-05T12:00:00.000Z"))).toBe(
      "2026-01-05",
    );
  });
});
