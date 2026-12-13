import { execFile } from "child_process";
import { existsSync } from "fs";
import { mkdir, readFile, rmdir, stat, writeFile } from "fs/promises";
import { homedir, tmpdir } from "os";
import { join } from "path";
import { promisify } from "util";
import { z } from "zod";
import { UsageLimitData, UsageLimitDataSchema } from "../types/usage-types";

const execFileAsync = promisify(execFile);

/**
 * Claude Code saves its last `/api/oauth/usage` response in `~/.claude.json`
 * (`cachedUsageUtilization`). Reading it needs no credentials, and asking Claude Code to refresh it
 * with `claude -p /usage` makes no model request, so this source works without Keychain access and
 * is not subject to the endpoint's rate limit on our side.
 */
const STATE_FILE = join(homedir(), ".claude.json");
/** A saved reading younger than this is used as is; older, Claude Code is asked for a new one. */
const FRESH_MS = 5 * 60 * 1000;
/** Ask Claude Code at most this often. Shared by every command and widget through the stamp file. */
const MIN_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
const REFRESH_LOCK = join(tmpdir(), "raycast-ccusage-claude-code-refresh.lock");
const LAST_REFRESH_STAMP = join(tmpdir(), "raycast-ccusage-claude-code-last-refresh");
const CLAUDE_BINARIES = [
  join(homedir(), ".local", "bin", "claude"),
  join(homedir(), ".claude", "local", "claude"),
  "/opt/homebrew/bin/claude",
  "/usr/local/bin/claude",
];

const ClaudeCodeStateSchema = z.object({
  oauthAccount: z.object({ accountUuid: z.string().nullish() }).passthrough().nullish().catch(null),
  cachedUsageUtilization: z
    .object({
      utilization: z.unknown(),
      fetchedAtMs: z.number(),
      accountUuid: z.string().nullish(),
    })
    .nullish()
    .catch(null),
});

export type ClaudeCodeUsage = {
  /** Null when Claude Code has no reading saved for the signed-in account yet. */
  data: UsageLimitData | null;
  fetchedAt: Date | null;
  isSignedIn: boolean;
};

export const readClaudeCodeUsage = async (): Promise<ClaudeCodeUsage | null> => {
  try {
    const parsed = ClaudeCodeStateSchema.safeParse(JSON.parse(await readFile(STATE_FILE, "utf-8")));
    if (!parsed.success) return null;

    const { oauthAccount: account, cachedUsageUtilization: saved } = parsed.data;
    const isSignedIn = Boolean(account);
    // Don't show another account's numbers after switching logins.
    const isSameAccount = !account?.accountUuid || !saved?.accountUuid || saved.accountUuid === account.accountUuid;
    const usage = saved && isSameAccount ? UsageLimitDataSchema.safeParse(saved.utilization) : null;

    return usage?.success && saved
      ? { data: usage.data, fetchedAt: new Date(saved.fetchedAtMs), isSignedIn }
      : { data: null, fetchedAt: null, isSignedIn };
  } catch {
    return null;
  }
};

/** Runs Claude Code's `/usage`, which fetches usage with Claude Code's own sign-in and saves it. */
const refreshThroughClaudeCode = async (claude: string): Promise<void> => {
  const last = await stat(LAST_REFRESH_STAMP).catch(() => null);
  if (last && Date.now() - last.mtimeMs < MIN_REFRESH_INTERVAL_MS) return;

  try {
    await mkdir(REFRESH_LOCK);
  } catch {
    // Another command or widget is refreshing. Break a lock left behind by a crash.
    const lock = await stat(REFRESH_LOCK).catch(() => null);
    if (lock && Date.now() - lock.mtimeMs > 2 * 60 * 1000) await rmdir(REFRESH_LOCK).catch(() => undefined);
    return;
  }

  try {
    await writeFile(LAST_REFRESH_STAMP, "");
    await execFileAsync(
      claude,
      ["-p", "/usage", "--no-session-persistence", "--strict-mcp-config", "--output-format", "json"],
      {
        cwd: tmpdir(),
        // Raycast stops a widget run after 30s; leave time to show the saved reading instead.
        timeout: 20 * 1000,
        env: { ...process.env, PATH: `${process.env.PATH ?? ""}:/opt/homebrew/bin:/usr/local/bin` },
      },
    );
  } catch {
    // Fall back to whatever Claude Code has saved.
  } finally {
    await rmdir(REFRESH_LOCK).catch(() => undefined);
  }
};

/**
 * Claude Code's saved usage, refreshed through Claude Code first when it is older than 5 minutes.
 * Null when Claude Code is not installed or has never been run.
 */
export const fetchClaudeCodeUsage = async (): Promise<ClaudeCodeUsage | null> => {
  const saved = await readClaudeCodeUsage();
  if (saved?.data && saved.fetchedAt && Date.now() - saved.fetchedAt.getTime() < FRESH_MS) return saved;

  const claude = CLAUDE_BINARIES.find((path) => existsSync(path));
  if (!claude) return saved;

  await refreshThroughClaudeCode(claude);
  return (await readClaudeCodeUsage()) ?? saved;
};
