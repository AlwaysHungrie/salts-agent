import { describe, expect, it } from "vitest";
import { stampIn } from "../src/session/context";
import { isTimeZone, validateConfig } from "../src/validation/config";

/**
 * Messages are stamped in the agent's time zone, so "today" is the user's date: a sale
 * logged at 03:49 in India on 1 December is not dated 30 November.
 */
describe("the sent stamp", () => {
  // 2026-11-30 22:19 UTC: already 1 December in India, still 30 November in New York.
  const ts = Date.UTC(2026, 10, 30, 22, 19);

  it("is UTC with no zone set", () => {
    expect(stampIn(ts, "")).toBe("Mon 2026-11-30 22:19 UTC");
    expect(stampIn(ts, "UTC")).toBe("Mon 2026-11-30 22:19 UTC");
  });

  it("carries the local date, time, zone and offset", () => {
    expect(stampIn(ts, "Asia/Kolkata")).toBe("Tue 2026-12-01 03:49 Asia/Kolkata, UTC+05:30");
    expect(stampIn(ts, "America/New_York")).toBe("Mon 2026-11-30 17:19 America/New_York, UTC-05:00");
    expect(stampIn(Date.UTC(2026, 6, 1, 12), "Europe/London")).toBe(
      "Wed 2026-07-01 13:00 Europe/London, UTC+01:00"
    );
    expect(stampIn(ts, "Europe/London")).toBe("Mon 2026-11-30 22:19 Europe/London, UTC+00:00");
  });

  it("falls back to UTC for a zone the runtime does not know", () => {
    expect(stampIn(ts, "Mars/Olympus")).toBe("Mon 2026-11-30 22:19 UTC");
  });
});

describe("the time_zone setting", () => {
  it("takes an IANA name or empty, and refuses anything else", () => {
    expect(isTimeZone("Asia/Kolkata")).toBe(true);
    expect(validateConfig({ time_zone: " Asia/Kolkata " })).toEqual({ time_zone: "Asia/Kolkata" });
    expect(validateConfig({ time_zone: "" })).toEqual({ time_zone: "" });
    expect(() => validateConfig({ time_zone: "IST+5:30" })).toThrow("unknown time zone: IST+5:30");
  });
});
