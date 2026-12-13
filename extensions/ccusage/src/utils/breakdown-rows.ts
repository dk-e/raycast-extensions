import type { UsageLimitData } from "../types/usage-types";

type BreakdownRow = {
  key: string;
  label: string;
  /** Share of the whole 7-day limit, 0–100. */
  percentOfLimit: number;
  /** Share of this week's usage, 0–100. */
  shareOfUsage: number;
};

/**
 * Where the 7-day limit went, by product, largest share first. Products with no usage this week are
 * left out, since a narrow widget only fits the first row or two.
 */
export const getBreakdownRows = (data: UsageLimitData | null | undefined): BreakdownRow[] =>
  (data?.seven_day_breakdown?.rows ?? [])
    .filter((row) => row.percent > 0 || row.percent_of_limit > 0)
    .map((row) => ({
      key: row.key,
      label: row.display_name,
      percentOfLimit: row.percent_of_limit,
      shareOfUsage: row.percent,
    }))
    .sort((a, b) => b.shareOfUsage - a.shareOfUsage);
