import type { Redis } from 'ioredis';
import { Jobs } from '../constants.ts';
import { type CancelJobEvent, cancelAckKey } from '../types/job-control.ts';
import dayjs from '../utils/dayjs.ts';
import { childLogger } from '../utils/logger.ts';
import { RedisService } from '../utils/redis-service.ts';
import { createRedisSubscriber } from '../utils/redis-subscriber.ts';
import { workerRegistry } from './create-worker.ts';

const log = childLogger({ module: 'job-control' });

const ACK_TTL_SECONDS = 600;

/**
 * Subscribes this worker process to admin cancel requests. Every worker process
 * receives every request; only the one actually running the job finds it in its
 * local BullMQ worker and aborts the processor's signal.
 */
export function registerJobControlSubscriber(): Redis {
  const { client } = createRedisSubscriber<CancelJobEvent>({
    channel: Jobs.CANCEL_CHANNEL,
    loggerModule: 'job-control',
    handler: async (event) => {
      const worker = workerRegistry.get(event.queue);
      if (worker == null) return;
      const found = worker.cancelJob(event.jobId, event.reason);
      if (!found) return;
      log.warn(
        { queue: event.queue, jobId: event.jobId, reason: event.reason, requestedBy: event.requestedBy },
        'Active job cancelled by admin'
      );
      await RedisService.getClient().set(
        cancelAckKey(event.queue, event.jobId),
        JSON.stringify({ reason: event.reason, at: dayjs().toISOString(), pid: process.pid }),
        'EX',
        ACK_TTL_SECONDS
      );
    },
  });
  return client;
}
