import { DelayedError, type Job, type Processor } from 'bullmq';
import { Disk, Jobs } from '../../constants.ts';
import { holdClient, releaseClient } from '../../db/streamer-client.ts';
import { isNoSpaceError } from '../../utils/disk-space.ts';
import { extractErrorDetails } from '../../utils/error.ts';
import type { AppLogger } from '../../utils/logger.ts';
import { getLogger } from '../../utils/logger.ts';
import type { WorkerErrorContext } from './error-handler.ts';
import { handleWorkerError } from './error-handler.ts';

/**
 * Describes how a wrapped processor attempt ended.
 */
export interface WorkerOutcome {
  /** True when the processor threw (the job attempt failed). */
  failed: boolean;
  /** The error that caused the failure. Present only when `failed` is true. */
  error?: unknown;
  /**
   * True when BullMQ will schedule another attempt for this job. Only meaningful
   * when `failed` is true. When false on a failure, the failure is permanent
   * (retries exhausted or the error is unrecoverable).
   */
  willRetry: boolean;
  /**
   * True when the attempt failed because TMP_PATH ran out of space. The job is
   * moved back to delayed (without using up an attempt) and its work dir is kept,
   * so `finally` hooks must not reap it.
   */
  diskFull: boolean;
}

export interface WrapWorkerProcessorOptions<TCtx> {
  errorMeta: (ctx: TCtx, job: Job) => WorkerErrorContext;
  errorAlert: (ctx: TCtx, job: Job, errorMsg: string) => Promise<void>;
  finally?: (ctx: TCtx, job: Job, outcome: WorkerOutcome) => Promise<void>;
}

const noopFinally = async <TCtx>(_ctx: TCtx, _job: Job, _outcome: WorkerOutcome): Promise<void> => {};

/**
 * Mirrors BullMQ's `shouldRetryJob` decision so callers can distinguish a
 * permanent failure from one that will be retried. It reads the same job fields
 * BullMQ uses (`attemptsMade`, `opts.attempts`) at the same pre-increment point
 * the processor's `finally` hook runs, so the result is consistent with the
 * real retry behavior.
 */
function willBeRetried(job: Job, error: unknown): boolean {
  const attempts = job.opts?.attempts;
  if (attempts == null || attempts <= 0) return false;
  if (error != null && (error as { name?: string }).name === 'UnrecoverableError') return false;
  return (job.attemptsMade ?? 0) + 1 < attempts;
}

/**
 * Builds the processor context. `signal` aborts when an admin cancels the job
 * (BullMQ Worker.cancelJob); long-running processors should honour it.
 */
export function wrapWorkerProcessor<TJobData, TCtx extends { log: AppLogger }, TResult>(
  buildCtx: (job: Job<TJobData>, signal?: AbortSignal) => Promise<TCtx>,
  processor: (ctx: TCtx) => Promise<TResult>,
  options: WrapWorkerProcessorOptions<TCtx>
): Processor<TJobData, TResult> {
  const { finally: finallyHook = noopFinally } = options;

  return async (job: Job<TJobData>, token?: string, signal?: AbortSignal): Promise<TResult> => {
    let ctx: TCtx | undefined;
    let outcome: WorkerOutcome = { failed: false, willRetry: false, diskFull: false };
    // Keep the tenant's DB pool alive for the whole job (see PoolManager.hold).
    const heldTenantId = (job.data as { tenantId?: unknown } | undefined)?.tenantId;
    if (typeof heldTenantId === 'string') holdClient(heldTenantId);

    try {
      ctx = await buildCtx(job, signal);
      return await processor(ctx);
    } catch (error) {
      // Out of disk space is an environmental condition, not a job bug: park the job
      // as delayed (doesn't consume an attempt), keep its partial work, and try later.
      const hardAborted = signal?.aborted === true && signal.reason !== Jobs.CANCEL_REASON_STOP;
      if (isNoSpaceError(error) && token != null && !hardAborted) {
        outcome = { failed: true, error, willRetry: true, diskFull: true };
        // Back off: 2, 4, 8 ... min, capped. The count lives in job data so the admin
        // jobs page shows how long a job has been waiting for space.
        const data = (job.data ?? {}) as Record<string, unknown>;
        const delays = typeof data.diskFullDelays === 'number' ? data.diskFullDelays : 0;
        const delayMs = Math.min(Disk.WAIT_POLL_MS * 4 * 2 ** delays, Disk.MAX_DISK_FULL_DELAY_MS);
        const retryAt = Date.now() + delayMs;
        (ctx?.log ?? getLogger()).warn(
          {
            jobId: job.id,
            queue: job.queueName,
            retryAt,
            diskFullDelays: delays + 1,
            reason: extractErrorDetails(error).message,
          },
          'TMP_PATH is full - delaying job instead of failing it'
        );
        await job.updateData({ ...data, diskFullDelays: delays + 1 } as TJobData);
        await job.moveToDelayed(retryAt, token);
        throw new DelayedError();
      }
      outcome = { failed: true, error, willRetry: willBeRetried(job, error), diskFull: false };
      if (!ctx) {
        getLogger().error({ jobId: job.id, error: extractErrorDetails(error) }, 'Worker context build failed');
      } else {
        const errorMsg = handleWorkerError(error, ctx.log, options.errorMeta(ctx, job));
        await options.errorAlert(ctx, job, errorMsg).catch((alertErr) => {
          getLogger().warn({ alertErr: extractErrorDetails(alertErr) }, 'Error alert failed to send');
        });
      }
      throw error;
    } finally {
      try {
        if (ctx) {
          await finallyHook(ctx, job, outcome);
        }
      } finally {
        if (typeof heldTenantId === 'string') releaseClient(heldTenantId);
      }
    }
  };
}
