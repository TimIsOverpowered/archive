import type { Dirent } from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { getTmpPath, getTmpThresholds } from '../config/env.ts';
import { Disk, Jobs } from '../constants.ts';
import dayjs from './dayjs.ts';
import { sleepWithSignal } from './delay.ts';
import type { AppLogger } from './logger.ts';

export type DiskPressure = 'ok' | 'low' | 'critical';

export interface DiskUsage {
  path: string;
  totalBytes: number;
  freeBytes: number;
  usedBytes: number;
  usedPercent: number;
  pressure: DiskPressure;
  lowFreeBytes: number;
  criticalFreeBytes: number;
  checkedAt: string;
}

/** Thrown when a job gives up waiting for disk space (e.g. it was cancelled while waiting). */
export class DiskFullError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DiskFullError';
  }
}

const NO_SPACE_CODES = new Set(['ENOSPC', 'EDQUOT']);
const NO_SPACE_PATTERN = /no space left on device|disk quota exceeded|ENOSPC|EDQUOT/i;

/**
 * True when an error (fs, stream, or an ffmpeg failure carrying its stderr tail)
 * was caused by the disk being full. Walks `cause` chains and AggregateErrors.
 */
export function isNoSpaceError(error: unknown, depth = 0): boolean {
  if (error == null || depth > 5) return false;
  if (error instanceof DiskFullError) return true;
  if (typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && NO_SPACE_CODES.has(code)) return true;
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && NO_SPACE_PATTERN.test(message)) return true;
    if (error instanceof AggregateError && error.errors.some((e) => isNoSpaceError(e, depth + 1))) return true;
    return isNoSpaceError((error as { cause?: unknown }).cause, depth + 1);
  }
  return false;
}

let cached: { at: number; usage: DiskUsage } | null = null;

function classify(freeBytes: number, lowFreeBytes: number, criticalFreeBytes: number): DiskPressure {
  if (freeBytes < criticalFreeBytes) return 'critical';
  if (freeBytes < lowFreeBytes) return 'low';
  return 'ok';
}

/**
 * Free/used space on the filesystem holding TMP_PATH. Results are cached for
 * a few seconds; pass `fresh` to force a new statfs call.
 */
export async function getTmpDiskUsage(fresh = false): Promise<DiskUsage> {
  const now = Date.now();
  if (!fresh && cached != null && now - cached.at < Disk.STAT_CACHE_MS) return cached.usage;

  const tmpPath = getTmpPath();
  if (tmpPath == null) throw new Error('TMP_PATH is not configured');
  await fsPromises.mkdir(tmpPath, { recursive: true });

  const stats = await fsPromises.statfs(tmpPath);
  const totalBytes = stats.blocks * stats.bsize;
  // bavail = blocks available to unprivileged users, which is what our process can actually use.
  const freeBytes = stats.bavail * stats.bsize;
  const usedBytes = Math.max(totalBytes - freeBytes, 0);
  const { lowFreeBytes, criticalFreeBytes } = getTmpThresholds();

  const usage: DiskUsage = {
    path: tmpPath,
    totalBytes,
    freeBytes,
    usedBytes,
    usedPercent: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0,
    pressure: classify(freeBytes, lowFreeBytes, criticalFreeBytes),
    lowFreeBytes,
    criticalFreeBytes,
    checkedAt: dayjs().toISOString(),
  };
  cached = { at: now, usage };
  return usage;
}

/** Test hook / used after large deletions so the next check sees the freed space. */
export function invalidateDiskUsageCache(): void {
  cached = null;
}

/** Total size in bytes of all files under `dir` (recursive). Missing files are ignored. */
export async function getDirSizeBytes(dir: string, excludePath?: string): Promise<number> {
  let size = 0;
  let entries: Dirent[];
  try {
    entries = await fsPromises.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (fullPath === excludePath) continue;
    if (entry.isDirectory()) {
      size += await getDirSizeBytes(fullPath, excludePath);
    } else {
      try {
        size += (await fsPromises.stat(fullPath)).size;
      } catch {
        /* file vanished */
      }
    }
  }
  return size;
}

export interface WaitForDiskSpaceOptions {
  /** Free bytes needed (on top of the critical threshold) before returning. */
  requiredBytes?: number;
  log: AppLogger;
  signal?: AbortSignal | undefined;
  /** Context merged into log lines. */
  logContext?: Record<string, unknown>;
}

/**
 * Blocks until TMP_PATH has at least `criticalFreeBytes + requiredBytes` free.
 * Never fails because the disk is full: it waits. Throws DiskFullError only if
 * the job is hard-aborted while waiting.
 */
export async function waitForDiskSpace(options: WaitForDiskSpaceOptions): Promise<void> {
  const { requiredBytes = 0, log, signal, logContext = {} } = options;
  let waitingSince: number | null = null;

  for (;;) {
    const usage = await getTmpDiskUsage(true);
    const needed = usage.criticalFreeBytes + requiredBytes;
    if (usage.freeBytes >= needed) {
      if (waitingSince != null) {
        log.info(
          { ...logContext, waitedSeconds: Math.round((Date.now() - waitingSince) / 1000), freeBytes: usage.freeBytes },
          'Disk space available again - resuming'
        );
      }
      return;
    }

    // A hard abort gives up. A graceful "stop" (live recording) keeps waiting:
    // the captured data is still wanted and needs space to be converted.
    const gracefulStop = signal?.aborted === true && signal.reason === Jobs.CANCEL_REASON_STOP;
    if (signal?.aborted === true && !gracefulStop) {
      throw new DiskFullError('Cancelled while waiting for disk space');
    }

    if (waitingSince == null) {
      waitingSince = Date.now();
      log.warn(
        { ...logContext, freeBytes: usage.freeBytes, neededBytes: needed },
        'Not enough free space on TMP_PATH - waiting instead of failing'
      );
    }

    await sleepWithSignal(Disk.WAIT_POLL_MS, gracefulStop ? undefined : signal);
  }
}
