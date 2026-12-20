import type { Job } from 'bullmq';
import type { Kysely } from 'kysely';
import { getDisplayName, type TenantConfig } from '../config/types.ts';
import type { StreamerDB } from '../db/streamer-types.ts';
import { publishVodUpdate } from '../services/cache-invalidator.ts';
import { markUploadFailed, saveUploadResult } from '../services/youtube/upload.ts';
import type { Platform, SourceType, UploadType } from '../types/platforms.ts';
import { createAutoLogger } from '../utils/auto-tenant-logger.ts';
import { resetFailures } from '../utils/discord-alerts.ts';
import { ConfigNotConfiguredError } from '../utils/domain-errors.ts';
import type { AppLogger } from '../utils/logger.ts';
import { getTmpDirPath, isInsideTmpPath } from '../utils/path.ts';
import type { YoutubeUploadJob, YoutubeUploadResult } from './jobs/types.ts';
import { getJobContext } from './utils/job-context.ts';
import { createPartProgress, type PartProgress } from './youtube/part-progress.ts';
import { wrapWorkerProcessor } from './utils/worker-wrapper.ts';
import { reapWorkDir } from './utils/workdir.ts';
import { processGameUpload } from './youtube/game-upload-processor.ts';
import { getEffectiveSplitDuration } from './youtube/validation.ts';
import { linkVodPartsAfterDelay, processVodUpload } from './youtube/vod-upload-processor.ts';

interface YoutubeProcessorContext {
  log: AppLogger;
  tenantId: string;
  dbId: number;
  vodId: string;
  type: SourceType | UploadType;
  filePath: string;
  config: TenantConfig;
  db: Kysely<StreamerDB>;
  startTime: number;
  kind: 'vod' | 'game';
  displayName: string;
  partProgress: PartProgress;
  dmcaProcessed?: boolean | undefined;
  part?: number | undefined;
  chapterStart?: number | undefined;
  chapterDuration?: number | undefined;
  chapterEnd?: number | undefined;
  chapterName?: string | undefined;
  chapterGameId?: string | undefined;
  chapterImage?: string | null | undefined;
  skipTrim?: boolean | undefined;
  platform?: Platform | undefined;
  gameTitle?: string | undefined;
  sourceType?: SourceType | undefined;
  workDir?: string | undefined;
  skipFinalize?: boolean | undefined;
  streamId?: string | undefined;
}

const buildYoutubeContext = async (job: Job<YoutubeUploadJob>): Promise<YoutubeProcessorContext> => {
  const { tenantId, dbId, vodId, type, filePath, kind } = job.data;
  const log = createAutoLogger(String(tenantId));
  const startTime = Date.now();

  let actualFilePath = filePath;

  if (actualFilePath == null || actualFilePath === '') {
    const childResults = await job.getChildrenValues();
    const firstResult = Object.values(childResults)[0] as { finalPath?: string; filePath?: string };

    if (firstResult?.filePath != null && firstResult.filePath !== '') {
      actualFilePath = firstResult.filePath;
      log.debug({ vodId, filePath: actualFilePath }, 'Retrieved filePath from game upload child result');
    } else if (firstResult?.finalPath != null && firstResult.finalPath !== '') {
      actualFilePath = firstResult.finalPath;
      log.debug({ vodId, filePath: actualFilePath }, 'Retrieved filePath from download job result');
    } else {
      throw new Error(
        `File path not available for vodId=${vodId}, jobId=${job.id}: child jobs may have failed or not completed`
      );
    }
  }

  const { config, db } = await getJobContext(tenantId);

  if (config == null || config.youtube == null) {
    throw new ConfigNotConfiguredError(`YouTube for tenant ${tenantId}`);
  }

  const displayName = getDisplayName(config);

  const base = {
    log,
    tenantId,
    dbId,
    vodId,
    type,
    filePath: actualFilePath,
    config,
    db,
    startTime,
    kind,
    displayName,
    partProgress: createPartProgress(job),
  };

  if (kind === 'game') {
    const {
      chapterStart,
      chapterDuration,
      chapterName,
      chapterEnd,
      chapterGameId,
      chapterImage,
      skipTrim,
      platform,
      gameTitle,
      sourceType,
      workDir,
    } = job.data;
    return {
      ...base,
      chapterStart,
      chapterDuration,
      chapterEnd,
      chapterName,
      chapterGameId,
      chapterImage,
      skipTrim,
      platform,
      gameTitle,
      sourceType,
      workDir,
    };
  }

  const { dmcaProcessed, part, workDir, skipFinalize, streamId } = job.data;
  return {
    ...base,
    dmcaProcessed,
    part,
    workDir,
    skipFinalize,
    streamId,
  };
};

const errorMeta = (ctx: YoutubeProcessorContext, job: Job) => ({
  vodId: ctx.vodId,
  tenantId: ctx.tenantId,
  dbId: ctx.dbId,
  jobId: job.id,
  filePath: ctx.filePath,
});

const errorAlert = async (ctx: YoutubeProcessorContext, _job: Job, _errorMsg: string) => {
  await markUploadFailed(ctx.db, ctx.dbId, ctx.type);
  await publishVodUpdate(ctx.tenantId, ctx.dbId);
};

const youtubeProcessor = wrapWorkerProcessor<YoutubeUploadJob, YoutubeProcessorContext, YoutubeUploadResult>(
  buildYoutubeContext,
  async (ctx) => {
    if (ctx.kind === 'vod') {
      const vodResult = await processVodUpload({
        tenantId: ctx.tenantId,
        dbId: ctx.dbId,
        vodId: ctx.vodId,
        filePath: ctx.filePath,
        db: ctx.db,
        config: ctx.config,
        dmcaProcessed: ctx.dmcaProcessed ?? false,
        log: ctx.log,
        type: ctx.type as SourceType,
        part: ctx.part,
        workDir: ctx.workDir,
        skipFinalize: ctx.skipFinalize,
        partProgress: ctx.partProgress,
      });

      // A DMCA single-part re-upload replaces only that part; any full-VOD upload
      // (including a DMCA re-upload without a part) is the complete part set, so
      // stale rows for parts that no longer exist can be removed.
      const isPartialReupload = ctx.dmcaProcessed === true && ctx.part != null;
      await saveUploadResult(ctx.db, ctx.dbId, ctx.type, vodResult.uploadedVideos, {
        removeStaleParts: !isPartialReupload,
      });
      await publishVodUpdate(ctx.tenantId, ctx.dbId);

      const splitDuration = getEffectiveSplitDuration(ctx.config.youtube?.splitDuration);
      linkVodPartsAfterDelay(ctx.tenantId, ctx.dbId, vodResult.uploadedVideos, splitDuration, ctx.db, ctx.log);

      const duration = Date.now() - ctx.startTime;
      ctx.log.info(
        { vodId: ctx.vodId, duration, uploadedVideosCount: vodResult.uploadedVideos?.length },
        'Job completed successfully'
      );

      return { success: true, videos: vodResult.uploadedVideos, filePath: ctx.filePath };
    } else {
      const result = await processGameUpload({
        tenantId: ctx.tenantId,
        dbId: ctx.dbId,
        vodId: ctx.vodId,
        filePath: ctx.filePath,
        chapterStart: ctx.chapterStart as number,
        chapterDuration: ctx.chapterDuration as number,
        chapterEnd: ctx.chapterEnd as number,
        chapterName: ctx.chapterName as string,
        chapterGameId: ctx.chapterGameId,
        chapterImage: ctx.chapterImage,
        skipTrim: ctx.skipTrim,
        platform: ctx.platform as Platform,
        gameTitle: ctx.gameTitle,
        sourceType: ctx.sourceType,
        db: ctx.db,
        config: ctx.config,
        log: ctx.log,
        displayName: ctx.displayName,
        partProgress: ctx.partProgress,
      });

      resetFailures(ctx.tenantId);
      const duration = Date.now() - ctx.startTime;
      ctx.log.info({ component: 'youtube-upload', vodId: ctx.vodId, duration }, 'Game upload completed successfully');
      return result;
    }
  },
  {
    errorMeta,
    errorAlert,
    finally: async (ctx, _job, outcome) => {
      if (outcome.failed && !outcome.willRetry && !outcome.diskFull) {
        // Uploads reading straight from storage have no workDir; their trims/splits were
        // written to the VOD's tmp dir as scratch, so clear that instead.
        const scratch =
          ctx.workDir ??
          (isInsideTmpPath(ctx.filePath) ? undefined : getTmpDirPath({ tenantId: ctx.tenantId, vodId: ctx.vodId }));
        await reapWorkDir(scratch, ctx.log);
      }
    },
  }
);

export default youtubeProcessor;
