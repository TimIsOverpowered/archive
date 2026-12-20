import path from 'node:path';
import type { Kysely } from 'kysely';
import type { TenantConfig } from '../../config/types.ts';
import { getDisplayName } from '../../config/types.ts';
import { findVodById } from '../../db/queries/vods.ts';
import type { SelectableVods, StreamerDB } from '../../db/streamer-types.ts';
import { saveChaptersAndLinkParts, uploadVideo } from '../../services/youtube/index.ts';
import type { Platform, SourceType } from '../../types/platforms.ts';
import { UPLOAD_TYPES } from '../../types/platforms.ts';
import { createProgressBar, initRichAlert } from '../../utils/discord-alerts.ts';
import { VodNotFoundError } from '../../utils/domain-errors.ts';
import { extractErrorDetails } from '../../utils/error.ts';
import { toHHMMSS } from '../../utils/formatting.ts';
import type { AppLogger } from '../../utils/logger.ts';
import { deleteTmpFileIfExists, getScratchDir } from '../../utils/path.ts';
import { safeUpdateAlert } from '../utils/alert-factories.ts';
import { getMetadata } from '../utils/ffmpeg.ts';
import { createCutProgressTracker, cutWithScratchSpace } from '../utils/scratch-space.ts';
import { buildYoutubeMetadata } from './metadata-builder.ts';
import { getEffectiveSplitDuration } from './validation.ts';
import { noPartProgress, type PartProgress, type UploadedPart } from './part-progress.ts';
import { createYoutubeUploadProgressHandler } from './youtube-upload-progress.ts';

export interface VodUploadContext {
  tenantId: string;
  dbId: number;
  vodId: string;
  filePath?: string | undefined;
  db: Kysely<StreamerDB>;
  config: TenantConfig;
  dmcaProcessed?: boolean | undefined;
  log: AppLogger;
  type: SourceType;
  part?: number | undefined;
  workDir?: string | undefined;
  skipFinalize?: boolean | undefined;
  /** Parts already uploaded by an earlier attempt of this job (skipped on retry). */
  partProgress?: PartProgress | undefined;
}

export interface VodUploadResult {
  uploadedVideos: Array<{ id: string; part: number; duration: number; thumbnailUrl: string }>;
  needsPartLinking: boolean;
}

export async function processVodUpload(ctx: VodUploadContext): Promise<VodUploadResult> {
  const { filePath, config, db, dbId } = ctx;

  if (filePath == null) {
    throw new Error('File path is required for VOD upload');
  }

  const vodRecord = await findVodById(db, dbId);

  if (!vodRecord) {
    throw new VodNotFoundError(dbId, 'vod upload processor');
  }

  const channelName = getDisplayName(config);
  const domainName = config.settings?.domainName ?? 'localhost';
  const privacyStatus = config.youtube?.vodVisibility ?? 'public';
  const splitDuration = getEffectiveSplitDuration(config.youtube?.splitDuration);
  const metadata = await getMetadata(filePath);
  if (!metadata) {
    throw new Error(`VOD file has invalid duration or no video stream: ${filePath}`);
  }
  const duration = metadata.duration;

  const platformName = vodRecord.platform as Platform;

  const needsSplitting = duration > splitDuration;

  if (needsSplitting) {
    return await processSplitVodUpload({
      ...ctx,
      duration,
      splitDuration,
      channelName,
      domainName,
      privacyStatus,
      platformName,
      vodRecord,
    });
  } else {
    return await processSingleVodUpload({
      ...ctx,
      channelName,
      domainName,
      privacyStatus,
      platformName,
      vodRecord,
    });
  }
}

interface SplitVodUploadContext extends VodUploadContext {
  duration: number;
  splitDuration: number;
  channelName: string;
  domainName: string;
  privacyStatus: string;
  platformName: Platform;
  vodRecord: Pick<SelectableVods, 'platform' | 'id' | 'title' | 'created_at'>;
}

async function processSplitVodUpload(ctx: SplitVodUploadContext): Promise<VodUploadResult> {
  const {
    tenantId,
    vodId,
    filePath,
    duration,
    splitDuration,
    channelName,
    domainName,
    privacyStatus,
    platformName,
    config,
    log,
    vodRecord,
    type,
  } = ctx;

  if (filePath == null) {
    throw new Error('File path is required for VOD upload');
  }

  const totalParts = Math.ceil(duration / splitDuration);

  log.info({ duration, parts: totalParts }, 'VOD exceeds YouTube split duration, auto-splitting');

  const splitAlertMessageId = await initRichAlert({
    title: '📺 VOD Splitting Started',
    description: `${channelName} - Splitting long VOD into ${totalParts} parts`,
    status: 'warning',
    fields: [
      { name: 'VOD ID', value: vodId, inline: true },
      { name: 'Total Duration', value: toHHMMSS(duration), inline: true },
      { name: 'Parts', value: `${totalParts} parts (${toHHMMSS(splitDuration)} each)`, inline: false },
    ],
    timestamp: new Date().toISOString(),
  });

  const scratchDir = getScratchDir({ tenantId, vodId, sourcePath: filePath });

  const uploadedVideos: Array<{ id: string; part: number; duration: number; thumbnailUrl: string }> = [];

  // Cut, upload and delete one part at a time: at most one part (<= splitDuration)
  // is on TMP_PATH, instead of a full copy of the VOD as all parts at once.
  for (let i = 0; i < totalParts; i++) {
    const currentPartNum = i + 1;
    const partDuration = i === totalParts - 1 ? duration - i * splitDuration : splitDuration;

    let cutCmd: string | undefined;
    const cutProgress = createCutProgressTracker();
    // Already on YouTube from an earlier attempt of this job: don't cut or upload it again.
    const previous = (ctx.partProgress ?? noPartProgress).get(currentPartNum);
    if (previous != null) {
      log.info({ vodId, part: currentPartNum, videoId: previous.videoId }, 'Part already uploaded - skipping');
      uploadedVideos.push({
        id: previous.videoId,
        part: currentPartNum,
        duration: partDuration,
        thumbnailUrl: previous.thumbnailUrl,
      });
      continue;
    }

    safeUpdateAlert(
      splitAlertMessageId,
      {
        title: '📺 Splitting VOD',
        description: `${channelName} - Cutting part ${currentPartNum}/${totalParts}`,
        status: 'warning',
        fields: [
          { name: 'VOD ID', value: vodId, inline: true },
          { name: 'Part Progress', value: `${currentPartNum}/${totalParts}`, inline: true },
          { name: 'Overall Progress', value: createProgressBar(Math.round((i / totalParts) * 100)), inline: false },
        ],
        timestamp: new Date().toISOString(),
        updatedTimestamp: new Date().toISOString(),
      },
      log,
      vodId
    );

    const partPath = await cutWithScratchSpace({
      source: filePath,
      sourceDuration: duration,
      start: i * splitDuration,
      duration: partDuration,
      outputFile: path.join(scratchDir, `${vodId}-part-${currentPartNum}.mp4`),
      faststart: true,
      label: `VOD part ${currentPartNum}/${totalParts}`,
      log,
      onStart: (cmd) => {
        cutCmd = cmd;
      },
      // Every 5%: worker log + Discord show the cut is alive, with elapsed time and ETA.
      onProgress: (percent) => {
        const { text } = cutProgress(percent);
        log.info(
          { vodId, part: currentPartNum, totalParts, percent },
          `Cutting VOD part ${currentPartNum}/${totalParts}: ${text}`
        );
        safeUpdateAlert(
          splitAlertMessageId,
          {
            title: '📺 Splitting VOD',
            description: `${channelName} - Cutting part ${currentPartNum}/${totalParts}`,
            status: 'warning',
            fields: [
              { name: 'VOD ID', value: vodId, inline: true },
              { name: 'Part Progress', value: `${currentPartNum}/${totalParts}`, inline: true },
              { name: `Cutting part ${currentPartNum}`, value: text, inline: false },
              {
                name: 'Overall Progress',
                value: createProgressBar(Math.round(((i + percent / 100) / totalParts) * 100)),
                inline: false,
              },
              ...(cutCmd != null ? [{ name: 'FFmpeg', value: `\`${cutCmd.substring(0, 500)}\``, inline: false }] : []),
            ],
            timestamp: new Date().toISOString(),
            updatedTimestamp: new Date().toISOString(),
          },
          log,
          vodId
        );
      },
      // Only while nothing is on YouTube yet may a lack of space restart the job.
      canDelayJob: uploadedVideos.length === 0,
    });

    const { title: partTitle, description: youtubeDescription } = buildYoutubeMetadata({
      channelName,
      platform: platformName,
      vodRecord: vodRecord,
      domainName,
      timezone: config.settings?.timezone ?? 'UTC',
      youtubeDescription: config.youtube?.description,
      chatDownload: config.settings?.chatDownload,
      titleTemplate: config.youtube?.titleTemplate,
      part: totalParts > 1 ? currentPartNum : undefined,
      type,
    });

    const uploadAlertMessageId = await initRichAlert({
      title: `📺 YouTube Upload (Part ${currentPartNum}/${totalParts})`,
      description: `${channelName} - Uploading video part to YouTube...`,
      status: 'warning',
      fields: [
        { name: 'VOD ID', value: vodId, inline: true },
        { name: 'Platform', value: platformName.toUpperCase(), inline: true },
        { name: 'Part', value: `${currentPartNum} of ${totalParts}`, inline: false },
      ],
      timestamp: new Date().toISOString(),
    });

    const onUploadProgress =
      uploadAlertMessageId != null
        ? createYoutubeUploadProgressHandler({
            messageId: uploadAlertMessageId,
            type: UPLOAD_TYPES.VOD,
            channelName,
            videoTitle: partTitle,
            part: currentPartNum,
            totalParts,
            privacyStatus: privacyStatus as 'public' | 'unlisted' | 'private',
          })
        : () => {};

    const result = await uploadVideo(
      tenantId,
      channelName,
      partPath,
      partTitle,
      youtubeDescription,
      privacyStatus as 'public' | 'unlisted' | 'private',
      onUploadProgress,
      partDuration
    );

    await (ctx.partProgress ?? noPartProgress).record(currentPartNum, {
      videoId: result.videoId,
      thumbnailUrl: result.thumbnailUrl,
    });
    uploadedVideos.push({ id: result.videoId, part: i + 1, duration: partDuration, thumbnailUrl: result.thumbnailUrl });
    await deleteTmpFileIfExists(partPath);
  }

  safeUpdateAlert(
    splitAlertMessageId,
    {
      title: `✅ VOD Splitting Complete`,
      description: `${channelName} - Successfully split into ${totalParts} parts`,
      status: 'success',
      fields: [
        { name: 'VOD ID', value: vodId, inline: true },
        { name: 'Total Duration', value: toHHMMSS(duration), inline: true },
        { name: 'Parts Created', value: `${totalParts} parts`, inline: false },
      ],
      timestamp: new Date().toISOString(),
      updatedTimestamp: new Date().toISOString(),
    },
    log,
    vodId
  );

  return { uploadedVideos, needsPartLinking: uploadedVideos.length > 1 };
}

interface SingleVodUploadContext extends VodUploadContext {
  channelName: string;
  domainName: string;
  privacyStatus: string;
  platformName: Platform;
  vodRecord: Pick<SelectableVods, 'platform' | 'id' | 'title' | 'created_at'>;
}

async function processSingleVodUpload(ctx: SingleVodUploadContext): Promise<VodUploadResult> {
  const {
    tenantId,
    vodId,
    filePath,
    channelName,
    domainName,
    privacyStatus,
    platformName,
    config,
    type,
    dmcaProcessed,
    vodRecord,
    part,
  } = ctx;

  if (filePath == null) {
    throw new Error('File path is required for VOD upload');
  }

  const { title, description: youtubeDescription } = buildYoutubeMetadata({
    channelName,
    platform: platformName,
    vodRecord,
    domainName,
    timezone: config.settings?.timezone ?? 'UTC',
    youtubeDescription: config.youtube?.description,
    chatDownload: config.settings?.chatDownload,
    titleTemplate: config.youtube?.titleTemplate,
    part: part != null ? parseInt(String(part), 10) : undefined,
    type,
  });

  const uploadAlertMessageId = await initRichAlert({
    title: '📺 YouTube Upload Started',
    description: `${channelName} - Uploading VOD to YouTube...`,
    status: 'warning',
    fields: [
      { name: 'VOD ID', value: vodId, inline: true },
      { name: 'Platform', value: platformName.toUpperCase(), inline: true },
    ],
    timestamp: new Date().toISOString(),
  });

  const metadata = await getMetadata(filePath);
  if (!metadata) {
    throw new Error(`VOD file has invalid duration or no video stream: ${filePath}`);
  }
  const duration = metadata.duration;

  const onUploadProgress =
    uploadAlertMessageId != null
      ? createYoutubeUploadProgressHandler({
          messageId: uploadAlertMessageId,
          type: UPLOAD_TYPES.VOD,
          channelName,
          videoTitle: title,
          privacyStatus: privacyStatus as 'public' | 'unlisted' | 'private',
        })
      : () => {};

  const uploadPart = part ?? 1;
  const progress = ctx.partProgress ?? noPartProgress;
  const previous = progress.get(uploadPart);
  let result: UploadedPart;
  if (previous != null) {
    ctx.log.info(
      { vodId, part: uploadPart, videoId: previous.videoId },
      'Already uploaded by an earlier attempt - skipping'
    );
    result = previous;
  } else {
    result = await uploadVideo(
      tenantId,
      channelName,
      filePath,
      title,
      youtubeDescription,
      privacyStatus as 'public' | 'unlisted' | 'private',
      onUploadProgress,
      duration
    );
    // Record it before anything else can fail, so a retry never uploads it again.
    await progress.record(uploadPart, { videoId: result.videoId, thumbnailUrl: result.thumbnailUrl });
  }

  const uploadedVideos = [{ id: result.videoId, part: uploadPart, duration, thumbnailUrl: result.thumbnailUrl }];

  if (!config.settings.saveMP4 || dmcaProcessed === true) {
    // Only ever removes a tmp copy; an upload reading straight from storage keeps the archive.
    await deleteTmpFileIfExists(filePath);
  }

  return { uploadedVideos, needsPartLinking: false };
}

export function linkVodPartsAfterDelay(
  tenantId: string,
  dbId: number,
  uploadedVideos: Array<{ id: string; part: number; duration: number; thumbnailUrl: string }>,
  splitDuration: number,
  db: Kysely<StreamerDB>,
  log: AppLogger
): void {
  if (uploadedVideos.length > 0) {
    setTimeout(() => {
      void (async () => {
        try {
          await saveChaptersAndLinkParts(tenantId, dbId, uploadedVideos, splitDuration, db);
        } catch (error) {
          log.error(
            { dbId, vodId: uploadedVideos[0]?.id, error: extractErrorDetails(error).message },
            'Failed to link VOD parts (non-fatal)'
          );
        }
      })();
    }, 60000);
  }
}
