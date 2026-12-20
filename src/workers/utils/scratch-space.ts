import fsPromises from 'node:fs/promises';
import { UnrecoverableError } from 'bullmq';
import { Disk } from '../../constants.ts';
import { sleep } from '../../utils/delay.ts';
import { DiskFullError, getTmpDiskUsage, isNoSpaceError } from '../../utils/disk-space.ts';
import { formatBytes } from '../../utils/formatting.ts';
import type { AppLogger } from '../../utils/logger.ts';
import { type CutVideoSegmentOptions, cutVideoSegment } from './ffmpeg.ts';

/** Stream-copy output is about the same size as the input range; add a little for container overhead. */
const CUT_SIZE_FACTOR = 1.02;

export interface ScratchSpaceOptions {
  /** File being cut from. */
  sourcePath: string;
  /** Duration of the whole source in seconds (used to scale its size to the cut). */
  sourceDuration: number;
  /** Seconds that will be copied into the new file. */
  cutDuration: number;
  /** What the space is for, for logs/errors (e.g. "game part 2/4"). */
  label: string;
  log: AppLogger;
}

/**
 * Checks, before ffmpeg starts, that a stream-copy cut will fit on TMP_PATH while
 * still leaving TMP_LOW_FREE_GB free for live recordings.
 *
 * - Fits: returns the estimated size.
 * - Doesn't fit right now: throws DiskFullError. The worker wrapper moves the job
 *   back to delayed (with backoff) without writing anything, instead of filling the
 *   disk to 0, failing, and retrying in a loop.
 * - Could never fit on this disk: throws UnrecoverableError so the job fails once
 *   with a clear reason instead of waiting forever.
 */
export async function assertScratchSpace(options: ScratchSpaceOptions): Promise<number> {
  const { sourcePath, sourceDuration, cutDuration, label, log } = options;
  const sourceSize = (await fsPromises.stat(sourcePath)).size;
  const fraction = sourceDuration > 0 ? Math.min(1, Math.max(0, cutDuration / sourceDuration)) : 1;
  const estimate = Math.ceil(sourceSize * fraction * CUT_SIZE_FACTOR);

  const usage = await getTmpDiskUsage(true);
  const maxEverAvailable = usage.totalBytes - usage.lowFreeBytes;

  if (estimate > maxEverAvailable) {
    throw new UnrecoverableError(
      `${label} needs ~${formatBytes(estimate)} of scratch space, but TMP_PATH can hold at most ` +
        `${formatBytes(maxEverAvailable)} while keeping TMP_LOW_FREE_GB free`
    );
  }

  if (usage.freeBytes - estimate < usage.lowFreeBytes) {
    log.warn(
      { label, estimateBytes: estimate, freeBytes: usage.freeBytes, lowFreeBytes: usage.lowFreeBytes },
      'Not enough scratch space for cut - delaying job before writing anything'
    );
    throw new DiskFullError(
      `${label} needs ~${formatBytes(estimate)}, only ${formatBytes(usage.freeBytes)} free ` +
        `(keeping ${formatBytes(usage.lowFreeBytes)} for live recordings)`
    );
  }

  return estimate;
}

export interface CutWithScratchSpaceOptions extends CutVideoSegmentOptions {
  sourceDuration: number;
  label: string;
  log: AppLogger;
  /**
   * True while nothing has been uploaded yet: a lack of space then delays the whole
   * job (cheap, restartable). False for later parts of a split upload, where a
   * restart would re-upload the parts already on YouTube: wait in place instead.
   */
  canDelayJob: boolean;
}

/**
 * Checks scratch space, then stream-copies the segment. See assertScratchSpace.
 * When `canDelayJob` is false, waits for space (and retries a cut that hit ENOSPC)
 * instead of throwing, so a multi-part upload never restarts halfway.
 */
export async function cutWithScratchSpace(options: CutWithScratchSpaceOptions): Promise<string> {
  const { sourceDuration, label, log, canDelayJob, ...rest } = options;
  // Fine-grained progress by default: a 12 h part from network storage takes a while.
  const cut = { progressStep: 5, ...rest };
  const space = { sourcePath: cut.source, sourceDuration, cutDuration: cut.duration, label, log };

  for (;;) {
    try {
      await assertScratchSpace(space);
      return await cutVideoSegment(cut);
    } catch (error) {
      if (canDelayJob || !isNoSpaceError(error)) throw error;
      log.warn({ label }, 'Waiting for scratch space mid-upload (not restarting the job: parts already uploaded)');
      await sleep(Disk.WAIT_POLL_MS);
    }
  }
}

/**
 * Progress tracker for a long cut: "45% · 12m 30s elapsed · ~15m left".
 * Used for the worker log and Discord so a slow cut is visibly alive.
 */
export function createCutProgressTracker(): (percent: number) => { text: string; elapsedMs: number } {
  const startedAt = Date.now();
  return (percent) => {
    const elapsedMs = Date.now() - startedAt;
    const remainingMs = percent > 0 ? (elapsedMs * (100 - percent)) / percent : null;
    const parts = [`${percent}%`, `${formatDuration(elapsedMs)} elapsed`];
    if (remainingMs != null && percent < 100) parts.push(`~${formatDuration(remainingMs)} left`);
    return { text: parts.join(' · '), elapsedMs };
  };
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.round(ms / 1000);
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const sec = totalSeconds % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${sec}s`;
  return `${sec}s`;
}
