import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { Job, JobType, Queue } from 'bullmq';
import { getTmpPath } from '../config/env.ts';
import { configService } from '../config/tenant-config.ts';
import { Jobs } from '../constants.ts';
import { type CancelJobEvent, cancelAckKey } from '../types/job-control.ts';
import dayjs from '../utils/dayjs.ts';
import { type DiskUsage, getDirSizeBytes, getTmpDiskUsage } from '../utils/disk-space.ts';
import { badRequest, conflict, notFound } from '../utils/http-error.ts';
import { RedisService } from '../utils/redis-service.ts';
import { getQueueByName, listQueueNames, QUEUE_NAMES } from '../workers/queues/queue.ts';

/** Job states the admin API can filter by. */
export const ADMIN_JOB_STATES = [
  'active',
  'waiting',
  'waiting-children',
  'prioritized',
  'delayed',
  'failed',
  'completed',
] as const satisfies readonly JobType[];

export type AdminJobState = (typeof ADMIN_JOB_STATES)[number];

export interface QueueSummary {
  name: string;
  tenantId: string | null;
  isPaused: boolean;
  counts: Record<AdminJobState, number>;
}

export interface JobSummary {
  id: string;
  queue: string;
  name: string;
  state: string;
  tenantId: string | null;
  vodId: string | null;
  platform: string | null;
  progress: unknown;
  attemptsMade: number;
  maxAttempts: number | null;
  failedReason: string | null;
  createdAt: string | null;
  processedAt: string | null;
  finishedAt: string | null;
  delayUntil: string | null;
}

export interface JobDetail extends JobSummary {
  data: unknown;
  opts: unknown;
  returnValue: unknown;
  stacktrace: string[];
  logs: string[];
  parent: { id: string; queue: string } | null;
  cancelAck: unknown;
}

function iso(ms: number | undefined | null): string | null {
  return ms != null && ms > 0 ? dayjs(ms).toISOString() : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : value != null ? String(value) : null;
}

function requireQueue(name: string): Queue<unknown, unknown, string> {
  const queue = getQueueByName(name);
  if (queue == null) notFound(`Unknown queue: ${name}`);
  return queue;
}

async function requireJob(queueName: string, jobId: string): Promise<Job<unknown, unknown, string>> {
  const job = await requireQueue(queueName).getJob(jobId);
  if (job == null) notFound(`Job ${jobId} not found in ${queueName}`);
  return job;
}

function tenantIds(): string[] {
  return configService.getAll().map((c) => c.id);
}

async function toSummary(job: Job<unknown, unknown, string>, knownState?: string): Promise<JobSummary> {
  const data = (job.data ?? {}) as Record<string, unknown>;
  const state = knownState ?? (await job.getState());
  return {
    id: String(job.id),
    queue: job.queueName,
    name: job.name,
    state,
    tenantId: str(data.tenantId),
    vodId: str(data.vodId),
    platform: str(data.platform),
    progress: job.progress,
    attemptsMade: job.attemptsMade,
    maxAttempts: job.opts.attempts ?? null,
    failedReason: job.failedReason ?? null,
    createdAt: iso(job.timestamp),
    processedAt: iso(job.processedOn),
    finishedAt: iso(job.finishedOn),
    delayUntil: state === 'delayed' && job.delay > 0 ? iso(job.timestamp + job.delay) : null,
  };
}

export function parseStates(raw: string | undefined): AdminJobState[] {
  if (raw == null || raw === '') return [...ADMIN_JOB_STATES];
  const states = raw.split(',').map((s) => s.trim());
  for (const s of states) {
    if (!(ADMIN_JOB_STATES as readonly string[]).includes(s)) {
      badRequest(`Invalid state "${s}". Valid: ${ADMIN_JOB_STATES.join(', ')}`);
    }
  }
  return states as AdminJobState[];
}

export async function listQueues(): Promise<QueueSummary[]> {
  const names = listQueueNames(tenantIds());
  return Promise.all(
    names.map(async (name) => {
      const queue = requireQueue(name);
      const [counts, isPaused] = await Promise.all([queue.getJobCounts(...ADMIN_JOB_STATES), queue.isPaused()]);
      const filled = Object.fromEntries(ADMIN_JOB_STATES.map((s) => [s, counts[s] ?? 0])) as Record<
        AdminJobState,
        number
      >;
      const tenantId = name.startsWith(`${QUEUE_NAMES.VOD_STANDARD}_`)
        ? name.slice(QUEUE_NAMES.VOD_STANDARD.length + 1)
        : null;
      return { name, tenantId, isPaused, counts: filled };
    })
  );
}

export interface ListJobsOptions {
  queue?: string | undefined;
  states: AdminJobState[];
  tenantId?: string | undefined;
  vodId?: string | undefined;
  start: number;
  limit: number;
}

/**
 * Lists jobs newest-first. With `queue`, `start`/`limit` page through that queue.
 * Without it, the newest `limit` jobs across all queues are merged (no offset).
 * tenantId/vodId filters are applied after fetching, so a filtered page can be
 * shorter than `limit`.
 */
export async function listJobs(options: ListJobsOptions): Promise<{ jobs: JobSummary[]; hasMore: boolean }> {
  const { states, tenantId, vodId, start, limit } = options;
  const queueNames = options.queue != null ? [options.queue] : listQueueNames(tenantIds());
  const offset = options.queue != null ? start : 0;

  const perQueue = await Promise.all(
    queueNames.map(async (name) => {
      const queue = requireQueue(name);
      // Fetch one extra to know whether another page exists.
      return queue.getJobs(states, offset, offset + limit, false);
    })
  );

  let jobs = perQueue.flat().filter((j): j is Job<unknown, unknown, string> => j != null);
  if (tenantId != null) jobs = jobs.filter((j) => (j.data as { tenantId?: unknown })?.tenantId === tenantId);
  if (vodId != null) jobs = jobs.filter((j) => String((j.data as { vodId?: unknown })?.vodId ?? '') === vodId);
  jobs.sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0));

  const hasMore = jobs.length > limit;
  const page = jobs.slice(0, limit);
  return { jobs: await Promise.all(page.map((j) => toSummary(j))), hasMore };
}

export async function getJobDetail(queueName: string, jobId: string): Promise<JobDetail> {
  const queue = requireQueue(queueName);
  const job = await requireJob(queueName, jobId);
  const [summary, logs, ack] = await Promise.all([
    toSummary(job),
    queue.getJobLogs(jobId, 0, 199, true),
    RedisService.getClient().get(cancelAckKey(queueName, jobId)),
  ]);
  return {
    ...summary,
    data: job.data,
    opts: job.opts,
    returnValue: job.returnvalue ?? null,
    stacktrace: job.stacktrace ?? [],
    logs: logs.logs,
    parent: job.parent?.id != null ? { id: job.parent.id, queue: job.parent.queueKey.split(':').pop() ?? '' } : null,
    cancelAck: ack != null ? (JSON.parse(ack) as unknown) : null,
  };
}

/** Re-runs a failed (or completed) job from the start. */
export async function retryJob(queueName: string, jobId: string): Promise<JobSummary> {
  const job = await requireJob(queueName, jobId);
  const state = await job.getState();
  if (state !== 'failed' && state !== 'completed') {
    conflict(`Only failed or completed jobs can be retried (job is ${state})`);
  }
  await job.retry(state);
  return toSummary(job);
}

/** Runs a delayed job now (also skips a "waiting for disk space" delay). */
export async function promoteJob(queueName: string, jobId: string): Promise<JobSummary> {
  const job = await requireJob(queueName, jobId);
  const state = await job.getState();
  if (state !== 'delayed') conflict(`Only delayed jobs can be promoted (job is ${state})`);
  await job.promote();
  return toSummary(job);
}

/** Deletes a job that isn't running. Active jobs must be cancelled first. */
export async function removeJob(queueName: string, jobId: string): Promise<{ removed: true }> {
  const job = await requireJob(queueName, jobId);
  const state = await job.getState();
  if (state === 'active') conflict('Job is running - cancel it first (POST .../cancel), then remove it');
  await job.remove();
  return { removed: true };
}

/**
 * Asks the worker process running an active job to cancel it.
 * - `stop`: live recordings stop polling and continue the pipeline with what was captured.
 * - `abort`: the job fails permanently and its tmp work dir is deleted.
 * The request is broadcast to all worker processes; check `cancelAck` on the job
 * detail to see whether a worker picked it up.
 */
export async function cancelJob(
  queueName: string,
  jobId: string,
  reason: CancelJobEvent['reason'],
  requestedBy: string | undefined
): Promise<{ requested: true; receivers: number }> {
  const job = await requireJob(queueName, jobId);
  const state = await job.getState();
  if (state !== 'active') {
    conflict(`Only active jobs can be cancelled (job is ${state}). Remove waiting/delayed jobs instead.`);
  }
  const event: CancelJobEvent = { queue: queueName, jobId, reason, ...(requestedBy != null && { requestedBy }) };
  const receivers = await RedisService.getClient().publish(Jobs.CANCEL_CHANNEL, JSON.stringify(event));
  return { requested: true, receivers };
}

/**
 * Global pause: no worker anywhere picks up new jobs from this queue.
 * NOTE: enqueueJobWithLogging skips adding jobs to a paused queue, so while a
 * queue is paused, new jobs for it are dropped rather than queued.
 */
export async function setQueuePaused(queueName: string, paused: boolean): Promise<{ isPaused: boolean }> {
  const queue = requireQueue(queueName);
  if (paused) await queue.pause();
  else await queue.resume();
  return { isPaused: await queue.isPaused() };
}

export async function cleanQueue(
  queueName: string,
  state: 'completed' | 'failed',
  graceMs: number,
  limit: number
): Promise<{ removed: number }> {
  const removedIds = await requireQueue(queueName).clean(graceMs, limit, state);
  return { removed: removedIds.length };
}

// ── Tmp disk visibility ──────────────────────────────────────────────────────

export interface TmpDirInfo {
  tenantId: string;
  vodId: string;
  sizeBytes: number;
  modifiedAt: string;
}

export async function getTmpOverview(): Promise<{ disk: DiskUsage; dirs: TmpDirInfo[] }> {
  const disk = await getTmpDiskUsage(true);
  const root = getTmpPath();
  const dirs: TmpDirInfo[] = [];
  if (root != null) {
    const tenants = await fsPromises.readdir(root, { withFileTypes: true }).catch(() => []);
    for (const tenant of tenants) {
      if (!tenant.isDirectory()) continue;
      const vods = await fsPromises.readdir(path.join(root, tenant.name), { withFileTypes: true }).catch(() => []);
      for (const vod of vods) {
        if (!vod.isDirectory()) continue;
        const dir = path.join(root, tenant.name, vod.name);
        const [sizeBytes, st] = await Promise.all([getDirSizeBytes(dir), fsPromises.stat(dir).catch(() => null)]);
        dirs.push({
          tenantId: tenant.name,
          vodId: vod.name,
          sizeBytes,
          modifiedAt: iso(st?.mtimeMs) ?? '',
        });
      }
    }
  }
  dirs.sort((a, b) => b.sizeBytes - a.sizeBytes);
  return { disk, dirs };
}
