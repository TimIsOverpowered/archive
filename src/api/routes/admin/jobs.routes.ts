import type { FastifyInstance } from 'fastify';
import { Disk, Jobs } from '../../../constants.ts';
import {
  ADMIN_JOB_STATES,
  cancelJob,
  cleanQueue,
  getJobDetail,
  getTmpOverview,
  listJobs,
  listQueues,
  parseStates,
  promoteJob,
  removeJob,
  retryJob,
  setQueuePaused,
} from '../../../services/jobs-admin.service.ts';
import { runTmpJanitor } from '../../../workers/disk-guard.ts';
import adminApiKeyMiddleware from '../../middleware/admin-api-key.ts';
import { ok } from '../../response.ts';

interface JobParams {
  queue: string;
  jobId: string;
}

interface QueueParams {
  queue: string;
}

const security = [{ apiKey: [] }];
const tags = ['Admin Jobs'];
const jobParamsSchema = {
  type: 'object',
  properties: {
    queue: { type: 'string', description: 'Queue name, e.g. vod_live, youtube_upload, vod_standard_<tenantId>' },
    jobId: { type: 'string' },
  },
  required: ['queue', 'jobId'],
} as const;
const queueParamsSchema = {
  type: 'object',
  properties: { queue: { type: 'string' } },
  required: ['queue'],
} as const;

/**
 * Global admin routes for inspecting and controlling BullMQ jobs and tmp disk usage.
 * All routes require an admin API key. Mounted under /api/v1/admin.
 */
export default function jobsAdminRoutes(fastify: FastifyInstance, _options: Record<string, unknown>) {
  const onRequest = [adminApiKeyMiddleware];

  fastify.get(
    '/admin/jobs/queues',
    { schema: { tags, security, description: 'List queues with job counts per state and paused flag' }, onRequest },
    async () => ok(await listQueues())
  );

  fastify.get<{
    Querystring: { queue?: string; state?: string; tenantId?: string; vodId?: string; start?: number; limit?: number };
  }>(
    '/admin/jobs',
    {
      schema: {
        tags,
        security,
        description:
          'List jobs newest first. With `queue`, `start`/`limit` page through that queue; without it, the newest `limit` jobs across all queues are returned.',
        querystring: {
          type: 'object',
          properties: {
            queue: { type: 'string' },
            state: { type: 'string', description: `Comma-separated: ${ADMIN_JOB_STATES.join(', ')}` },
            tenantId: { type: 'string' },
            vodId: { type: 'string' },
            start: { type: 'integer', minimum: 0, default: 0 },
            limit: { type: 'integer', minimum: 1, maximum: Jobs.ADMIN_LIST_MAX_LIMIT, default: 50 },
          },
        },
      },
      onRequest,
    },
    async (request) => {
      const { queue, state, tenantId, vodId, start = 0, limit = 50 } = request.query;
      const result = await listJobs({ queue, states: parseStates(state), tenantId, vodId, start, limit });
      return ok(result);
    }
  );

  fastify.get<{ Params: JobParams }>(
    '/admin/jobs/:queue/:jobId',
    {
      schema: { tags, security, description: 'Job detail: data, options, logs, stacktrace', params: jobParamsSchema },
      onRequest,
    },
    async (request) => ok(await getJobDetail(request.params.queue, request.params.jobId))
  );

  fastify.post<{ Params: JobParams }>(
    '/admin/jobs/:queue/:jobId/retry',
    { schema: { tags, security, description: 'Retry a failed or completed job', params: jobParamsSchema }, onRequest },
    async (request) => ok(await retryJob(request.params.queue, request.params.jobId))
  );

  fastify.post<{ Params: JobParams }>(
    '/admin/jobs/:queue/:jobId/promote',
    {
      schema: {
        tags,
        security,
        description: 'Run a delayed job now (including one waiting for disk space)',
        params: jobParamsSchema,
      },
      onRequest,
    },
    async (request) => ok(await promoteJob(request.params.queue, request.params.jobId))
  );

  fastify.post<{ Params: JobParams; Body: { mode?: 'stop' | 'abort' } }>(
    '/admin/jobs/:queue/:jobId/cancel',
    {
      schema: {
        tags,
        security,
        description:
          'Cancel an active job. mode=stop (live jobs): stop recording and finish the pipeline with what was captured. mode=abort: fail permanently and delete its tmp files.',
        params: jobParamsSchema,
        body: {
          type: 'object',
          properties: { mode: { type: 'string', enum: [Jobs.CANCEL_REASON_STOP, Jobs.CANCEL_REASON_ABORT] } },
        },
      },
      onRequest,
    },
    async (request, reply) => {
      const mode = request.body?.mode ?? Jobs.CANCEL_REASON_ABORT;
      const result = await cancelJob(request.params.queue, request.params.jobId, mode, request.admin?.username);
      return reply.status(202).send(ok(result));
    }
  );

  fastify.delete<{ Params: JobParams }>(
    '/admin/jobs/:queue/:jobId',
    { schema: { tags, security, description: 'Remove a job that is not running', params: jobParamsSchema }, onRequest },
    async (request) => ok(await removeJob(request.params.queue, request.params.jobId))
  );

  fastify.post<{ Params: QueueParams }>(
    '/admin/jobs/queues/:queue/pause',
    {
      schema: {
        tags,
        security,
        description:
          'Pause a queue globally. Warning: while paused, new jobs for this queue are skipped (not queued) by the enqueue helper.',
        params: queueParamsSchema,
      },
      onRequest,
    },
    async (request) => ok(await setQueuePaused(request.params.queue, true))
  );

  fastify.post<{ Params: QueueParams }>(
    '/admin/jobs/queues/:queue/resume',
    { schema: { tags, security, description: 'Resume a paused queue', params: queueParamsSchema }, onRequest },
    async (request) => ok(await setQueuePaused(request.params.queue, false))
  );

  fastify.post<{ Params: QueueParams; Body: { state: 'completed' | 'failed'; graceMs?: number; limit?: number } }>(
    '/admin/jobs/queues/:queue/clean',
    {
      schema: {
        tags,
        security,
        description: 'Delete finished jobs older than graceMs',
        params: queueParamsSchema,
        body: {
          type: 'object',
          properties: {
            state: { type: 'string', enum: ['completed', 'failed'] },
            graceMs: { type: 'integer', minimum: 0, default: 0 },
            limit: { type: 'integer', minimum: 0, default: 1000 },
          },
          required: ['state'],
        },
      },
      onRequest,
    },
    async (request) => {
      const { state, graceMs = 0, limit = 1000 } = request.body;
      return ok(await cleanQueue(request.params.queue, state, graceMs, limit));
    }
  );

  fastify.get(
    '/admin/system/tmp',
    {
      schema: { tags, security, description: 'TMP_PATH free space, pressure level and work dirs by size' },
      onRequest,
    },
    async () => ok(await getTmpOverview())
  );

  fastify.post<{ Body: { maxAgeHours?: number } }>(
    '/admin/system/tmp/cleanup',
    {
      schema: {
        tags,
        security,
        description:
          'Delete tmp work dirs not referenced by any unfinished job and untouched for maxAgeHours (same as the periodic janitor)',
        body: {
          type: 'object',
          properties: { maxAgeHours: { type: 'number', minimum: 1, default: Disk.ORPHAN_MAX_AGE_HOURS } },
        },
      },
      onRequest,
    },
    async (request) => ok(await runTmpJanitor(request.body?.maxAgeHours ?? Disk.ORPHAN_MAX_AGE_HOURS))
  );
}
