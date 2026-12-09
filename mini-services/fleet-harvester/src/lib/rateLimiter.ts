export interface GitHubRateInput {
  status?: number;
  remainingHeader: string | null;
  resetHeader: string | null;
  retryAfterHeader: string | null;
  isAuthenticated: boolean;
  nowMs?: number;
}

export interface CooldownDecision {
  waitMs: number;
  reason?: string;
  shouldRetry: boolean;
  fatalError?: string;
}

const MAX_AUTO_WAIT_MS = 120_000;

/**
 * Computes pacing and rate-limit recovery cooldowns for GitHub REST API requests.
 */
export function computeGitHubCooldown(input: GitHubRateInput | undefined): CooldownDecision {
  if (!input) {
    // Return a safe default state instead of an error state for missing input, as this is a usage error, not a rate limit state.
    return {
      waitMs: 0,
      shouldRetry: false,
    };
  }
  const now = input.nowMs ?? Date.now();

  const parsedHeaders = parseRateLimitHeaders(
    input.remainingHeader,
    input.resetHeader,
    input.retryAfterHeader
  );

  const { remaining: remainingNum, resetEpochSec: resetEpochSecNum, retryAfterSec: retryAfterSecNum } = parsedHeaders || {
    remaining: null,
    resetEpochSec: null,
    retryAfterSec: null,
  };

  // Hard rate-limit or secondary abuse response
  if (typeof input.status === 'number' && (input.status === 403 || input.status === 429)) {
    if (retryAfterSecNum !== null && retryAfterSecNum > 0) {
      const waitMs = Math.ceil(retryAfterSecNum * 1000) + 250;
      if (waitMs <= MAX_AUTO_WAIT_MS) {
        return {
          waitMs,
          shouldRetry: true,
          reason: `GitHub Retry-After header requested a ${Math.ceil(waitMs / 1000)}s cooldown.`,
        };
      }
      return {
        waitMs: 0,
        shouldRetry: false,
        fatalError: `GitHub rate limit cooldown (${Math.ceil(waitMs / 1000)}s) exceeds 120s auto-wait limit. Cannot proceed automatically.`,
      };
    }

    // Check exhaustion based on reset time AND remaining quota being zero or not present/NaN (if reset is present)
    const isRateLimitExhausted = resetEpochSecNum !== null && resetEpochSecNum > 0;

    if (isRateLimitExhausted && (remainingNum === 0 || remainingNum === null || isNaN(remainingNum))) {
      const waitMsFromReset = calculateWaitFromReset(now, resetEpochSecNum);
      const canWaitFromReset = !Number.isNaN(waitMsFromReset) && waitMsFromReset <= MAX_AUTO_WAIT_MS;

      if (canWaitFromReset) {
        return {
          waitMs: waitMsFromReset,
          shouldRetry: true,
          reason: `GitHub primary rate limit exhausted — cooling down ${Math.ceil(waitMsFromReset / 1000)}s until reset.`,
        };
      }
      const resetTime = new Date(resetEpochSecNum * 1000).toLocaleTimeString();
      return {
        waitMs: 0,
        shouldRetry: false,
        fatalError: `GitHub API rate limit exhausted until ${resetTime}. Action required: Add a personal access token or retry after reset.`,
      };
    }

    // Secondary rate limit without Retry-After header (429 or 403 with remaining > 0)
    if (input.status === 429) {
      return {
        waitMs: 5000,
        shouldRetry: true,
        reason: `GitHub secondary rate limit (HTTP 429) — cooling down 5s before retry.`,
      };
    }
    if (input.status === 403 && remainingNum !== null && remainingNum > 0) {
      return {
        waitMs: 8000,
        shouldRetry: true,
        reason: `GitHub secondary rate limit (HTTP 403 with remaining quota) — cooling down 8s before retry.`,
      };
    }
  }

  // Proactive pacing based on remaining quota
  if (remainingNum !== null && !isNaN(remainingNum)) {
    // Check for exhaustion based on reset time (only if not handled above, e.g., status wasn't 403/429)
    const isRateLimitExhausted = resetEpochSecNum !== null && resetEpochSecNum > 0;
    const waitMsFromReset = calculateWaitFromReset(now, resetEpochSecNum);
    const canWaitFromReset = !Number.isNaN(waitMsFromReset) && waitMsFromReset <= MAX_AUTO_WAIT_MS;

    if (isRateLimitExhausted && remainingNum === 0 && canWaitFromReset) {
      return {
        waitMs: waitMsFromReset,
        shouldRetry: true,
        reason: `GitHub quota reached 0 — cooling down ${Math.ceil(waitMsFromReset / 1000)}s until reset.`,
      };
    } else if (remainingNum < 20) {
      return {
        waitMs: 1500,
        shouldRetry: false,
        reason: `GitHub quota low (${remainingNum} remaining) — slowing pace to 1.5s/request.`,
      };
    } else if (remainingNum < 100) {
      return { waitMs: 450, shouldRetry: false };
    }
  }

  // Baseline polite cooldown
  return {
    waitMs: input.isAuthenticated ? 180 : 1100,
    shouldRetry: false,
  };
}

function calculateWaitFromReset(now: number, resetEpochSec: number | null): number {
  if (resetEpochSec === null || resetEpochSec <= 0) {
    return NaN;
  }
  const calculatedWait = (resetEpochSec * 1000) - now;
  return Math.max(0, calculatedWait);
}

/**
 * Computes inter-batch and retry cooldowns for LLM API calls (Gemini / NVIDIA NIM).
 */
export function computeAiBatchCooldownMs(attempt = 0, retryAfterSec?: number | null): number {
  if (attempt < 0) {
    throw new Error(`Attempt must be a non-negative number, got ${attempt}`);
  }
  if (attempt === 0) {
    return 1200; // Decent 1.2s cooldown between consecutive LLM batches
  }

  if (retryAfterSec !== undefined && retryAfterSec !== null) {
    if (retryAfterSec <= 0) {
      throw new Error(`retryAfterSec must be a positive number, got ${retryAfterSec}. This typically indicates an invalid response from the API.`);
    }
    return Math.min(30_000, Math.ceil(retryAfterSec * 1000) + 300);
  }

  return Math.min(20_000, 2500 * Math.pow(2, attempt - 1));
}

export async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms < 0) {
    throw new Error(`Sleep duration must be non-negative, got ${ms}ms`);
  }
  if (ms <= 0) return;

  if (signal?.aborted) {
    throw new Error('Operation cancelled.');
  }

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error('Operation cancelled during sleep'));
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  } catch (err) {
    if (err instanceof Error && err.message.includes('Operation cancelled')) {
      throw err;
    }
    throw new Error(`Sleep operation failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Wraps fetch with an automatic timeout while respecting a caller-supplied AbortSignal
 * so stalled network sockets never freeze an extraction run.
 */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 30_000
): Promise<Response> {
  if (timeoutMs <= 0) {
    throw new Error(`timeoutMs must be a positive number, got ${timeoutMs}`);
  }

  if (!url || typeof url !== 'string' || url.trim() === '') {
    throw new Error(`URL must be a non-empty string, got ${url}`);
  }

  const controller = new AbortController();
  let timedOut = false;
  const callerSignal = init.signal;

  if (callerSignal?.aborted) {
    throw new Error(`Operation cancelled by caller before request started for ${url}.`);
  }

  const onCallerAbort = () => controller.abort();
  if (callerSignal) {
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetch(url, {
      ...init,
      signal: controller.signal,
    });
    return response;
  } catch (err) {
    if (err instanceof Error) {
      if (err.name === 'AbortError') {
        if (timedOut) {
          // Message contract (pinned by tests): must contain "Request timed
          // out", and the duration is reported in the caller's ms — the old
          // `${Math.round(timeoutMs / 1000)}s` rendered a 50ms timeout as
          // "0s", which is both false and useless for diagnosis.
          throw new Error(`Request timed out after ${timeoutMs}ms: ${url}`);
        }
        // If AbortError occurred but not due to timeout, check caller signal state
        if (callerSignal && callerSignal.aborted) {
          throw new Error(`Operation cancelled by caller during request to ${url}`);
        } else {
          throw new Error(`Request to ${url} was aborted unexpectedly (AbortError received without timeout or caller signal being set)`);
        }
      }
      // General network/fetch error
      throw new Error(`Request to ${url} failed: ${err.message}`);
    }
    // Unknown error type
    throw new Error(`Request to ${url} failed with unknown error type`);
  } finally {
    clearTimeout(timer);
    // Ensure cleanup happens even if an error occurred before the timeout was set
    if (callerSignal) {
      try {
        callerSignal.removeEventListener('abort', onCallerAbort);
      } catch {
        // Ignore errors during cleanup
      }
    }
  }
}

/**
 * Helper to detect if a response status indicates a GitHub rate limit error.
 * Useful for callers to check before calling computeGitHubCooldown.
 */
export function isGitHubRateLimitError(status?: number): boolean {
  return status === 403 || status === 429;
}

/**
 * Safely parse GitHub rate limit headers into a structured format.
 * Returns null if any header is missing or invalid.
 */
export function parseRateLimitHeaders(
  remainingHeader: string | null,
  resetHeader: string | null,
  retryAfterHeader: string | null
): {
  remaining: number | null;
  resetEpochSec: number | null;
  retryAfterSec: number | null;
} | null {
  const remaining = remainingHeader?.trim() 
    ? Number(remainingHeader.trim()) 
    : null;
  const resetEpochSec = resetHeader?.trim() 
    ? Number(resetHeader.trim()) 
    : null;
  const retryAfterSec = retryAfterHeader?.trim() 
    ? Number(retryAfterHeader.trim()) 
    : null;

  // Check for NaN values which indicate parsing failed
  if (
    (remaining !== null && isNaN(remaining)) ||
    (resetEpochSec !== null && isNaN(resetEpochSec)) ||
    (retryAfterSec !== null && isNaN(retryAfterSec))
  ) {
    return null;
  }

  return {
    remaining,
    resetEpochSec,
    retryAfterSec,
  };
}