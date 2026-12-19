import type { Job } from 'bullmq';
import { getDisplayName } from '../config/types.ts';
import { getStrategy } from '../services/platforms/strategy.ts';
import { DOWNLOAD_METHODS, type DownloadMethod, PLATFORMS, SOURCE_TYPES } from '../types/platforms.ts';
import { createAutoLogger } from '../utils/auto-tenant-logger.ts';
import { initRichAlert, updateAlert } from '../utils/discord-alerts.ts';
import { PlatformNotConfiguredError } from '../utils/domain-errors.ts';
import { extractErrorDetails } from '../utils/error.ts';
import { fileExists, getTmpDirPath, getTmpFilePath } from '../utils/path.ts';
import type { StandardVodJob } from './jobs/types.ts';
import { enqueueFinalizeJob } from './jobs/youtube.job.ts';
import type { BaseWorkerContext } from './types.ts';
import type { VodWorkerAlerts } from './utils/alert-factories.ts';
import { createVodWorkerAlerts, safeUpdateAlert } from './utils/alert-factories.ts';
import { getMetadata } from './utils/ffmpeg.ts';
import { getJobContext } from './utils/job-context.ts';
import { downloadHlsStream } from './vod/hls-orchestrator.ts';
import { cleanupOrphanedTmpFiles } from './vod/hls-utils.ts';
import { downloadVodWithFfmpeg } from './vod/vod-download-strategies.ts';

export interface VodProcessorContext extends BaseWorkerContext {
  job: Job<StandardVodJob, unknown, string>;
  alerts: VodWorkerAlerts;
  platformUserId: string;
  platformUsername?: string;
  sourceUrl?: string | undefined;
  streamerName: string;
  downloadMethod: DownloadMethod;
  finalPath: string;
  segmentCount: number | undefined;
  /** Admin cancel signal. */
  signal?: AbortSignal | undefined;
}

export async function buildVodProcessorContext(
  job: Job<StandardVodJob, unknown, string>,
  signal?: AbortSignal
): Promise<VodProcessorContext> {
  const {
    dbId,
    vodId,
    platform,
    tenantId,
    downloadMethod = DOWNLOAD_METHODS.HLS,
    platformUserId,
    platformUsername,
    sourceUrl,
  } = job.data;

  const { config, db } = await getJobContext(tenantId);
  const log = createAutoLogger(String(tenantId));

  log.info({ component: 'worker', jobId: job.id, dbId, vodId, platform, tenantId }, 'Starting job');
  await job.updateProgress(0);

  const streamerName = getDisplayName(config);
  const finalPath = getTmpFilePath({ tenantId, vodId });
  const alerts = createVodWorkerAlerts();
  const messageId = await initRichAlert(alerts.init(vodId, platform, streamerName)).catch(() => null);

  return {
    config,
    db,
    tenantId,
    log,
    dbId,
    vodId,
    platform,
    platformUserId,
    platformUsername,
    sourceUrl,
    downloadMethod,
    job,
    streamerName,
    finalPath,
    segmentCount: undefined,
    alerts,
    messageId,
    signal,
  };
}

export async function runVodDownload(ctx: VodProcessorContext): Promise<void> {
  if (ctx.downloadMethod === DOWNLOAD_METHODS.FFMPEG) {
    await downloadVodWithFfmpeg(ctx.platform, ctx.vodId, ctx.finalPath, ctx.config, ctx.log, {
      messageId: ctx.messageId,
      updateProgress: (pct, ffmpegCmd) => {
        safeUpdateAlert(ctx.messageId, ctx.alerts.converting(ctx.vodId, pct, ffmpegCmd), ctx.log, ctx.vodId);
      },
    });
  } else {
    const vodDirPath = getTmpDirPath({ tenantId: ctx.tenantId, vodId: ctx.vodId });
    if (await fileExists(vodDirPath)) {
      await cleanupOrphanedTmpFiles(vodDirPath, ctx.log);
    }

    if (ctx.platformUserId == null) {
      throw new PlatformNotConfiguredError(ctx.platform, `user ID missing for ${ctx.job.id}`);
    }

    if (ctx.platform === PLATFORMS.KICK && ctx.sourceUrl == null) {
      const username = ctx.platformUsername;
      if (username == null) {
        throw new Error('Kick source URL not available for VOD: platformUsername is missing');
      }
      try {
        const strategy = getStrategy(ctx.platform);
        if (!strategy) {
          throw new Error(`No strategy registered for platform ${ctx.platform}`);
        }
        const vodMetadata = await strategy.fetchVodMetadata(ctx.vodId, {
          config: ctx.config,
          platform: ctx.platform,
          tenantId: ctx.tenantId,
        });
        if (!vodMetadata) {
          throw new Error(`VOD ${ctx.vodId} not found on ${ctx.platform}`);
        }
        ctx.sourceUrl = vodMetadata.sourceUrl ?? undefined;
      } catch (err) {
        ctx.log.warn({ err: extractErrorDetails(err), vodId: ctx.vodId }, 'Failed to fetch Kick VOD source URL');
      }
      if (ctx.sourceUrl == null) {
        throw new Error('Kick source URL not available for VOD');
      }
      ctx.log.info({ vodId: ctx.vodId }, 'Fetched Kick source URL from API');
    }

    const downloadResult = await downloadHlsStream({
      ctx,
      dbId: ctx.dbId,
      vodId: ctx.vodId,
      platform: ctx.platform,
      platformUserId: ctx.platformUserId,
      platformUsername: ctx.platformUsername,
      sourceUrl: ctx.sourceUrl,
      isLive: false,
      discordMessageId: ctx.messageId ?? undefined,
      streamerName: ctx.streamerName,
      signal: ctx.signal,
      pruneSegmentsAfterConvert: ctx.config.settings.saveHLS !== true,
      onProgress: (segmentsDownloaded, totalSegments) => {
        const percent = totalSegments > 0 ? Math.round((segmentsDownloaded / totalSegments) * 100) : 0;
        void ctx.job.updateProgress(percent).catch(() => {});
        safeUpdateAlert(
          ctx.messageId,
          ctx.alerts.progress(ctx.vodId, segmentsDownloaded, totalSegments),
          ctx.log,
          ctx.vodId
        );
      },
    });

    ctx.segmentCount = downloadResult.segmentCount;
    ctx.log.info({ vodId: ctx.vodId, platform: ctx.platform }, 'Downloaded VOD');
  }
}

export async function sendVodCompletion(ctx: VodProcessorContext): Promise<void> {
  await ctx.job.updateProgress(100);
  const metadata = await getMetadata(ctx.finalPath);
  const duration = metadata?.duration != null ? Math.round(metadata.duration) : undefined;

  // Standalone download (no downstream consumer): enqueue finalize job
  const skipFinalization = ctx.job.data.skipFinalize === true;
  if (!skipFinalization) {
    try {
      await enqueueFinalizeJob(
        { tenantId: ctx.tenantId, config: ctx.config, db: ctx.db },
        ctx.dbId,
        ctx.vodId,
        ctx.finalPath,
        SOURCE_TYPES.VOD,
        ctx.platform,
        {
          workDir: getTmpDirPath({ tenantId: ctx.tenantId, vodId: ctx.vodId }),
          saveMP4: ctx.config.settings.saveMP4,
          saveHLS: ctx.config.settings.saveHLS,
        }
      );
    } catch (err) {
      ctx.log.warn({ err: extractErrorDetails(err), vodId: ctx.vodId }, 'Failed to enqueue finalize job');
    }
  }

  await updateAlert(
    ctx.messageId,
    ctx.alerts.complete(ctx.vodId, ctx.platform, ctx.finalPath, duration, ctx.segmentCount)
  );

  ctx.log.info(
    {
      component: 'vod-worker',
      jobId: ctx.job.id,
      dbId: ctx.dbId,
      vodId: ctx.vodId,
      platform: ctx.platform,
      tenantId: ctx.tenantId,
    },
    'Job completed successfully'
  );
}
