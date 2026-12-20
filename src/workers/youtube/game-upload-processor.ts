import path from 'node:path';
import type { Kysely } from 'kysely';
import { GameUpsertSchema } from '../../config/schemas.ts';
import type { TenantConfig } from '../../config/types.ts';
import { getDisplayName } from '../../config/types.ts';
import { YouTube } from '../../constants.ts';
import type { SelectableChapters, StreamerDB } from '../../db/streamer-types.ts';
import { publishGameUpdate, publishVodUpdate } from '../../services/cache-invalidator.ts';
import { uploadVideo } from '../../services/youtube/index.ts';
import type { Platform, SourceType } from '../../types/platforms.ts';
import { createProgressBar, initRichAlert } from '../../utils/discord-alerts.ts';
import { toHHMMSS } from '../../utils/formatting.ts';
import dayjs from '../../utils/dayjs.ts';
import type { AppLogger } from '../../utils/logger.ts';
import { deleteTmpFileIfExists, getScratchDir } from '../../utils/path.ts';
import { safeUpdateAlert } from '../utils/alert-factories.ts';
import { getMetadata, trimVideo } from '../utils/ffmpeg.ts';
import { assertScratchSpace, createCutProgressTracker, cutWithScratchSpace } from '../utils/scratch-space.ts';
import { buildYoutubeMetadata, computeGameSegmentPart } from './metadata-builder.ts';
import { noPartProgress, type PartProgress } from './part-progress.ts';
import { createYoutubeUploadProgressHandler } from './youtube-upload-progress.ts';

export interface GameUploadContext {
  tenantId: string;
  dbId: number;
  vodId: string;
  filePath: string;
  chapterStart: number;
  chapterDuration: number;
  chapterEnd: number;
  chapterName: string;
  chapterGameId?: string | undefined;
  chapterImage?: string | null | undefined;
  /** When true, filePath is already the exact game segment (pre-trimmed by the DMCA worker) — do not re-trim. */
  skipTrim?: boolean | undefined;
  platform: Platform;
  gameTitle?: string | undefined;
  sourceType?: SourceType | undefined;
  displayName: string;
  db: Kysely<StreamerDB>;
  config: TenantConfig;
  log: AppLogger;
  /** Parts already uploaded by an earlier attempt of this job (skipped on retry). */
  partProgress?: PartProgress | undefined;
}

export interface GameUploadAndUpsertParams {
  tenantId: string;
  dbId: number;
  vodId: string;
  filePath: string;
  /** Don't delete filePath after upload (it's the VOD source, not a trimmed clip). */
  keepFile?: boolean;
  partProgress?: PartProgress | undefined;
  chapterStart: number;
  chapterEnd: number;
  chapterDuration: number;
  chapterName: string;
  chapterGameId?: string | undefined;
  chapterImage?: string | null | undefined;
  platform: Platform;
  gameTitle?: string | undefined;
  sourceType?: SourceType | undefined;
  displayName: string;
  part?: number | undefined;
  totalParts?: number | undefined;
  db: Kysely<StreamerDB>;
  config: TenantConfig;
  log: AppLogger;
}

export type GameUploadResult =
  | { success: true; videoId: string; gameId: string; filePath: string }
  | {
      success: true;
      videos: Array<{ id: string; part: number; startTime: number; endTime: number; gameId: string }>;
      filePath: string;
    }
  | { success: true; videoId: ''; gameId: ''; filePath: string };

/** Chapter rows needed for EP number computation. */
export type EpisodeChapter = Pick<SelectableChapters, 'name' | 'start' | 'duration' | 'end'>;

/** Minimum uploadable game session length in seconds (matches the enqueue-time check). */
const MIN_UPLOADABLE_DURATION = 600;

/** Chapter duration clamped to the VOD length (chapters can extend past the VOD end). */
function clampedChapterDuration(
  c: { start: number; duration: number; end: number | null },
  vodDuration: number
): number {
  return Math.min(c.end ?? c.start + c.duration, vodDuration) - c.start;
}

/**
 * Number of YouTube uploads (EP numbers) a chapter of the given duration consumes
 * when split at `YouTube.MAX_DURATION` (matches `processSplitGameUpload`, which
 * computes `Math.ceil(duration / MAX_DURATION)` parts).
 */
function segmentCountForDuration(duration: number): number {
  return Math.max(1, Math.ceil(duration / YouTube.MAX_DURATION));
}

/**
 * Counts how many uploaded segments are consumed by earlier uploadable chapters
 * of the same game name in a VOD before the chapter containing `chapterStart`.
 *
 * Each chapter consumes one segment per `YouTube.MAX_DURATION` (see
 * `segmentCountForDuration`), so a chapter that gets split into multiple parts
 * consumes that many EP numbers.
 *
 * Mirrors the eligibility filter applied at enqueue time in `createGameUploadJob`
 * (not restricted, clamped duration >= 600s) so runtime EP numbering matches
 * what a single-VOD enqueue would have produced.
 *
 * The chapter containing `chapterStart` is excluded so split parts of one
 * chapter are not counted as separate occurrences.
 */
export function computeGameLocalEpOffset(
  chapters: EpisodeChapter[],
  chapterName: string,
  chapterStart: number,
  vodDuration: number,
  restrictedGames: Array<string | null>
): number {
  const isUploadable = (c: EpisodeChapter): boolean =>
    c.name != null &&
    c.name === chapterName &&
    !restrictedGames.includes(c.name) &&
    clampedChapterDuration(c, vodDuration) >= MIN_UPLOADABLE_DURATION;

  const sorted = [...chapters].sort((a, b) => a.start - b.start);

  let currentChapterStart: number | null = null;
  for (const c of sorted) {
    if (c.start <= chapterStart && chapterStart < c.start + c.duration) {
      currentChapterStart = c.start;
      break;
    }
  }

  let offset = 0;
  for (const c of sorted) {
    if (c.start >= chapterStart) break;
    if (c.start === currentChapterStart) continue;
    if (!isUploadable(c)) continue;
    offset += segmentCountForDuration(clampedChapterDuration(c, vodDuration));
  }
  return offset;
}

/**
 * Computes the EP number for a game upload at execution time.
 *
 * The EP number is the chronological position of this upload segment in the
 * per-game series: 1 + (segments consumed by uploadable chapters of the same
 * game in chronologically earlier VODs) + (segments consumed by earlier
 * same-game chapters in this VOD). A "segment" is one YouTube video, i.e. one
 * EP number, so a chapter of N × `YouTube.MAX_DURATION` consumes N EPs and a
 * VOD with two sessions of the same game consumes two EPs.
 *
 * It is derived only from `vods` and `chapters`, never from `games` upload
 * state, so the numbering is deterministic and independent of the order in
 * which VODs finish downloading/uploading. A games-table count would assign
 * EPs to whichever VOD's upload runs first, breaking chronological order
 * when multiple VODs are queued together (e.g. via the admin API).
 *
 * VODs are ordered by `created_at` (the stream start time, also used as the
 * stream date in titles), with `id` as the tie-break for equal timestamps.
 *
 * "Uploadable" matches the enqueue-time eligibility filter: the chapter is
 * not restricted and its duration clamped to the VOD length is >= 600s, so
 * short or restricted sessions are skipped and do not create EP gaps.
 */
export async function computeGameEpNumber(
  db: Kysely<StreamerDB>,
  dbId: number,
  chapters: EpisodeChapter[],
  opts: {
    chapterName: string;
    chapterStart: number;
    vodDuration: number;
    vodCreatedAt: Date | string | undefined;
    restrictedGames: Array<string | null>;
  }
): Promise<number> {
  const currentVodMs = opts.vodCreatedAt != null ? dayjs(opts.vodCreatedAt).valueOf() : 0;
  const gameRestricted = opts.restrictedGames.includes(opts.chapterName);

  const rows = await db
    .selectFrom('chapters')
    .innerJoin('vods', 'vods.id', 'chapters.vod_id')
    .select([
      'chapters.start',
      'chapters.duration',
      'chapters.end',
      'vods.id as vodId',
      'vods.duration as vodDuration',
      'vods.created_at as vodCreatedAt',
    ])
    .where('chapters.name', '=', opts.chapterName)
    .where('vods.id', '!=', dbId)
    .execute();

  // Count every uploaded segment consumed by qualifying chapters in earlier
  // VODs: a VOD with two sessions of the same game consumes two EPs, and a
  // session split into multiple parts consumes one EP per part.
  let crossVodSegments = 0;
  for (const row of rows) {
    if (gameRestricted) break;
    const rowMs = dayjs(row.vodCreatedAt).valueOf();
    if (rowMs > currentVodMs) continue;
    if (rowMs === currentVodMs && row.vodId >= dbId) continue;
    const duration = clampedChapterDuration(row, row.vodDuration);
    if (duration < MIN_UPLOADABLE_DURATION) continue;
    crossVodSegments += segmentCountForDuration(duration);
  }

  const localOffset = computeGameLocalEpOffset(
    chapters,
    opts.chapterName,
    opts.chapterStart,
    opts.vodDuration,
    opts.restrictedGames
  );

  return 1 + crossVodSegments + localOffset;
}

async function uploadAndUpsertGame(params: GameUploadAndUpsertParams): Promise<{ videoId: string; gameId: string }> {
  const {
    tenantId,
    dbId,
    vodId,
    filePath,
    chapterStart,
    chapterDuration,
    chapterEnd,
    chapterName,
    chapterGameId,
    chapterImage,
    platform,
    gameTitle,
    sourceType,
    displayName,
    part,
    totalParts,
    db,
    config,
  } = params;
  const channelName = getDisplayName(config);
  const currentPartNum = part ?? 1;

  const vodRecord = await db.selectFrom('vods').selectAll().where('id', '=', dbId).executeTakeFirst();
  if (!vodRecord) throw new Error(`VOD not found for dbId ${dbId}`);

  const chapters = await db
    .selectFrom('chapters')
    .select(['name', 'start', 'duration', 'end'])
    .where('vod_id', '=', dbId)
    .orderBy('start', 'asc')
    .execute();
  const restricted = config.youtube?.restrictedGames ?? [];

  // Compute the EP number at runtime from VOD chronology (not queued values or
  // upload state), so EP order follows stream dates regardless of which of
  // multiple queued VODs finishes downloading/uploading first.
  const epNumber = await computeGameEpNumber(db, dbId, chapters, {
    chapterName,
    chapterStart,
    vodDuration: vodRecord.duration,
    vodCreatedAt: vodRecord.created_at,
    restrictedGames: restricted,
  });

  const dbTitle = gameTitle ?? `${chapterName} EP ${epNumber + (currentPartNum - 1)}`;

  const uploadable = chapters.filter((c) => (c.name == null || !restricted.includes(c.name)) && c.duration >= 600);
  const segmentPart = computeGameSegmentPart(uploadable, chapterStart, currentPartNum, YouTube.MAX_DURATION);

  const { title: ytTitle, description: youtubeDescription } = buildYoutubeMetadata({
    channelName,
    platform,
    domainName: config.settings?.domainName ?? '',
    timezone: config.settings?.timezone ?? 'UTC',
    youtubeDescription: config.youtube?.description,
    chatDownload: config.settings?.chatDownload,
    titleTemplate: config.youtube?.titleTemplate,
    gameTitleTemplate: config.youtube?.gameTitleTemplate,
    gameName: gameTitle ?? chapterName,
    epNumber: gameTitle == null ? epNumber + (currentPartNum - 1) : undefined,
    part,
    type: sourceType,
    segmentPart,
    vodRecord,
  });

  const gamePrivacyStatus = config.youtube?.gameVisibility ?? 'public';

  const progress = params.partProgress ?? noPartProgress;
  const alreadyUploaded = progress.get(currentPartNum);
  let result: { videoId: string; thumbnailUrl?: string | null | undefined };
  if (alreadyUploaded != null) {
    params.log.info(
      { vodId, part: currentPartNum, videoId: alreadyUploaded.videoId },
      'Part already uploaded by an earlier attempt - skipping upload, saving it to the database'
    );
    result = alreadyUploaded;
  } else {
    const uploadAlertMessageId = await initRichAlert({
      title: part != null ? `🎮 Game Upload (Part ${currentPartNum}/${totalParts})` : '🎮 Game Upload Started',
      description: `${displayName} - Uploading "${chapterName}" to YouTube`,
      status: 'warning',
      fields: [
        { name: 'Streamer', value: displayName, inline: true },
        { name: 'Game', value: chapterName, inline: true },
        { name: 'VOD ID', value: vodId, inline: false },
      ],
      timestamp: new Date().toISOString(),
    });

    const onUploadProgress =
      uploadAlertMessageId != null
        ? createYoutubeUploadProgressHandler({
            messageId: uploadAlertMessageId,
            type: 'game',
            channelName,
            gameName: chapterName,
            videoTitle: ytTitle,
            privacyStatus: gamePrivacyStatus,
            ...(part != null && totalParts != null && { part: currentPartNum, totalParts }),
          })
        : () => {};

    const uploaded = await uploadVideo(
      tenantId,
      channelName,
      filePath,
      ytTitle,
      youtubeDescription,
      gamePrivacyStatus,
      onUploadProgress,
      chapterDuration
    );
    // Record it before anything else can fail, so a retry never uploads it again.
    await progress.record(currentPartNum, { videoId: uploaded.videoId, thumbnailUrl: uploaded.thumbnailUrl });
    result = uploaded;
  }

  GameUpsertSchema.parse({
    game_id: chapterGameId,
    game_name: chapterName,
  });
  const gameRecord = await db
    .insertInto('games')
    .values({
      vod_id: dbId,
      start: chapterStart,
      duration: chapterDuration,
      end: chapterEnd,
      video_provider: 'youtube',
      video_id: result.videoId,
      thumbnail_url: result.thumbnailUrl ?? null,
      game_id: chapterGameId,
      game_name: chapterName,
      title: dbTitle,
      chapter_image: chapterImage,
    })
    .onConflict((oc) =>
      oc.columns(['vod_id', 'start', 'end']).doUpdateSet({
        video_id: result.videoId,
        thumbnail_url: result.thumbnailUrl ?? null,
        title: dbTitle,
        chapter_image: chapterImage,
      })
    )
    .returning('id')
    .executeTakeFirst();

  await publishVodUpdate(tenantId, dbId);
  await publishGameUpdate(tenantId);

  // filePath is normally the trimmed clip. Never delete the VOD source (keepFile) or
  // anything outside TMP_PATH.
  if (params.keepFile !== true) {
    await deleteTmpFileIfExists(filePath);
  }

  if (gameRecord == null) throw new Error('Failed to insert game record');
  return { videoId: result.videoId, gameId: String(gameRecord.id) };
}

export async function processGameUpload(ctx: GameUploadContext): Promise<GameUploadResult> {
  const { filePath, chapterStart, chapterDuration, vodId, log, displayName, chapterName } = ctx;

  if (filePath === '') {
    throw new Error('File path is required for game upload');
  }

  const channelName = displayName;

  let trimmedPath: string;

  if (ctx.skipTrim === true) {
    log.info({ vodId, filePath }, 'Skipping game trim: file is already the exact game segment (pre-trimmed)');
    trimmedPath = filePath;
  } else {
    const sourceMeta = await getMetadata(filePath);
    if (sourceMeta != null) {
      const requestedEnd = chapterStart + chapterDuration;
      if (requestedEnd > sourceMeta.duration) {
        log.warn(
          { vodId, chapterStart, requestedEnd, sourceDuration: sourceMeta.duration },
          'Requested game trim range exceeds source file duration; output will be shorter than the requested duration'
        );
      }
    }

    const sourceDuration = sourceMeta?.duration ?? chapterStart + chapterDuration;
    const gameDuration = Math.max(0, Math.min(chapterDuration, sourceDuration - chapterStart));

    // Longer than YouTube allows: cut each part straight from the source, one at a time.
    // Trimming the whole game first and then splitting the trim needed two extra
    // full-length copies on TMP_PATH (156 GB each for a 48 h stream).
    if (gameDuration > YouTube.MAX_DURATION) {
      return await processSplitGameUpload(
        { ...ctx, displayName: channelName },
        { source: filePath, sourceDuration, offset: chapterStart, gameDuration }
      );
    }

    // Uploaded by an earlier attempt that failed afterwards: don't trim again.
    if (ctx.partProgress?.get(1) != null) {
      return await processSingleGameUpload({ ...ctx, displayName: channelName }, filePath, { keepFile: true });
    }

    // The "clip" is the whole VOD (single-game stream): upload the source as is.
    // A trim would just be a full copy.
    const coversWholeSource = chapterStart <= 1 && chapterStart + gameDuration >= sourceDuration - 1;
    if (coversWholeSource) {
      log.info({ vodId, gameDuration }, 'Game spans the whole VOD - uploading the source file without trimming');
      return await processSingleGameUpload({ ...ctx, displayName: channelName }, filePath, { keepFile: true });
    }

    await assertScratchSpace({
      sourcePath: filePath,
      sourceDuration,
      cutDuration: gameDuration,
      label: `Game clip "${chapterName}"`,
      log,
    });

    const trimAlertMessageId = await initRichAlert({
      title: `✂️ Trimming Game Clip`,
      description: `${channelName} - Extracting "${chapterName}" from VOD ${vodId}`,
      status: 'warning',
      fields: [
        { name: 'Game', value: chapterName, inline: true },
        { name: 'VOD ID', value: vodId, inline: true },
        { name: 'Start Time', value: toHHMMSS(chapterStart), inline: true },
        { name: 'Duration', value: toHHMMSS(chapterDuration), inline: true },
      ],
      timestamp: new Date().toISOString(),
    });

    let trimFfmpegCmd: string | undefined;
    const startTime = Date.now();

    trimmedPath = await trimVideo(
      filePath,
      chapterStart,
      chapterDuration,
      `${ctx.vodId}-game-${ctx.chapterGameId ?? 'unknown'}`,
      (percent: number) => {
        if (trimAlertMessageId == null) return;

        const elapsed = (Date.now() - startTime) / 1000;
        const eta = percent > 0 ? Math.round((elapsed / percent) * (100 - percent)) : 0;

        const alertFields: Array<{ name: string; value: string; inline: boolean }> = [
          { name: 'Game', value: chapterName, inline: true },
          { name: 'Progress', value: createProgressBar(percent), inline: false },
        ];

        if (trimFfmpegCmd != null) {
          alertFields.push({ name: 'FFmpeg', value: `\`${trimFfmpegCmd.substring(0, 500)}\``, inline: false });
        }

        alertFields.push({ name: 'ETA', value: toHHMMSS(Math.max(0, eta)), inline: true });

        safeUpdateAlert(
          trimAlertMessageId,
          {
            title: `✂️ Trimming Game Clip`,
            description: `${channelName} - Extracting "${chapterName}" from VOD ${vodId}`,
            status: 'warning',
            fields: alertFields,
            timestamp: new Date().toISOString(),
            updatedTimestamp: new Date().toISOString(),
          },
          log,
          vodId
        );
      },
      (cmd) => {
        trimFfmpegCmd = cmd;
      },
      getScratchDir({ tenantId: ctx.tenantId, vodId: ctx.vodId, sourcePath: filePath })
    );

    safeUpdateAlert(
      trimAlertMessageId,
      {
        title: `✅ Game Clip Trimmed`,
        description: `${channelName} - Successfully trimmed "${chapterName}"`,
        status: 'success',
        fields: [
          { name: 'Game', value: chapterName, inline: true },
          { name: 'VOD ID', value: vodId, inline: true },
        ],
        timestamp: new Date().toISOString(),
        updatedTimestamp: new Date().toISOString(),
      },
      log,
      vodId
    );
  }

  const metadata = await getMetadata(trimmedPath);
  if (!metadata) {
    throw new Error(`Trimmed file has invalid duration or no video stream: ${trimmedPath}`);
  }
  const trimmedDuration = metadata.duration;

  const gameExceedsYoutubeMax = trimmedDuration > YouTube.MAX_DURATION;

  if (gameExceedsYoutubeMax === true) {
    if (ctx.skipTrim === true) {
      // Pre-trimmed game segment (DMCA flow): the nominal game duration is always
      // <= MAX_DURATION (game rows are created by the split logic), so any
      // overshoot is stream-copy keyframe rounding. Splitting here would publish
      // a junk "part 2" video and insert an orphan games row that collides with
      // the neighboring segment, so clamp the tail back under the limit instead.
      log.warn(
        { vodId, trimmedDuration, maxDuration: YouTube.MAX_DURATION },
        'Pre-trimmed game file exceeds YouTube max; clamping tail instead of splitting'
      );

      await assertScratchSpace({
        sourcePath: trimmedPath,
        sourceDuration: trimmedDuration,
        cutDuration: YouTube.MAX_DURATION - 2,
        label: `Game clip "${chapterName}" (clamp)`,
        log,
      });
      const clampedPath = await trimVideo(
        trimmedPath,
        0,
        YouTube.MAX_DURATION - 2,
        `${ctx.vodId}-game-${ctx.chapterGameId ?? 'unknown'}-clamped`,
        undefined,
        undefined,
        getScratchDir({ tenantId: ctx.tenantId, vodId: ctx.vodId, sourcePath: trimmedPath })
      );

      await deleteTmpFileIfExists(trimmedPath);

      return await processSingleGameUpload({ ...ctx, displayName: channelName }, clampedPath);
    }

    // Stream-copy keyframe rounding pushed a trimmed clip just past the limit.
    return await processSplitGameUpload(
      { ...ctx, displayName: channelName },
      { source: trimmedPath, sourceDuration: trimmedDuration, offset: 0, gameDuration: trimmedDuration }
    );
  } else {
    return await processSingleGameUpload({ ...ctx, displayName: channelName }, trimmedPath);
  }
}

async function processSingleGameUpload(
  ctx: GameUploadContext,
  trimmedPath: string,
  options: { keepFile?: boolean } = {}
): Promise<GameUploadResult> {
  const {
    tenantId,
    dbId,
    vodId,
    chapterStart,
    chapterEnd,
    chapterDuration,
    chapterGameId,
    chapterImage,
    platform,
    gameTitle,
    sourceType,
    displayName,
    db,
    chapterName: gameName,
    config,
    log,
  } = ctx;

  const result = await uploadAndUpsertGame({
    tenantId,
    dbId,
    vodId,
    filePath: trimmedPath,
    keepFile: options.keepFile === true,
    partProgress: ctx.partProgress,
    chapterStart,
    chapterEnd,
    chapterDuration,
    chapterName: gameName,
    chapterGameId,
    chapterImage,
    platform,
    gameTitle,
    sourceType,
    displayName,
    db,
    config,
    log,
  });

  return { success: true, ...result, filePath: ctx.filePath };
}

interface GameSplitSource {
  /** File the parts are cut from (the VOD, or an already-trimmed clip). */
  source: string;
  /** Duration of `source` in seconds. */
  sourceDuration: number;
  /** Where the game starts inside `source`. */
  offset: number;
  /** Length of the game in seconds. */
  gameDuration: number;
}

/**
 * Uploads a game longer than YouTube's maximum as several videos. Each part is cut
 * straight from the source, uploaded and deleted before the next one is cut, so at
 * most one part (<= YouTube.MAX_DURATION) sits on TMP_PATH at a time.
 */
async function processSplitGameUpload(ctx: GameUploadContext, split: GameSplitSource): Promise<GameUploadResult> {
  const {
    tenantId,
    dbId,
    chapterStart,
    chapterGameId,
    chapterImage,
    platform,
    chapterName,
    gameTitle,
    sourceType,
    displayName,
    config,
    db,
    vodId,
    log,
  } = ctx;
  const channelName = displayName;
  const { source, sourceDuration, offset, gameDuration } = split;
  const trimmedDuration = gameDuration;
  const totalParts = Math.ceil(trimmedDuration / YouTube.MAX_DURATION);
  const scratchDir = getScratchDir({ tenantId: ctx.tenantId, vodId, sourcePath: source });

  const splitAlertMessageId = await initRichAlert({
    title: `✂️ Game Clip Splitting in Progress`,
    description: `${channelName} - Preparing ${totalParts} parts...`,
    status: 'warning',
    fields: [
      { name: 'Game Name', value: chapterName, inline: true },
      { name: 'Total Duration', value: toHHMMSS(trimmedDuration), inline: true },
      { name: 'Parts Count', value: String(totalParts), inline: false },
    ],
    timestamp: new Date().toISOString(),
  });

  const uploadedGameVideos: Array<{ id: string; part: number; startTime: number; endTime: number; gameId: string }> =
    [];

  for (let i = 0; i < totalParts; i++) {
    const currentPartNum = i + 1;
    const startTime = i * YouTube.MAX_DURATION;
    const endTime = Math.min(startTime + YouTube.MAX_DURATION, trimmedDuration);
    const partLabel = `Game "${chapterName}" part ${currentPartNum}/${totalParts}`;

    safeUpdateAlert(
      splitAlertMessageId,
      {
        title: `✂️ Splitting Game Clip`,
        description: `${channelName} - Cutting part ${currentPartNum}/${totalParts}`,
        status: 'warning',
        fields: [{ name: 'Progress', value: createProgressBar(Math.round((i / totalParts) * 100)), inline: false }],
        timestamp: new Date().toISOString(),
        updatedTimestamp: new Date().toISOString(),
      },
      log,
      vodId
    );

    let cutCmd: string | undefined;
    const cutProgress = createCutProgressTracker();
    // Already on YouTube from an earlier attempt: no need to cut it again.
    const alreadyUploaded = ctx.partProgress?.get(currentPartNum) != null;
    const splitPath = alreadyUploaded
      ? source
      : await cutWithScratchSpace({
          source,
          sourceDuration,
          start: offset + startTime,
          duration: endTime - startTime,
          outputFile: path.join(scratchDir, `${vodId}-game-${chapterGameId ?? 'unknown'}-part-${currentPartNum}.mp4`),
          faststart: true,
          label: partLabel,
          log,
          onStart: (cmd) => {
            cutCmd = cmd;
          },
          // Every 5%: worker log + Discord show the cut is alive, with elapsed time and ETA.
          onProgress: (percent) => {
            const { text } = cutProgress(percent);
            log.info({ vodId, part: currentPartNum, totalParts, percent }, `Cutting ${partLabel}: ${text}`);
            safeUpdateAlert(
              splitAlertMessageId,
              {
                title: `✂️ Splitting Game Clip`,
                description: `${channelName} - Cutting part ${currentPartNum}/${totalParts}`,
                status: 'warning',
                fields: [
                  {
                    name: 'Progress',
                    value: createProgressBar(Math.round(((i + percent / 100) / totalParts) * 100)),
                    inline: false,
                  },
                  { name: `Cutting part ${currentPartNum}`, value: text, inline: false },
                  ...(cutCmd != null
                    ? [{ name: 'FFmpeg', value: `\`${cutCmd.substring(0, 500)}\``, inline: false }]
                    : []),
                ],
                timestamp: new Date().toISOString(),
                updatedTimestamp: new Date().toISOString(),
              },
              log,
              vodId
            );
          },
          // Only while nothing is on YouTube yet may a lack of space restart the job.
          canDelayJob: uploadedGameVideos.length === 0 && ctx.partProgress?.get(1) == null,
        });

    const uploadResult = await uploadAndUpsertGame({
      tenantId,
      dbId,
      vodId,
      filePath: splitPath,
      keepFile: alreadyUploaded,
      partProgress: ctx.partProgress,
      chapterStart: startTime + chapterStart,
      chapterDuration: endTime - startTime,
      chapterName,
      chapterEnd: chapterStart + (endTime - startTime),
      chapterGameId,
      chapterImage,
      platform,
      gameTitle,
      sourceType,
      displayName,
      part: currentPartNum,
      totalParts,
      db,
      config,
      log,
    });

    uploadedGameVideos.push({
      id: uploadResult.videoId,
      part: currentPartNum,
      startTime,
      endTime,
      gameId: uploadResult.gameId,
    });
  }

  // A trimmed clip that only needed splitting because of keyframe rounding is scratch;
  // the VOD source itself (ctx.filePath) is never deleted here.
  if (source !== ctx.filePath) {
    await deleteTmpFileIfExists(source);
  }

  safeUpdateAlert(
    splitAlertMessageId,
    {
      title: `✅ Game Clip Splitting Complete`,
      description: `${channelName} - Successfully split into ${totalParts} parts`,
      status: 'success',
      fields: [
        { name: 'Total Duration', value: toHHMMSS(trimmedDuration), inline: true },
        { name: 'Parts Count', value: String(totalParts), inline: false },
      ],
      timestamp: new Date().toISOString(),
      updatedTimestamp: new Date().toISOString(),
    },
    log,
    vodId
  );

  return { success: true, videos: uploadedGameVideos, filePath: ctx.filePath };
}
