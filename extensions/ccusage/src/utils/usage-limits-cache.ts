import { Cache, getPreferenceValues } from "@raycast/api";
import { UsageLimitData, UsageLimitDataSchema } from "../types/usage-types";
import { getClaudeAccessToken } from "./keychain-access";
import { fetchClaudeUsageLimits } from "./claude-api-client";
import type { UsageLimitsResult } from "./claude-api-client";
import { ClaudeCodeUsage, fetchClaudeCodeUsage, readClaudeCodeUsage } from "./claude-code-usage";

interface CacheState {
  data: UsageLimitData | null;
  error: Error | null;
  isLoading: boolean;
  isStale: boolean;
  isRateLimited: boolean;
  isUsageLimitsAvailable: boolean;
  lastFetched: Date | null;
  rateLimitedUntil: number | null;
  nextRefreshAt: number | null;
}

type Listener = (state: CacheState) => void;

const raycastCache = new Cache();
const LIMITS_CACHE_KEY = "usage-limits-data";
const RATE_LIMITED_UNTIL_KEY = "usage-limits-rate-limited-until";
const LAST_FETCHED_KEY = "usage-limits-last-fetched";

const FETCH_INTERVAL_MS = ((): number => {
  const seconds = parseInt(getPreferenceValues<Preferences>().usageLimitsRefreshInterval || "60", 10);
  return Number.isNaN(seconds) ? 60 * 1000 : seconds * 1000;
})();

const USE_CLAUDE_CODE_SOURCE = (getPreferenceValues<Preferences>().usageLimitsSource as string) === "claude-code";
/** A Claude Code reading older than this is shown faded as out of date. */
const CLAUDE_CODE_STALE_MS = 15 * 60 * 1000;

const isBlobStale = (lastFetched: Date | null): boolean =>
  lastFetched === null || Date.now() - lastFetched.getTime() >= FETCH_INTERVAL_MS;

const restoredData = ((): UsageLimitData | null => {
  const cached = raycastCache.get(LIMITS_CACHE_KEY);
  if (!cached) return null;
  try {
    const result = UsageLimitDataSchema.safeParse(JSON.parse(cached));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
})();

const restoredLastFetched = ((): Date | null => {
  const cached = raycastCache.get(LAST_FETCHED_KEY);
  if (!cached) return null;
  const parsed = parseInt(cached, 10);
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed);
})();

const restoredRateLimitedUntil = ((): number | null => {
  // The API's backoff doesn't apply when usage is read through Claude Code.
  if (USE_CLAUDE_CODE_SOURCE) return null;
  const cached = raycastCache.get(RATE_LIMITED_UNTIL_KEY);
  if (!cached) return null;
  const parsed = parseInt(cached, 10);
  if (Number.isNaN(parsed) || parsed <= Date.now()) return null;
  return parsed;
})();

let cacheState: CacheState = {
  data: restoredData,
  error: null,
  isLoading: restoredRateLimitedUntil === null && (restoredData === null || isBlobStale(restoredLastFetched)),
  isStale: restoredData !== null && isBlobStale(restoredLastFetched),
  isRateLimited: restoredRateLimitedUntil !== null,
  // Restored limit data implies the token was valid last run, so the feature is
  // available. Without this, a cold start during a rate-limit backoff early-returns
  // from fetchUsageLimits() before availability is set, hiding the whole bars section.
  isUsageLimitsAvailable: restoredData !== null,
  lastFetched: restoredLastFetched,
  rateLimitedUntil: restoredRateLimitedUntil,
  nextRefreshAt: null,
};

const RATE_LIMIT_BACKOFF_MS = 5 * 60 * 1000;
const RATE_LIMIT_MAX_BACKOFF_MS = 60 * 60 * 1000;

const clampBackoff = (retryAfterMs: number | null): number => {
  const requested = retryAfterMs ?? RATE_LIMIT_BACKOFF_MS;
  return Math.min(RATE_LIMIT_MAX_BACKOFF_MS, Math.max(RATE_LIMIT_BACKOFF_MS, requested));
};

const listeners = new Set<Listener>();
let fetchInterval: NodeJS.Timeout | null = null;
let isFetching = false;
let rateLimitedUntil: number | null = restoredRateLimitedUntil;

const notifyListeners = (): void => {
  listeners.forEach((listener) => listener(cacheState));
};

const applyClaudeCodeReading = (reading: ClaudeCodeUsage & { data: UsageLimitData; fetchedAt: Date }): void => {
  raycastCache.set(LIMITS_CACHE_KEY, JSON.stringify(reading.data));
  raycastCache.set(LAST_FETCHED_KEY, String(reading.fetchedAt.getTime()));
  cacheState = {
    data: reading.data,
    error: null,
    isLoading: false,
    isRateLimited: false,
    isUsageLimitsAvailable: true,
    isStale: Date.now() - reading.fetchedAt.getTime() >= CLAUDE_CODE_STALE_MS,
    lastFetched: reading.fetchedAt,
    rateLimitedUntil: null,
    nextRefreshAt: Date.now() + FETCH_INTERVAL_MS,
  };
};

const hasReading = (
  reading: ClaudeCodeUsage | null,
): reading is ClaudeCodeUsage & { data: UsageLimitData; fetchedAt: Date } =>
  reading?.data != null && reading.fetchedAt != null;

/**
 * Reads usage through Claude Code instead of calling the API with its OAuth token, so no
 * credentials are read. See `claude-code-usage.ts`.
 */
const fetchFromClaudeCode = async (): Promise<void> => {
  const reading = await fetchClaudeCodeUsage();

  if (hasReading(reading)) {
    applyClaudeCodeReading(reading);
    return;
  }

  cacheState = {
    ...cacheState,
    error: reading?.isSignedIn ? new Error("Claude Code hasn't fetched your usage yet. Try again shortly.") : null,
    isLoading: false,
    isRateLimited: false,
    isUsageLimitsAvailable: Boolean(reading?.isSignedIn) || cacheState.data !== null,
    isStale: cacheState.data !== null,
  };
};

/**
 * When the API can't answer, Claude Code may have saved a newer reading of its own. Use it if it
 * is newer than what is on screen, and report whether it was used.
 */
const fallBackToClaudeCode = async (): Promise<boolean> => {
  const reading = await readClaudeCodeUsage();
  if (!hasReading(reading)) return false;
  if (cacheState.lastFetched && reading.fetchedAt <= cacheState.lastFetched) return false;
  applyClaudeCodeReading(reading);
  return true;
};

const fetchFromApi = async (): Promise<void> => {
  const previousData = cacheState.data;
  const token = await getClaudeAccessToken();
  const isUsageLimitsAvailable = typeof token === "string" && token.trim().length > 0;

  if (!isUsageLimitsAvailable) {
    if (await fallBackToClaudeCode()) return;
    cacheState = {
      data: null,
      error: null,
      isLoading: false,
      isStale: false,
      isRateLimited: false,
      isUsageLimitsAvailable: false,
      lastFetched: null,
      rateLimitedUntil: null,
      nextRefreshAt: null,
    };
    return;
  }

  const result: UsageLimitsResult = await fetchClaudeUsageLimits(token);

  if (result.status === "ok") {
    const fetchedAt = new Date();
    rateLimitedUntil = null;
    raycastCache.remove(RATE_LIMITED_UNTIL_KEY);
    raycastCache.set(LIMITS_CACHE_KEY, JSON.stringify(result.data));
    raycastCache.set(LAST_FETCHED_KEY, String(fetchedAt.getTime()));
    cacheState = {
      data: result.data,
      error: null,
      isLoading: false,
      isRateLimited: false,
      isUsageLimitsAvailable: true,
      isStale: false,
      lastFetched: fetchedAt,
      rateLimitedUntil: null,
      nextRefreshAt: Date.now() + FETCH_INTERVAL_MS,
    };
  } else if (result.status === "rate_limited") {
    rateLimitedUntil = Date.now() + clampBackoff(result.retryAfterMs);
    raycastCache.set(RATE_LIMITED_UNTIL_KEY, String(rateLimitedUntil));
    if (await fallBackToClaudeCode()) return;
    cacheState = {
      ...cacheState,
      data: previousData,
      error: null,
      isLoading: false,
      isRateLimited: true,
      isUsageLimitsAvailable: true,
      isStale: previousData !== null,
      rateLimitedUntil,
    };
  } else {
    if (await fallBackToClaudeCode()) return;
    cacheState = {
      ...cacheState,
      data: previousData,
      error: new Error(result.message),
      isLoading: false,
      isRateLimited: false,
      isUsageLimitsAvailable: true,
      isStale: previousData !== null,
    };
  }
};

const fetchUsageLimits = async (): Promise<void> => {
  if (isFetching) return;

  // While rate limited, Claude Code may still have a newer reading to show.
  if (!USE_CLAUDE_CODE_SOURCE && rateLimitedUntil !== null && Date.now() < rateLimitedUntil) {
    if (await fallBackToClaudeCode()) notifyListeners();
    return;
  }

  isFetching = true;
  const previousData = cacheState.data;

  try {
    await (USE_CLAUDE_CODE_SOURCE ? fetchFromClaudeCode() : fetchFromApi());
  } catch (err) {
    const error = err instanceof Error ? err : new Error("Unknown error occurred");
    cacheState = {
      ...cacheState,
      data: previousData,
      error,
      isLoading: false,
      isUsageLimitsAvailable: cacheState.isUsageLimitsAvailable,
      isStale: previousData !== null,
    };
  } finally {
    isFetching = false;
    notifyListeners();
  }
};

const startFetching = (): void => {
  if (fetchInterval) return;

  if (!cacheState.data || isBlobStale(cacheState.lastFetched)) {
    fetchUsageLimits();
  }

  fetchInterval = setInterval(fetchUsageLimits, FETCH_INTERVAL_MS);
};

const stopFetching = (): void => {
  if (fetchInterval) {
    clearInterval(fetchInterval);
    fetchInterval = null;
  }
};

export const subscribeToUsageLimits = (listener: Listener): (() => void) => {
  listeners.add(listener);
  listener(cacheState);

  if (listeners.size === 1) {
    startFetching();
  }

  return () => {
    listeners.delete(listener);

    if (listeners.size === 0) {
      stopFetching();
    }
  };
};

export const getUsageLimitsState = (): CacheState => cacheState;

export const revalidateUsageLimits = async (): Promise<void> => {
  rateLimitedUntil = null;
  raycastCache.remove(RATE_LIMITED_UNTIL_KEY);
  await fetchUsageLimits();
};
