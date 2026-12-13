import { Action, ActionPanel, Color, Icon, launchCommand, LaunchType, Widget } from "@raycast/api";
import { useClaudeUsageLimits } from "../hooks/useClaudeUsageLimits";
import { getBreakdownRows } from "../utils/breakdown-rows";
import { formatRelativeTime } from "../utils/usage-limits-formatter";

const productColors: Record<string, Color> = {
  claude_code: Color.Orange,
  chat: Color.Blue,
  cowork: Color.Purple,
};

export default function WeeklyBreakdown() {
  const { data, error, isLoading, isStale, isRateLimited, isUsageLimitsAvailable, lastFetched, revalidate } =
    useClaudeUsageLimits();
  const rows = getBreakdownRows(data);

  const emptyState = isRateLimited
    ? { title: "Rate limited by Anthropic", subtitle: "Usage will load after the backoff" }
    : !isUsageLimitsAvailable
      ? { title: "Not signed in to Claude Code", subtitle: "Run claude login to see your weekly breakdown" }
      : error && !data
        ? { title: "Couldn't load usage", subtitle: error.message }
        : data && !data.seven_day
          ? { title: "No 7-day limit", subtitle: "Your plan doesn't have a 7-day limit to break down" }
          : data && !data.seven_day_breakdown
            ? { title: "Breakdown unavailable", subtitle: "Claude didn't report where your 7-day usage went" }
            : { title: "No usage this week", subtitle: "Nothing has counted toward your 7-day limit yet" };

  return (
    <Widget.Stats
      isLoading={isLoading}
      actions={
        <ActionPanel>
          <Action
            title="Open Claude Usage"
            icon={Icon.BarChart}
            onAction={() => launchCommand({ name: "ccusage", type: LaunchType.UserInitiated })}
          />
          <Action title="Refresh" icon={Icon.ArrowClockwise} onAction={revalidate} />
        </ActionPanel>
      }
    >
      {rows.map((row) => (
        <Widget.Stats.Item
          key={row.key}
          id={row.key}
          title={row.label}
          value={`${Math.round(row.percentOfLimit)}%`}
          fraction={Math.min(1, Math.max(0, row.percentOfLimit / 100))}
          color={productColors[row.key]}
          isStale={isStale}
          tooltip={[
            `${Math.round(row.shareOfUsage)}% of your usage this week, ${Math.round(row.percentOfLimit)}% of the 7-day limit`,
            lastFetched && `Updated ${formatRelativeTime(lastFetched)}`,
          ]
            .filter(Boolean)
            .join(" · ")}
        />
      ))}
      <Widget.EmptyState {...emptyState} />
    </Widget.Stats>
  );
}
