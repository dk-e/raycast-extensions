import { getClaudeAccessToken } from "../utils/keychain-access";
import { fetchClaudeUsageLimits } from "../utils/claude-api-client";
import { getLimitRows } from "../utils/limit-rows";
import { getBreakdownRows } from "../utils/breakdown-rows";
import { LimitWindow, UsageLimitData } from "../types/usage-types";
import { fetchClaudeCodeUsage, readClaudeCodeUsage } from "../utils/claude-code-usage";
import { getPreferenceValues } from "@raycast/api";

/** Honors the Usage Limits Source preference, and falls back to Claude Code's saved reading when the API can't answer. */
const loadUsageLimits = async (): Promise<UsageLimitData> => {
  if ((getPreferenceValues<Preferences>().usageLimitsSource as string) === "claude-code") {
    const reading = await fetchClaudeCodeUsage();
    if (reading?.data) return reading.data;
    throw new Error(
      reading?.isSignedIn
        ? "Claude Code hasn't fetched usage yet. Please try again shortly."
        : "Usage limits require Claude Code to be installed and signed in.",
    );
  }

  const token = await getClaudeAccessToken();
  const result = token?.trim() ? await fetchClaudeUsageLimits(token) : null;
  if (result?.status === "ok") return result.data;

  const saved = await readClaudeCodeUsage();
  if (saved?.data) return saved.data;

  if (!result) throw new Error("Usage limits require Claude OAuth authentication in Claude Code.");
  throw new Error(
    result.status === "rate_limited" ? "Rate limited by Anthropic API. Please try again later." : result.message,
  );
};

type Input = {
  /** Include raw reset timestamps in ISO format */
  includeRawTimestamps?: boolean;
};

type LimitWindowSummary = {
  utilization: number;
  resetsAt: string;
  rawTimestamp?: string;
};

/**
 * Get Claude API usage limits including the 5-hour and 7-day totals and any per-model windows. A total the plan lacks is null.
 * @param input - Optional input parameters for formatting
 * @returns Usage limit data with utilization percentages and reset times
 * @throws Error when credentials are not found or API returns invalid data
 */
export default async function getUsageLimits(input?: Input): Promise<{
  fiveHour: LimitWindowSummary | null;
  sevenDay: LimitWindowSummary | null;
  scopedLimits?: Array<LimitWindowSummary & { label: string; period: string }>;
  /** How much of the 7-day limit each product used, largest share first. */
  weeklyBreakdown?: Array<{ product: string; percentOfLimit: number; shareOfUsage: number }>;
}> {
  const usageLimitsData = await loadUsageLimits();

  const formatResetTime = (isoString: string | null): string => {
    if (!isoString) {
      return "N/A";
    }

    const resetTime = new Date(isoString);
    const now = new Date();
    const diffMs = resetTime.getTime() - now.getTime();

    if (diffMs <= 0) {
      return "Resetting now";
    }

    const totalSeconds = Math.floor(diffMs / 1000);
    const days = Math.floor(totalSeconds / 86400);
    const hours = Math.floor((totalSeconds % 86400) / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);

    if (days > 0) {
      return `${days}d ${hours}h`;
    } else if (hours > 0) {
      return `${hours}h ${minutes}m`;
    } else {
      return `${minutes}m`;
    }
  };

  const scopedLimits = getLimitRows(usageLimitsData).flatMap((row) =>
    row.period === null
      ? []
      : [
          {
            label: row.label,
            period: row.period,
            utilization: row.utilization,
            resetsAt: formatResetTime(row.resets_at),
            ...(input?.includeRawTimestamps && { rawTimestamp: row.resets_at ?? undefined }),
          },
        ],
  );

  const formatWindow = (window: LimitWindow | null | undefined): LimitWindowSummary | null =>
    window
      ? {
          utilization: Math.round(window.utilization * 10) / 10,
          resetsAt: formatResetTime(window.resets_at),
          ...(input?.includeRawTimestamps && { rawTimestamp: window.resets_at ?? undefined }),
        }
      : null;

  const weeklyBreakdown = getBreakdownRows(usageLimitsData).map((row) => ({
    product: row.label,
    percentOfLimit: row.percentOfLimit,
    shareOfUsage: row.shareOfUsage,
  }));

  return {
    fiveHour: formatWindow(usageLimitsData.five_hour),
    sevenDay: formatWindow(usageLimitsData.seven_day),
    ...(scopedLimits.length > 0 && { scopedLimits }),
    ...(weeklyBreakdown.length > 0 && { weeklyBreakdown }),
  };
}
