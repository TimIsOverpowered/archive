import { type ConnectionOptions, FlowProducer, Queue, type QueueOptions } from 'bullmq';
import { Jobs } from '../../constants.ts';
import type {
  BackfillJob,
  BackfillResult,
  ChatDownloadJob,
  ChatDownloadResult,
  CopyFileJob,
  CopyFileResult,
  DmcaProcessingJob,
  DmcaProcessingResult,
  LiveDownloadJob,
  LiveDownloadResult,
  MonitorJob,
  MonitorJobResult,
  StandardVodJob,
  StandardVodResult,
  VodFinalizeFileJob,
  VodFinalizeFileResult,
  YoutubeUploadJob,
  YoutubeUploadResult,
} from '../jobs/types.ts';
import { getRedisInstance } from '../redis.ts';

export const QUEUE_NAMES = {
  VOD_LIVE: 'vod_live',
  VOD_STANDARD: 'vod_standard',
  CHAT_DOWNLOAD_TWITCH: 'chat_download_twitch',
  CHAT_DOWNLOAD_KICK: 'chat_download_kick',
  YOUTUBE_UPLOAD: 'youtube_upload',
  VOD_FINALIZE_FILE: 'vod_finalize_file',
  DMCA_PROCESSING: 'dmca_processing',
  MONITOR: 'monitor',
  FILE_COPY: 'file_copy',
  BACKFILL: 'backfill',
} as const;

export type WorkerName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

/**
 * Prefix for per-tenant standard VOD download queues. Each tenant gets its own
 * queue (`vod_standard_<tenantId>`) so that a streamer's VODs download strictly
 * one-at-a-time in FIFO order while other streamers download in parallel.
 */
export const VOD_STANDARD_QUEUE_PREFIX = `${QUEUE_NAMES.VOD_STANDARD}_`;

type JobOpts = NonNullable<QueueOptions['defaultJobOptions']>;

export const defaultJobOptions: JobOpts = {
  attempts: 5,
  backoff: { type: 'exponential' as const, delay: 5000 },
  removeOnComplete: true,
  removeOnFail: true,
};

/**
 * Job options for standard VOD download queues (per-tenant). Finished jobs are
 * retained (bounded count) so failed/stuck pipelines can be inspected post-mortem.
 */
export const standardVodJobOptions: JobOpts = {
  ...defaultJobOptions,
  removeOnComplete: { count: Jobs.FINISHED_JOB_RETENTION_COUNT },
  removeOnFail: { count: Jobs.FINISHED_JOB_RETENTION_COUNT },
};

/**
 * Job options for the backfill queue. Retries are safe: the per-VOD pipeline is
 * idempotent, so a stalled/failed backfill re-runs without duplicating work.
 * Finished jobs are retained (bounded count) so the enqueued/skipped/failed
 * counts can be inspected post-mortem.
 */
export const backfillJobOptions: JobOpts = {
  ...defaultJobOptions,
  attempts: 3,
  removeOnComplete: { count: Jobs.FINISHED_JOB_RETENTION_COUNT },
  removeOnFail: { count: Jobs.FINISHED_JOB_RETENTION_COUNT },
};

/**
 * Retry/backoff options for queues that previously kept finished jobs forever.
 * Finished jobs are now kept for a bounded count/age, so the admin jobs page can
 * still show recent completed/failed jobs without Redis growing without limit.
 * (enqueueJobWithLogging already removes a finished job before re-adding its id.)
 */
function exponentialBackoff(delay: number, attempts: number): JobOpts {
  const keep = { count: Jobs.ADMIN_VISIBLE_RETENTION_COUNT, age: Jobs.ADMIN_VISIBLE_RETENTION_AGE_S };
  return {
    attempts,
    backoff: { type: 'exponential' as const, delay },
    removeOnComplete: keep,
    removeOnFail: keep,
  };
}

/**
 * Manages queue and flow producer instances with a centralized cache.
 * Mirrors the WorkerRegistry pattern for testability — call close() to
 * reset state between test cases without module reloading.
 */
export class QueueRegistry {
  private cache = new Map<string, Queue<unknown, unknown, string>>();
  private flowProducer: FlowProducer | null = null;

  getQueue<TData = unknown, TFinishedData = unknown>(
    name: string,
    jobOptions: JobOpts
  ): Queue<TData, TFinishedData, string> {
    const cached = this.cache.get(name);
    if (cached) {
      return cached as unknown as Queue<TData, TFinishedData, string>;
    }

    const queue = new Queue(name, {
      connection: getRedisInstance() as unknown as ConnectionOptions,
      defaultJobOptions: jobOptions,
    }) as unknown as Queue<TData, TFinishedData, string>;

    this.cache.set(name, queue);
    return queue;
  }

  getFlowProducer(): FlowProducer {
    this.flowProducer ??= new FlowProducer({
      connection: getRedisInstance() as unknown as ConnectionOptions,
    });
    return this.flowProducer;
  }

  async close(): Promise<void> {
    for (const queue of this.cache.values()) {
      await queue.close();
    }
    this.cache.clear();
    if (this.flowProducer != null) {
      await this.flowProducer.close();
      this.flowProducer = null;
    }
  }
}

export const queueRegistry = new QueueRegistry();

export function getFlowProducer(): FlowProducer {
  return queueRegistry.getFlowProducer();
}

function getQueue<TData = unknown, TFinishedData = unknown>(
  name: string,
  jobOptions: JobOpts
): Queue<TData, TFinishedData, string> {
  return queueRegistry.getQueue(name, jobOptions);
}

export function getLiveDownloadQueue(): Queue<LiveDownloadJob, LiveDownloadResult, string> {
  return getQueue(QUEUE_NAMES.VOD_LIVE, defaultJobOptions);
}

/**
 * Queue name for a tenant's standard VOD download queue. FlowProducer children
 * must reference this exact name — BullMQ matches flow dependencies by
 * `queueName:jobId`, so a mismatch leaves parents stuck in waiting-children.
 */
export function getStandardVodQueueName(tenantId: string): string {
  return `${VOD_STANDARD_QUEUE_PREFIX}${tenantId}`;
}

export function getTenantStandardVodQueue(tenantId: string): Queue<StandardVodJob, StandardVodResult, string> {
  return getQueue(getStandardVodQueueName(tenantId), standardVodJobOptions);
}

export function getTwitchChatDownloadQueue(): Queue<ChatDownloadJob, ChatDownloadResult, string> {
  return getQueue(QUEUE_NAMES.CHAT_DOWNLOAD_TWITCH, exponentialBackoff(3000, 5));
}

export function getKickChatDownloadQueue(): Queue<ChatDownloadJob, ChatDownloadResult, string> {
  return getQueue(QUEUE_NAMES.CHAT_DOWNLOAD_KICK, exponentialBackoff(3000, 5));
}

export function getYoutubeUploadQueue(): Queue<YoutubeUploadJob, YoutubeUploadResult, string> {
  return getQueue(QUEUE_NAMES.YOUTUBE_UPLOAD, exponentialBackoff(10_000, 5));
}

export function getVodFinalizeFileQueue(): Queue<VodFinalizeFileJob, VodFinalizeFileResult, string> {
  return getQueue(QUEUE_NAMES.VOD_FINALIZE_FILE, exponentialBackoff(5_000, 5));
}

export function getDmcaProcessingQueue(): Queue<DmcaProcessingJob, DmcaProcessingResult, string> {
  return getQueue(QUEUE_NAMES.DMCA_PROCESSING, exponentialBackoff(10_000, 3));
}

export function getMonitorQueue(): Queue<MonitorJob, MonitorJobResult, string> {
  return getQueue(QUEUE_NAMES.MONITOR, defaultJobOptions);
}

export function getFileCopyQueue(): Queue<CopyFileJob, CopyFileResult, string> {
  return getQueue(QUEUE_NAMES.FILE_COPY, exponentialBackoff(5_000, 5));
}

export function getBackfillQueue(): Queue<BackfillJob, BackfillResult, string> {
  return getQueue(QUEUE_NAMES.BACKFILL, backfillJobOptions);
}

const QUEUE_GETTERS: Record<WorkerName, () => Queue<unknown, unknown, string>> = {
  [QUEUE_NAMES.VOD_LIVE]: getLiveDownloadQueue as () => Queue<unknown, unknown, string>,
  // vod_standard itself has no worker (per-tenant queues do); kept so the map is total.
  [QUEUE_NAMES.VOD_STANDARD]: () => getQueue(QUEUE_NAMES.VOD_STANDARD, standardVodJobOptions),
  [QUEUE_NAMES.CHAT_DOWNLOAD_TWITCH]: getTwitchChatDownloadQueue as () => Queue<unknown, unknown, string>,
  [QUEUE_NAMES.CHAT_DOWNLOAD_KICK]: getKickChatDownloadQueue as () => Queue<unknown, unknown, string>,
  [QUEUE_NAMES.YOUTUBE_UPLOAD]: getYoutubeUploadQueue as () => Queue<unknown, unknown, string>,
  [QUEUE_NAMES.VOD_FINALIZE_FILE]: getVodFinalizeFileQueue as () => Queue<unknown, unknown, string>,
  [QUEUE_NAMES.DMCA_PROCESSING]: getDmcaProcessingQueue as () => Queue<unknown, unknown, string>,
  [QUEUE_NAMES.MONITOR]: getMonitorQueue as () => Queue<unknown, unknown, string>,
  [QUEUE_NAMES.FILE_COPY]: getFileCopyQueue as () => Queue<unknown, unknown, string>,
  [QUEUE_NAMES.BACKFILL]: getBackfillQueue as () => Queue<unknown, unknown, string>,
};

/**
 * Returns the queue for a name through its typed getter, so the shared registry
 * caches it with the right default job options. Per-tenant standard VOD queues
 * (`vod_standard_<tenantId>`) are supported. Returns null for unknown names.
 */
export function getQueueByName(name: string): Queue<unknown, unknown, string> | null {
  if (name.startsWith(VOD_STANDARD_QUEUE_PREFIX)) {
    const tenantId = name.slice(VOD_STANDARD_QUEUE_PREFIX.length);
    if (tenantId === '') return null;
    return getTenantStandardVodQueue(tenantId) as unknown as Queue<unknown, unknown, string>;
  }
  const getter = QUEUE_GETTERS[name as WorkerName] as (() => Queue<unknown, unknown, string>) | undefined;
  return getter != null ? getter() : null;
}

/** Every queue that has workers: the fixed queues plus one standard VOD queue per tenant. */
export function listQueueNames(tenantIds: string[]): string[] {
  const fixed = Object.values(QUEUE_NAMES).filter((n) => n !== QUEUE_NAMES.VOD_STANDARD);
  return [...fixed, ...tenantIds.map((id) => getStandardVodQueueName(id))];
}

export async function closeQueues(): Promise<void> {
  return queueRegistry.close();
}
