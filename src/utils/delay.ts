/** Pause execution for the specified milliseconds. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Apply jitter to a base delay. Returns baseMs ± (range * 100)%. */
/**
 * Like sleep(), but resolves early when `signal` aborts. Never rejects, so callers
 * check `signal.aborted` afterwards and decide what to do.
 */
export function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal == null) return sleep(ms);
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function jitter(baseMs: number, range = 0.4): number {
  const variation = baseMs * range;
  return baseMs - variation + Math.random() * (variation * 2);
}

/**
 * Calculate a retry delay with linear backoff and optional jitter.
 * Used for token refresh retries.
 */
export function getRetryDelay(
  retryCount: number,
  baseDelayMs: number = 60000,
  maxRetries: number = 6,
  jitter: boolean = true
): number {
  const delay = baseDelayMs * Math.min(retryCount, maxRetries);

  if (jitter) {
    const variation = delay * 0.1;
    return delay - variation + Math.random() * (variation * 2);
  }

  return delay;
}
