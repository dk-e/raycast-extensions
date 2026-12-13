import { describe, expect, it } from "@jest/globals";
import { UsageLimitDataSchema } from "../types/usage-types";
import { getBreakdownRows } from "./breakdown-rows";

const parse = (payload: unknown) => UsageLimitDataSchema.parse(payload);

describe("getBreakdownRows", () => {
  it("returns no rows when the response has no breakdown", () => {
    expect(getBreakdownRows(parse({ seven_day: { utilization: 12, resets_at: null } }))).toEqual([]);
    expect(getBreakdownRows(null)).toEqual([]);
  });

  it("sorts products by share of usage and drops unused ones", () => {
    const data = parse({
      seven_day: { utilization: 40, resets_at: null },
      seven_day_breakdown: {
        as_of: "2026-12-13T10:00:00Z",
        rows: [
          { key: "chat", display_name: "Chats", percent: 25, percent_of_limit: 10 },
          { key: "cowork", display_name: "Cowork", percent: 0, percent_of_limit: 0 },
          { key: "claude_code", display_name: "Claude Code", percent: 75, percent_of_limit: 30 },
        ],
      },
    });

    expect(getBreakdownRows(data)).toEqual([
      { key: "claude_code", label: "Claude Code", percentOfLimit: 30, shareOfUsage: 75 },
      { key: "chat", label: "Chats", percentOfLimit: 10, shareOfUsage: 25 },
    ]);
  });

  it("skips a malformed row without failing the rest of the response", () => {
    const data = parse({
      five_hour: { utilization: 5, resets_at: null },
      seven_day_breakdown: {
        rows: [
          { key: "chat", display_name: "Chats", percent: "lots" },
          { key: "claude_code", display_name: "Claude Code", percent: 100, percent_of_limit: 20 },
        ],
      },
    });

    expect(data.five_hour?.utilization).toBe(5);
    expect(getBreakdownRows(data).map((row) => row.key)).toEqual(["claude_code"]);
  });

  it("drops a malformed breakdown without failing the limits", () => {
    const data = parse({ seven_day: { utilization: 40, resets_at: null }, seven_day_breakdown: "unexpected" });

    expect(data.seven_day?.utilization).toBe(40);
    expect(getBreakdownRows(data)).toEqual([]);
  });
});
