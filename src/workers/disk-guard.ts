import type { Dirent } from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { JobType } from 'bullmq';
import { getTmpPath } from '../config/env.ts';
import { configService } from '../config/tenant-config.ts';
import { Disk } from '../constants.ts';
import { initRichAlert } from '../utils/discord-alerts.ts';
import {
  type DiskPressure,
  type DiskUsage,
  getDirSizeBytes,
  getTmpDiskUsage,
  invalidateDiskUsageCache,
} from '../utils/disk-space.ts';
import { extractErrorDetails } from '../utils/error.ts';
import { formatBytes } from '../utils/formatting.ts';
import { childLogger } from '../utils/logger.ts';
import { workerRegistry } from './create-worker.ts';
import { getQueueByName, listQueueNames, QUEUE_NAMES, VOD_STANDARD_QUEUE_PREFIX } from './queues/queue.ts';

const log = childLogger({ module: 'disk-guard' });
const GB = 1024 ** 3;

/**
 * Workers that write a lot to TMP_PATH and can safely wait: they stop taking new
 * jobs at LOW pressure. Jobs stay queued and start once space frees up.
 */
function isDeferrableAtLow(workerName: string): boolean {
  return (
    workerName.startsWith(VOD_STANDARD_QUEUE_PREFIX) ||
    workerName === QUEUE_NAMES.DMCA_PROCESSING ||
    workerName === QUEUE_NAMES.FILE_COPY ||
    workerName === QUEUE_NAMES.BACKFILL
  );
}

/**
 * At CRITICAL pressure new live jobs wait too. Already-running live jobs pause
 * writing on their own (see hls-orchestrator) and catch up from the platform's
 * VOD playlist later, so nothing is lost.
 *
 * YouTube upload and finalize are never paused: they are what frees tmp space.
 */
function isDeferrableAtCritical(workerName: string): boolean {
  return isDeferrableAtLow(workerName) || workerName === QUEUE_NAMES.VOD_LIVE;
}

/** Pause level currently applied: which threshold we paused at, or 'ok' when nothing is paused. */
let appliedLevel: DiskPressure = 'ok';
let guardTimer: NodeJS.Timeout | null = null;
let janitorTimer: NodeJS.Timeout | null = null;

/**
 * Applies hysteresis so workers don't flap: once paused at a level, they resume
 * only when free space is RESUME_MARGIN_GB above that level's threshold.
 */
function targetLevel(usage: DiskUsage): DiskPressure {
  const margin = Disk.RESUME_MARGIN_GB * GB;
  if (usage.pressure === 'critical') return 'critical';
  if (appliedLevel === 'critical' && usage.freeBytes < usage.criticalFreeBytes + margin) return 'critical';
  if (usage.pressure === 'low') return 'low';
  if (appliedLevel !== 'ok' && usage.freeBytes < usage.lowFreeBytes + margin) return 'low';
  return 'ok';
}

function applyLevel(level: DiskPressure): { paused: string[]; resumed: string[] } {
  const paused: string[] = [];
  const resumed: string[] = [];
  for (const { name, worker } of workerRegistry.getAll()) {
    const shouldPause =
      level === 'critical' ? isDeferrableAtCritical(name) : level === 'low' ? isDeferrableAtLow(name) : false;
    if (shouldPause && !worker.isPaused()) {
      // true = don't wait for active jobs; this only stops picking up new ones.
      void worker.pause(true);
      paused.push(name);
    } else if (!shouldPause && worker.isPaused()) {
      worker.resume();
      resumed.push(name);
    }
  }
  return { paused, resumed };
}

async function alertTransition(from: DiskPressure, to: DiskPressure, usage: DiskUsage, paused: string[]) {
  const worsened = (to === 'critical' && from !== 'critical') || (to === 'low' && from === 'ok');
  const description = worsened
    ? to === 'critical'
      ? 'TMP_PATH is critically low. Live downloads are pausing writes and will catch up when space frees; new live, VOD, DMCA, copy and backfill jobs are on hold.'
      : 'TMP_PATH is low. New standard VOD, DMCA, copy and backfill jobs are on hold until space frees up.'
    : to === 'ok'
      ? 'TMP_PATH has enough free space again. All workers resumed.'
      : 'TMP_PATH recovered from critical. Live jobs resumed; other disk-heavy jobs still on hold.';

  await initRichAlert({
    title: `Tmp disk ${to === 'ok' ? 'recovered' : to}`,
    description,
    status: to === 'ok' ? 'success' : to === 'low' ? 'warning' : 'error',
    fields: [
      { name: 'Free', value: formatBytes(usage.freeBytes), inline: true },
      { name: 'Used', value: `${usage.usedPercent}%`, inline: true },
      { name: 'Total', value: formatBytes(usage.totalBytes), inline: true },
      ...(paused.length > 0
        ? [{ name: 'Paused workers', value: paused.join(', ').slice(0, 1000), inline: false }]
        : []),
    ],
    ...(to === 'critical' && { mention: 'here' as const }),
  }).catch(() => null);
}

async function guardTick(): Promise<void> {
  try {
    const usage = await getTmpDiskUsage(true);
    const level = targetLevel(usage);
    if (level === appliedLevel) {
      // Re-apply anyway: workers registered later (new tenants) pick up the current state.
      applyLevel(level);
      return;
    }
    const { paused, resumed } = applyLevel(level);
    log.warn(
      { from: appliedLevel, to: level, freeBytes: usage.freeBytes, usedPercent: usage.usedPercent, paused, resumed },
      'Tmp disk pressure changed'
    );
    const from = appliedLevel;
    appliedLevel = level;
    await alertTransition(from, level, usage, paused);
  } catch (err) {
    log.error({ err: extractErrorDetails(err) }, 'Disk guard check failed');
  }
}

// ── Janitor ──────────────────────────────────────────────────────────────────

// 'failed' is included so a failed job's files survive while it can still be retried
// from the admin API (e.g. a finalize that couldn't reach storage).
const REFERENCING_JOB_STATES: JobType[] = ['active', 'waiting', 'delayed', 'waiting-children', 'prioritized', 'failed'];

/**
 * Collects every tmp work dir that some unfinished job may still need, keyed as
 * `<tenantId>/<vodId>`, plus any explicit path fields in job data.
 */
async function collectReferencedWorkDirs(tmpRoot: string): Promise<Set<string>> {
  const referenced = new Set<string>();
  const tenantIds = configService.getAll().map((c) => c.id);

  for (const queueName of listQueueNames(tenantIds)) {
    if (queueName === QUEUE_NAMES.MONITOR) continue;
    const queue = getQueueByName(queueName);
    if (queue == null) continue;
    const jobs = await queue.getJobs(REFERENCING_JOB_STATES);
    for (const job of jobs) {
      const data = (job?.data ?? {}) as Record<string, unknown>;
      if (typeof data.tenantId === 'string' && typeof data.vodId === 'string') {
        referenced.add(`${data.tenantId}/${data.vodId}`);
      }
      for (const key of ['workDir', 'filePath', 'destPath', 'sourcePath']) {
        const value = data[key];
        if (typeof value !== 'string' || !value.startsWith(tmpRoot)) continue;
        const [tenantId, vodId] = path.relative(tmpRoot, value).split(path.sep);
        if (tenantId != null && vodId != null) referenced.add(`${tenantId}/${vodId}`);
      }
    }
  }
  return referenced;
}

async function newestMtimeMs(dir: string): Promise<number> {
  let newest = (await fsPromises.stat(dir)).mtimeMs;
  const entries = await fsPromises.readdir(dir, { withFileTypes: true }).catch((): Dirent[] => []);
  for (const entry of entries) {
    const st = await fsPromises.stat(path.join(dir, entry.name)).catch(() => null);
    if (st != null && st.mtimeMs > newest) newest = st.mtimeMs;
  }
  return newest;
}

export interface JanitorResult {
  scanned: number;
  removed: string[];
  freedBytesEstimate: number;
}

/**
 * Deletes tmp work dirs (`TMP_PATH/<tenantId>/<vodId>`) that no unfinished job
 * references and that haven't been touched for ORPHAN_MAX_AGE_HOURS. These are
 * left behind by crashes, removed jobs, or failures that skipped cleanup.
 */
export async function runTmpJanitor(maxAgeHours: number = Disk.ORPHAN_MAX_AGE_HOURS): Promise<JanitorResult> {
  const tmpRoot = getTmpPath();
  const result: JanitorResult = { scanned: 0, removed: [], freedBytesEstimate: 0 };
  if (tmpRoot == null) return result;

  const referenced = await collectReferencedWorkDirs(tmpRoot);
  const cutoff = Date.now() - maxAgeHours * 60 * 60 * 1000;

  const tenantDirs = await fsPromises.readdir(tmpRoot, { withFileTypes: true }).catch((): Dirent[] => []);
  for (const tenantDir of tenantDirs) {
    if (!tenantDir.isDirectory()) continue;
    const tenantPath = path.join(tmpRoot, tenantDir.name);
    const vodDirs = await fsPromises.readdir(tenantPath, { withFileTypes: true }).catch((): Dirent[] => []);
    for (const vodDir of vodDirs) {
      if (!vodDir.isDirectory()) continue;
      result.scanned++;
      const key = `${tenantDir.name}/${vodDir.name}`;
      if (referenced.has(key)) continue;
      const vodPath = path.join(tenantPath, vodDir.name);
      try {
        if ((await newestMtimeMs(vodPath)) > cutoff) continue;
        result.freedBytesEstimate += await getDirSizeBytes(vodPath);
        await fsPromises.rm(vodPath, { recursive: true, force: true });
        result.removed.push(key);
      } catch (err) {
        log.warn({ dir: key, error: extractErrorDetails(err).message }, 'Janitor failed to remove orphaned work dir');
      }
    }
  }

  if (result.removed.length > 0) {
    invalidateDiskUsageCache();
    log.warn(
      { removed: result.removed, freedBytes: result.freedBytesEstimate },
      'Janitor removed orphaned tmp work dirs'
    );
  }
  return result;
}

export function startDiskGuard(): void {
  if (guardTimer != null) return;
  void guardTick();
  guardTimer = setInterval(() => void guardTick(), Disk.GUARD_INTERVAL_MS);
  guardTimer.unref();

  const janitorTick = () => {
    runTmpJanitor().catch((err) => {
      log.error({ err: extractErrorDetails(err) }, 'Tmp janitor failed');
    });
  };
  janitorTick();
  janitorTimer = setInterval(janitorTick, Disk.JANITOR_INTERVAL_MS);
  janitorTimer.unref();
  log.info('Disk guard and tmp janitor started');
}

export function stopDiskGuard(): void {
  if (guardTimer != null) clearInterval(guardTimer);
  if (janitorTimer != null) clearInterval(janitorTimer);
  guardTimer = null;
  janitorTimer = null;
}
