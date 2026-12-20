// AS Bot fork only.
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { normalizeAccountUsage } from "./agent/account-usage";
import {
  COPILOT_MONTHLY_WINDOW_MINS,
  forgetAsBotCopilotUsage,
  parseCopilotQuotaSnapshot,
  readAsBotCopilotUsage,
} from "./as-bot-copilot-usage";

const NOW = Date.UTC(2026, 11, 20);
const PING = { protocolVersion: 4 };
const QUOTA = {
  quotaSnapshots: {
    premium_interactions: { entitlementRequests: 300, usedRequests: 75, overage: 0, resetDate: "2027-01-01T00:00:00Z" },
  },
};
const LAUNCH = { executable: "copilot", env: { COPILOT_AUTO_UPDATE: "false" } };

describe("AS Bot Copilot usage", () => {
  it("turns the premium request quota into a monthly usage window", async () => {
    forgetAsBotCopilotUsage();
    const result = await Effect.runPromise(
      readAsBotCopilotUsage(
        LAUNCH,
        async () => ({ ping: PING, quota: QUOTA }),
        () => NOW,
      ),
    );
    expect(normalizeAccountUsage(result).limits).toEqual([
      {
        id: "copilot",
        primary: {
          usedPercent: 25,
          windowDurationMins: COPILOT_MONTHLY_WINDOW_MINS,
          resetsAt: Date.UTC(2027, 0, 1) / 1_000,
        },
        secondary: null,
      },
    ]);
  });

  it("keeps a reading for five minutes so that it does not start Copilot on every poll", async () => {
    forgetAsBotCopilotUsage();
    let calls = 0;
    const invoke = async () => {
      calls += 1;
      return { ping: PING, quota: QUOTA };
    };
    await Effect.runPromise(readAsBotCopilotUsage(LAUNCH, invoke, () => NOW));
    await Effect.runPromise(readAsBotCopilotUsage(LAUNCH, invoke, () => NOW + 60_000));
    expect(calls).toBe(1);
    await Effect.runPromise(readAsBotCopilotUsage(LAUNCH, invoke, () => NOW + 6 * 60_000));
    expect(calls).toBe(2);
  });

  it("reports no usage when the CLI speaks another protocol or sends no quota", async () => {
    forgetAsBotCopilotUsage();
    const other = await Effect.runPromise(
      readAsBotCopilotUsage(
        LAUNCH,
        async () => ({ ping: { protocolVersion: 2 }, quota: QUOTA }),
        () => NOW,
      ),
    );
    expect(normalizeAccountUsage(other).limits).toEqual([]);
    expect(parseCopilotQuotaSnapshot({ entitlementRequests: 0, usedRequests: 0 })).toBeNull();
  });

  it("fails with a typed error when the CLI cannot start", async () => {
    forgetAsBotCopilotUsage();
    const exit = await Effect.runPromiseExit(
      readAsBotCopilotUsage(
        LAUNCH,
        async () => Promise.reject(new Error("spawn failed")),
        () => NOW,
      ),
    );
    expect(exit._tag).toBe("Failure");
  });
});
